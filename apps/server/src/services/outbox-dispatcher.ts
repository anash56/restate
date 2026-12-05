import { randomUUID } from 'node:crypto'
import type { Prisma, PrismaClient } from '@prisma/client'
import {
  JOB_NAMES,
  WorkspaceExportOutboxPayloadSchema,
  type WorkspaceExportJob,
} from '../queues/jobs.js'

interface QueueJobView {
  getState(): Promise<string>
  remove(): Promise<void>
}

export interface ExportQueuePublisher {
  add(
    name: string,
    data: WorkspaceExportJob,
    options: { jobId: string },
  ): Promise<unknown>
  getJob(jobId: string): Promise<QueueJobView | null | undefined>
}

interface ClaimedOutboxRow {
  id: string
  job_type: string
  aggregate_type: string
  aggregate_id: string
  payload: Prisma.JsonValue
  dispatch_generation: bigint
  lease_token: string
  attempt_count: number
  max_attempts: number
}

interface ReconciliationCursor {
  id: string
  dispatchedAt: Date
}

export interface OutboxDispatcherOptions {
  batchSize?: number
  leaseMs?: number
  retryBaseMs?: number
  retryMaxMs?: number
  reconcileGraceMs?: number
  addTimeoutMs?: number
  now?: () => number
  random?: () => number
}

export interface DispatchBatchResult {
  claimed: number
  dispatched: number
  failed: number
  recovered: number
}

function positiveInteger(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value === '') {
    return fallback
  }
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive safe integer`)
  }
  return parsed
}

export function outboxDispatcherOptionsFromEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
): Required<Omit<OutboxDispatcherOptions, 'now' | 'random'>> {
  return {
    batchSize: positiveInteger(environment.OUTBOX_BATCH_SIZE, 25, 'OUTBOX_BATCH_SIZE'),
    leaseMs: positiveInteger(environment.OUTBOX_LEASE_MS, 30_000, 'OUTBOX_LEASE_MS'),
    retryBaseMs: positiveInteger(environment.OUTBOX_RETRY_BASE_MS, 1_000, 'OUTBOX_RETRY_BASE_MS'),
    retryMaxMs: positiveInteger(environment.OUTBOX_RETRY_MAX_MS, 60_000, 'OUTBOX_RETRY_MAX_MS'),
    reconcileGraceMs: positiveInteger(
      environment.OUTBOX_RECONCILE_GRACE_MS,
      60_000,
      'OUTBOX_RECONCILE_GRACE_MS',
    ),
    addTimeoutMs: positiveInteger(environment.OUTBOX_ADD_TIMEOUT_MS, 15_000, 'OUTBOX_ADD_TIMEOUT_MS'),
  }
}

export class OutboxDispatcher {
  private readonly prisma: PrismaClient
  private readonly queue: ExportQueuePublisher
  private readonly batchSize: number
  private readonly leaseMs: number
  private readonly retryBaseMs: number
  private readonly retryMaxMs: number
  private readonly reconcileGraceMs: number
  private readonly addTimeoutMs: number
  private readonly now: () => number
  private readonly random: () => number
  private reconciliationCursor: ReconciliationCursor | undefined

  constructor(
    prisma: PrismaClient,
    queue: ExportQueuePublisher,
    options: OutboxDispatcherOptions = {},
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
    this.random = options.random ?? Math.random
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
      throw new Error('addTimeoutMs must be shorter than leaseMs')
    }
  }

  async dispatchBatch(): Promise<DispatchBatchResult> {
    const recovered = await this.reconcileDispatchedJobs()
    const failed = await this.failExhaustedExpiredLeases()
    const claimed = await this.claimEligibleJobs()
    let dispatched = 0
    let failedDispatches = 0
    for (const row of claimed) {
      const didDispatch = await this.publish(row)
      if (didDispatch) {
        dispatched += 1
      } else {
        failedDispatches += 1
      }
    }
    return { claimed: claimed.length, dispatched, failed: failed + failedDispatches, recovered }
  }

  private async failExhaustedExpiredLeases(): Promise<number> {
    return this.prisma.$transaction(async (transaction) => {
      const candidates = await transaction.$queryRaw<Array<{ id: string; aggregate_id: string }>>`
        SELECT "id", "aggregate_id"
        FROM "outbox_jobs"
        WHERE "job_type" = 'workspace_export'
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
            lastError: 'The outbox dispatcher exhausted its retry limit.',
          },
        })
        await transaction.workspaceExport.updateMany({
          where: { id: candidate.aggregate_id, status: 'PENDING' },
          data: { status: 'FAILED', lastErrorCode: 'DISPATCH_RETRIES_EXHAUSTED' },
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
        WHERE "job_type" = 'workspace_export'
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
      const claimed: ClaimedOutboxRow[] = []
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
            jobType: true,
            aggregateType: true,
            aggregateId: true,
            payload: true,
            dispatchGeneration: true,
            leaseToken: true,
            attemptCount: true,
            maxAttempts: true,
          },
        })
        if (!row.leaseToken) {
          throw new Error('Claimed outbox job has no lease token')
        }
        claimed.push({
          id: row.id,
          job_type: row.jobType,
          aggregate_type: row.aggregateType,
          aggregate_id: row.aggregateId,
          payload: row.payload,
          dispatch_generation: row.dispatchGeneration,
          lease_token: row.leaseToken,
          attempt_count: row.attemptCount,
          max_attempts: row.maxAttempts,
        })
      }
      return claimed
    })
  }

  private async publish(row: ClaimedOutboxRow): Promise<boolean> {
    const parsed = WorkspaceExportOutboxPayloadSchema.safeParse(row.payload)
    if (
      !parsed.success ||
      row.job_type !== 'workspace_export' ||
      row.aggregate_type !== 'workspace_export' ||
      parsed.data.exportId !== row.aggregate_id
    ) {
      await this.recordDispatchFailure(row, 'INVALID_OUTBOX_PAYLOAD')
      return false
    }

    const generation = row.dispatch_generation.toString()
    const jobId = `outbox-${row.id}-g${generation}`
    const data: WorkspaceExportJob = {
      ...parsed.data,
      outboxJobId: row.id,
      dispatchGeneration: generation,
    }

    try {
      await this.withTimeout(
        this.queue.add(JOB_NAMES.workspaceExport, data, { jobId }),
        this.addTimeoutMs,
      )
      await this.prisma.outboxJob.updateMany({
        where: {
          id: row.id,
          status: 'LEASED',
          dispatchGeneration: row.dispatch_generation,
          leaseToken: row.lease_token,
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

  private async recordDispatchFailure(
    row: ClaimedOutboxRow,
    errorCode: string,
  ): Promise<void> {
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
        current.dispatchGeneration !== row.dispatch_generation ||
        current.leaseToken !== row.lease_token ||
        (current.workerLeaseToken !== null &&
          current.workerLeaseExpiresAt !== null &&
          current.workerLeaseExpiresAt.getTime() > this.now())
      ) {
        return
      }
      const terminal = current.attemptCount >= row.max_attempts
      await transaction.outboxJob.update({
        where: { id: row.id },
        data: {
          status: terminal ? 'FAILED' : 'PENDING',
          leaseToken: null,
          leaseExpiresAt: null,
          availableAt: new Date(this.retryAt(current.attemptCount)),
          failedAt: terminal ? new Date(this.now()) : null,
          lastErrorCode: errorCode,
          lastError: 'The queue dispatcher could not submit this durable job.',
        },
      })
      if (terminal && row.aggregate_type === 'workspace_export') {
        await transaction.workspaceExport.updateMany({
          where: { id: row.aggregate_id, status: 'PENDING' },
          data: { status: 'FAILED', lastErrorCode: errorCode },
        })
      }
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
        jobType: 'workspace_export',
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
        aggregateType: true,
        aggregateId: true,
        dispatchGeneration: true,
        attemptCount: true,
        maxAttempts: true,
        dispatchedAt: true,
        workerLeaseExpiresAt: true,
      },
    })
    const lastRow = rows[rows.length - 1]
    this.reconciliationCursor =
      rows.length === this.batchSize && lastRow?.dispatchedAt
        ? { id: lastRow.id, dispatchedAt: lastRow.dispatchedAt }
        : undefined
    let recovered = 0
    for (const row of rows) {
      const generation = row.dispatchGeneration.toString()
      const job = await this.queue.getJob(`outbox-${row.id}-g${generation}`)
      let state: string | null = null
      if (job) {
        state = await job.getState()
      }
      const now = this.now()
      const workerLeaseExpired =
        row.workerLeaseExpiresAt === null || row.workerLeaseExpiresAt.getTime() <= now
      const missingJobPastGrace =
        state === null &&
        row.dispatchedAt !== null &&
        row.dispatchedAt.getTime() + this.reconcileGraceMs <= now
      const terminalQueueJob =
        (state === 'failed' || state === 'completed') && workerLeaseExpired
      if (!missingJobPastGrace && !terminalQueueJob) {
        continue
      }

      if (job && (state === 'failed' || state === 'completed')) {
        try {
          await job.remove()
        } catch (error) {
          console.error('Could not remove terminal BullMQ job before reconciliation', {
            jobId: `outbox-${row.id}-g${generation}`,
            name: error instanceof Error ? error.name : 'UnknownError',
          })
          continue
        }
      }
      const changed = await this.recoverDispatchedRow(row)
      if (changed) {
        recovered += 1
      }
    }
    return recovered
  }

  private async recoverDispatchedRow(row: {
    id: string
    aggregateType: string
    aggregateId: string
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
      const terminal = row.attemptCount >= row.maxAttempts
      await transaction.outboxJob.update({
        where: { id: row.id },
        data: {
          status: terminal ? 'FAILED' : 'PENDING',
          availableAt: new Date(this.retryAt(row.attemptCount)),
          dispatchedAt: null,
          workerLeaseToken: null,
          workerLeaseExpiresAt: null,
          failedAt: terminal ? new Date(this.now()) : null,
          lastErrorCode: 'QUEUE_JOB_LOST',
          lastError: 'The queue job is no longer recoverable from Redis.',
        },
      })
      if (terminal && row.aggregateType === 'workspace_export') {
        await transaction.workspaceExport.updateMany({
          where: { id: row.aggregateId, status: 'PENDING' },
          data: { status: 'FAILED', lastErrorCode: 'QUEUE_JOB_LOST' },
        })
      }
      return true
    })
  }

  private retryAt(attempt: number): number {
    const delay = Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** Math.min(attempt - 1, 30))
    const jitteredDelay = Math.min(this.retryMaxMs, Math.floor(delay * (0.5 + this.random())))
    return this.now() + jitteredDelay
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
