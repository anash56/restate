import { randomUUID } from 'node:crypto'
import type { Prisma, PrismaClient } from '@prisma/client'
import {
  JOB_NAMES,
  YjsSnapshotOutboxPayloadSchema,
  type YjsSnapshotJob,
} from '../queues/jobs.js'

interface QueueJobView {
  getState(): Promise<string>
  remove(): Promise<void>
}

export interface YjsSnapshotQueuePublisher {
  add(name: string, data: YjsSnapshotJob, options: { jobId: string }): Promise<unknown>
  getJob(jobId: string): Promise<QueueJobView | null | undefined>
}

interface ClaimedOutboxRow {
  id: string
  aggregateId: string
  payload: Prisma.JsonValue
  generation: bigint
  leaseToken: string
  attemptCount: number
  maxAttempts: number
}

interface YjsSnapshotDispatcherOptions {
  batchSize?: number
  leaseMs?: number
  retryBaseMs?: number
  retryMaxMs?: number
  reconcileGraceMs?: number
  addTimeoutMs?: number
  now?: () => number
}

interface ReconciliationCursor {
  id: string
  dispatchedAt: Date
}

export class YjsSnapshotOutboxDispatcher {
  private readonly prisma: PrismaClient
  private readonly queue: YjsSnapshotQueuePublisher
  private readonly batchSize: number
  private readonly leaseMs: number
  private readonly retryBaseMs: number
  private readonly retryMaxMs: number
  private readonly reconcileGraceMs: number
  private readonly addTimeoutMs: number
  private readonly now: () => number
  private reconciliationCursor: ReconciliationCursor | undefined

  constructor(
    prisma: PrismaClient,
    queue: YjsSnapshotQueuePublisher,
    options: YjsSnapshotDispatcherOptions = {},
  ) {
    this.prisma = prisma
    this.queue = queue
    this.batchSize = options.batchSize ?? 25
    this.leaseMs = options.leaseMs ?? 30_000
    this.retryBaseMs = options.retryBaseMs ?? 1_000
    this.retryMaxMs = options.retryMaxMs ?? 60_000
    this.reconcileGraceMs = options.reconcileGraceMs ?? 60_000
    this.addTimeoutMs = options.addTimeoutMs ?? 15_000
    this.now = options.now ?? Date.now
    for (const [name, value] of Object.entries({
      batchSize: this.batchSize,
      leaseMs: this.leaseMs,
      retryBaseMs: this.retryBaseMs,
      retryMaxMs: this.retryMaxMs,
      reconcileGraceMs: this.reconcileGraceMs,
      addTimeoutMs: this.addTimeoutMs,
    })) {
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new Error(`${name} must be a positive safe integer`)
      }
    }
    if (this.addTimeoutMs >= this.leaseMs) {
      throw new Error('addTimeoutMs must be shorter than the outbox lease')
    }
  }

  async dispatchBatch(): Promise<{ claimed: number; dispatched: number; failed: number; recovered: number }> {
    const recovered = await this.reconcileDispatchedJobs()
    const exhausted = await this.failExhaustedExpiredLeases()
    const claimed = await this.claimEligibleJobs()
    let dispatched = 0
    let failed = exhausted
    for (const row of claimed) {
      if (await this.publish(row)) {
        dispatched += 1
      } else {
        failed += 1
      }
    }
    return { claimed: claimed.length, dispatched, failed, recovered }
  }

  private async failExhaustedExpiredLeases(): Promise<number> {
    return this.prisma.$transaction(async (transaction) => {
      const candidates = await transaction.$queryRaw<Array<{ id: string }>>`
        SELECT "id"
        FROM "outbox_jobs"
        WHERE "job_type" = 'yjs_snapshot'
          AND "status" = 'leased'
          AND "lease_expires_at" <= NOW()
          AND ("worker_lease_expires_at" IS NULL OR "worker_lease_expires_at" <= NOW())
          AND "attempt_count" >= "max_attempts"
        ORDER BY "lease_expires_at" ASC
        LIMIT ${this.batchSize}
        FOR UPDATE SKIP LOCKED
      `
      for (const candidate of candidates) {
        await transaction.outboxJob.update({
          where: { id: candidate.id },
          data: {
            status: 'FAILED',
            failedAt: new Date(this.now()),
            leaseToken: null,
            leaseExpiresAt: null,
            lastErrorCode: 'DISPATCH_RETRIES_EXHAUSTED',
            lastError: 'The Yjs snapshot dispatcher exhausted its retry limit.',
          },
        })
      }
      return candidates.length
    })
  }

  private async claimEligibleJobs(): Promise<ClaimedOutboxRow[]> {
    return this.prisma.$transaction(async (transaction) => {
      const candidates = await transaction.$queryRaw<Array<{ id: string }>>`
        SELECT "id"
        FROM "outbox_jobs"
        WHERE "job_type" = 'yjs_snapshot'
          AND "attempt_count" < "max_attempts"
          AND (
            ("status" = 'pending' AND "available_at" <= NOW())
            OR (
              "status" = 'leased'
              AND "lease_expires_at" <= NOW()
              AND ("worker_lease_expires_at" IS NULL OR "worker_lease_expires_at" <= NOW())
            )
          )
        ORDER BY "available_at" ASC, "created_at" ASC
        FOR UPDATE SKIP LOCKED
        LIMIT ${this.batchSize}
      `
      const rows: ClaimedOutboxRow[] = []
      for (const candidate of candidates) {
        const leaseToken = randomUUID()
        const row = await transaction.outboxJob.update({
          where: { id: candidate.id },
          data: {
            status: 'LEASED',
            leaseToken,
            leaseExpiresAt: new Date(this.now() + this.leaseMs),
            dispatchGeneration: { increment: 1n },
            attemptCount: { increment: 1 },
            lastAttemptAt: new Date(this.now()),
          },
          select: {
            id: true,
            aggregateId: true,
            payload: true,
            dispatchGeneration: true,
            leaseToken: true,
            attemptCount: true,
            maxAttempts: true,
          },
        })
        if (!row.leaseToken) {
          throw new Error('Claimed Yjs outbox job has no lease token')
        }
        rows.push({
          id: row.id,
          aggregateId: row.aggregateId,
          payload: row.payload,
          generation: row.dispatchGeneration,
          leaseToken: row.leaseToken,
          attemptCount: row.attemptCount,
          maxAttempts: row.maxAttempts,
        })
      }
      return rows
    })
  }

  private async publish(row: ClaimedOutboxRow): Promise<boolean> {
    const parsed = YjsSnapshotOutboxPayloadSchema.safeParse(row.payload)
    if (!parsed.success || parsed.data.documentId !== row.aggregateId) {
      await this.recordDispatchFailure(row, 'INVALID_OUTBOX_PAYLOAD')
      return false
    }
    const generation = row.generation.toString()
    const jobId = `outbox-${row.id}-g${generation}`
    try {
      await this.withTimeout(
        this.queue.add(
          JOB_NAMES.yjsSnapshot,
          {
            ...parsed.data,
            outboxJobId: row.id,
            dispatchGeneration: generation,
          },
          { jobId },
        ),
        this.addTimeoutMs,
      )
      await this.prisma.outboxJob.updateMany({
        where: {
          id: row.id,
          status: 'LEASED',
          dispatchGeneration: row.generation,
          leaseToken: row.leaseToken,
        },
        data: {
          status: 'DISPATCHED',
          dispatchedAt: new Date(this.now()),
          leaseToken: null,
          leaseExpiresAt: null,
          lastErrorCode: null,
          lastError: null,
        },
      })
      return true
    } catch {
      await this.recordDispatchFailure(row, 'QUEUE_SUBMISSION_FAILED')
      return false
    }
  }

  private async recordDispatchFailure(row: ClaimedOutboxRow, code: string): Promise<void> {
    await this.prisma.$transaction(async (transaction) => {
      const current = await transaction.outboxJob.findUnique({
        where: { id: row.id },
        select: {
          status: true,
          dispatchGeneration: true,
          leaseToken: true,
          attemptCount: true,
          workerLeaseToken: true,
          workerLeaseExpiresAt: true,
        },
      })
      if (
        !current ||
        current.status !== 'LEASED' ||
        current.dispatchGeneration !== row.generation ||
        current.leaseToken !== row.leaseToken ||
        (current.workerLeaseToken !== null &&
          current.workerLeaseExpiresAt !== null &&
          current.workerLeaseExpiresAt.getTime() > this.now())
      ) {
        return
      }
      const terminal = current.attemptCount >= row.maxAttempts
      await transaction.outboxJob.update({
        where: { id: row.id },
        data: {
          status: terminal ? 'FAILED' : 'PENDING',
          leaseToken: null,
          leaseExpiresAt: null,
          availableAt: new Date(this.retryAt(current.attemptCount)),
          failedAt: terminal ? new Date(this.now()) : null,
          lastErrorCode: code,
          lastError: 'The Yjs snapshot dispatcher could not submit this durable job.',
        },
      })
    })
  }

  private async reconcileDispatchedJobs(): Promise<number> {
    const cursor = this.reconciliationCursor
    const cursorClause: Prisma.OutboxJobWhereInput = cursor
      ? {
          OR: [
            { dispatchedAt: { gt: cursor.dispatchedAt } },
            { dispatchedAt: cursor.dispatchedAt, id: { gt: cursor.id } },
          ],
        }
      : {}
    const rows = await this.prisma.outboxJob.findMany({
      where: {
        status: 'DISPATCHED',
        jobType: 'yjs_snapshot',
        dispatchedAt: { not: null },
        AND: [
          {
            OR: [
              { workerLeaseExpiresAt: null },
              { workerLeaseExpiresAt: { lte: new Date(this.now()) } },
            ],
          },
          cursorClause,
        ],
      },
      orderBy: { dispatchedAt: 'asc' },
      take: this.batchSize,
      select: {
        id: true,
        dispatchGeneration: true,
        attemptCount: true,
        maxAttempts: true,
        dispatchedAt: true,
      },
    })
    const lastRow = rows[rows.length - 1]
    this.reconciliationCursor =
      rows.length === this.batchSize && lastRow?.dispatchedAt
        ? { id: lastRow.id, dispatchedAt: lastRow.dispatchedAt }
        : undefined
    let recovered = 0
    for (const row of rows) {
      const jobId = `outbox-${row.id}-g${row.dispatchGeneration.toString()}`
      const job = await this.queue.getJob(jobId)
      const state = job ? await job.getState() : null
      const missingPastGrace =
        state === null &&
        row.dispatchedAt !== null &&
        row.dispatchedAt.getTime() + this.reconcileGraceMs <= this.now()
      const terminal = state === 'failed' || state === 'completed'
      if (!missingPastGrace && !terminal) {
        continue
      }
      if (job && terminal) {
        try {
          await job.remove()
        } catch {
          continue
        }
      }
      if (await this.recover(row)) {
        recovered += 1
      }
    }
    return recovered
  }

  private async recover(row: {
    id: string
    dispatchGeneration: bigint
    attemptCount: number
    maxAttempts: number
  }): Promise<boolean> {
    return this.prisma.$transaction(async (transaction) => {
      const locked = await transaction.$queryRaw<Array<{ id: string }>>`
        SELECT "id"
        FROM "outbox_jobs"
        WHERE "id" = ${row.id}::uuid
          AND "status" = 'dispatched'
          AND "dispatch_generation" = ${row.dispatchGeneration}
          AND ("worker_lease_expires_at" IS NULL OR "worker_lease_expires_at" <= NOW())
        FOR UPDATE
      `
      if (locked.length === 0) {
        return false
      }
      const exhausted = row.attemptCount >= row.maxAttempts
      await transaction.outboxJob.update({
        where: { id: row.id },
        data: {
          status: exhausted ? 'FAILED' : 'PENDING',
          availableAt: new Date(this.retryAt(row.attemptCount)),
          dispatchedAt: null,
          workerLeaseToken: null,
          workerLeaseExpiresAt: null,
          failedAt: exhausted ? new Date(this.now()) : null,
          lastErrorCode: 'QUEUE_JOB_LOST',
          lastError: 'The Yjs snapshot queue job is no longer recoverable from Redis.',
        },
      })
      return true
    })
  }

  private retryAt(attempt: number): number {
    const delay = Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** Math.min(attempt - 1, 30))
    return this.now() + delay
  }

  private async withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        promise,
        new Promise<T>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Queue publish timed out')), timeoutMs)
        }),
      ])
    } finally {
      if (timer) {
        clearTimeout(timer)
      }
    }
  }
}
