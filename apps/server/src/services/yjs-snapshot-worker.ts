import { createHash, randomUUID } from 'node:crypto'
import { UnrecoverableError, Worker } from 'bullmq'
import { Prisma, type PrismaClient } from '@prisma/client'
import * as Y from 'yjs'
import {
  JOB_NAMES,
  QUEUE_NAMES,
  YjsSnapshotJobSchema,
  type YjsSnapshotJob,
} from '../queues/jobs.js'
import type { QueueRuntimeConfig } from '../queues/config.js'
import type { Redis } from 'ioredis'

interface SnapshotLease {
  outboxJobId: string
  documentId: string
  throughSequence: bigint
  dispatchGeneration: bigint
  workerLeaseToken: string
  snapshotGeneration: bigint
  snapshotLeaseToken: string
}

interface SnapshotWorkerOptions {
  workerLeaseMs?: number
  heartbeatMs?: number
  maxUpdates?: number
  maxSnapshotBytes?: number
  now?: () => number
}

class PermanentSnapshotError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'PermanentSnapshotError'
  }
}

class StaleSnapshotWorkerError extends Error {}

function copyBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy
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

async function acquireSnapshotLease(
  prisma: PrismaClient,
  job: YjsSnapshotJob,
  options: Required<Pick<SnapshotWorkerOptions, 'workerLeaseMs' | 'now'>>,
): Promise<
  | { kind: 'ready'; lease: SnapshotLease }
  | { kind: 'completed' }
  | { kind: 'stale' }
  | { kind: 'busy' }
  | { kind: 'permanent'; code?: string }
> {
  const dispatchGeneration = BigInt(job.dispatchGeneration)
  return prisma.$transaction(async (transaction) => {
    const outboxRows = await transaction.$queryRaw<Array<{
      id: string
      status: string
      dispatchGeneration: bigint
      workerLeaseToken: string | null
      workerLeaseExpiresAt: Date | null
    }>>`
      SELECT "id", "status"::text AS "status",
        "dispatch_generation" AS "dispatchGeneration",
        "worker_lease_token" AS "workerLeaseToken",
        "worker_lease_expires_at" AS "workerLeaseExpiresAt"
      FROM "outbox_jobs"
      WHERE "id" = ${job.outboxJobId}::uuid
      FOR UPDATE
    `
    const outbox = outboxRows[0]
    if (!outbox || outbox.dispatchGeneration !== dispatchGeneration) {
      return { kind: 'stale' }
    }
    if (outbox.status === 'completed') {
      return { kind: 'completed' }
    }
    if (outbox.status !== 'leased' && outbox.status !== 'dispatched') {
      return { kind: 'stale' }
    }
    if (
      outbox.workerLeaseToken &&
      outbox.workerLeaseExpiresAt &&
      outbox.workerLeaseExpiresAt.getTime() > options.now()
    ) {
      return { kind: 'busy' }
    }

    const documents = await transaction.$queryRaw<Array<{
      latestSequence: bigint
      latestSnapshotSequence: bigint
      snapshotGeneration: bigint
    }>>`
      SELECT "latest_sequence" AS "latestSequence",
        "latest_snapshot_sequence" AS "latestSnapshotSequence",
        "snapshot_generation" AS "snapshotGeneration"
      FROM "yjs_documents"
      WHERE "id" = ${job.documentId}::uuid
      FOR UPDATE
    `
    const document = documents[0]
    if (!document) {
      return { kind: 'permanent', code: 'YJS_DOCUMENT_NOT_FOUND' }
    }
    if (BigInt(job.throughSequence) > document.latestSequence) {
      return { kind: 'permanent', code: 'YJS_SNAPSHOT_TARGET_INVALID' }
    }
    if (document.latestSnapshotSequence >= BigInt(job.throughSequence)) {
      await transaction.outboxJob.update({
        where: { id: job.outboxJobId },
        data: {
          status: 'COMPLETED',
          completedAt: new Date(options.now()),
          leaseToken: null,
          leaseExpiresAt: null,
          workerLeaseToken: null,
          workerLeaseExpiresAt: null,
          lastErrorCode: null,
          lastError: null,
        },
      })
      return { kind: 'completed' }
    }

    const workerLeaseToken = randomUUID()
    const snapshotLeaseToken = randomUUID()
    const snapshotGeneration = document.snapshotGeneration + 1n
    await transaction.outboxJob.update({
      where: { id: job.outboxJobId },
      data: {
        workerLeaseToken,
        workerLeaseExpiresAt: new Date(options.now() + options.workerLeaseMs),
      },
    })
    await transaction.yjsDocument.update({
      where: { id: job.documentId },
      data: {
        snapshotGeneration,
        snapshotLeaseToken,
        snapshotLeaseExpiresAt: new Date(options.now() + options.workerLeaseMs),
      },
    })
    return {
      kind: 'ready',
      lease: {
        outboxJobId: job.outboxJobId,
        documentId: job.documentId,
        throughSequence: BigInt(job.throughSequence),
        dispatchGeneration,
        workerLeaseToken,
        snapshotGeneration,
        snapshotLeaseToken,
      },
    }
  })
}

async function reconstructSnapshot(
  prisma: PrismaClient,
  lease: SnapshotLease,
  options: Required<Pick<SnapshotWorkerOptions, 'maxUpdates' | 'maxSnapshotBytes'>>,
): Promise<{ bytes: Uint8Array; stateVector: Uint8Array }> {
  return prisma.$transaction(
    async (transaction) => {
      await transaction.$executeRaw`SET TRANSACTION READ ONLY`
      const base = await transaction.yjsSnapshot.findFirst({
        where: {
          documentId: lease.documentId,
          throughSequence: { lte: lease.throughSequence },
        },
        orderBy: { throughSequence: 'desc' },
      })
      const updates = await transaction.yjsUpdate.findMany({
        where: {
          documentId: lease.documentId,
          sequence: {
            gt: base?.throughSequence ?? 0n,
            lte: lease.throughSequence,
          },
        },
        orderBy: { sequence: 'asc' },
        take: options.maxUpdates + 1,
      })
      if (updates.length > options.maxUpdates) {
        throw new PermanentSnapshotError(
          'YJS_SNAPSHOT_UPDATE_LIMIT',
          'The snapshot target exceeds the configured update-count limit.',
        )
      }

      const document = new Y.Doc()
      try {
        if (base) {
          Y.applyUpdate(document, base.snapshotBytes)
        }
        let totalBytes = base?.snapshotBytes.byteLength ?? 0
        for (const update of updates) {
          totalBytes += update.updateBytes.byteLength
          if (totalBytes > options.maxSnapshotBytes) {
            throw new PermanentSnapshotError(
              'YJS_SNAPSHOT_SIZE_LIMIT',
              'The snapshot target exceeds the configured byte limit.',
            )
          }
          Y.applyUpdate(document, update.updateBytes)
        }
        const bytes = Y.encodeStateAsUpdate(document)
        if (bytes.byteLength > options.maxSnapshotBytes) {
          throw new PermanentSnapshotError(
            'YJS_SNAPSHOT_SIZE_LIMIT',
            'The reconstructed snapshot exceeds the configured byte limit.',
          )
        }
        return {
          bytes: Uint8Array.from(bytes),
          stateVector: Uint8Array.from(Y.encodeStateVector(document)),
        }
      } finally {
        document.destroy()
      }
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 60_000 },
  )
}

async function renewSnapshotLease(
  prisma: PrismaClient,
  lease: SnapshotLease,
  now: number,
  workerLeaseMs: number,
): Promise<boolean> {
  const expiresAt = new Date(now + workerLeaseMs)
  const worker = await prisma.outboxJob.updateMany({
    where: {
      id: lease.outboxJobId,
      dispatchGeneration: lease.dispatchGeneration,
      workerLeaseToken: lease.workerLeaseToken,
      status: { in: ['LEASED', 'DISPATCHED'] },
    },
    data: { workerLeaseExpiresAt: expiresAt },
  })
  const document = await prisma.yjsDocument.updateMany({
    where: {
      id: lease.documentId,
      snapshotGeneration: lease.snapshotGeneration,
      snapshotLeaseToken: lease.snapshotLeaseToken,
    },
    data: { snapshotLeaseExpiresAt: expiresAt },
  })
  return worker.count === 1 && document.count === 1
}

async function commitSnapshot(
  prisma: PrismaClient,
  lease: SnapshotLease,
  snapshot: { bytes: Uint8Array; stateVector: Uint8Array },
  now: number,
): Promise<void> {
  await prisma.$transaction(async (transaction) => {
    const documents = await transaction.$queryRaw<Array<{
      latestSequence: bigint
      latestSnapshotSequence: bigint
      snapshotGeneration: bigint
      snapshotLeaseToken: string | null
      snapshotLeaseExpiresAt: Date | null
    }>>`
      SELECT "latest_sequence" AS "latestSequence",
        "latest_snapshot_sequence" AS "latestSnapshotSequence",
        "snapshot_generation" AS "snapshotGeneration",
        "snapshot_lease_token" AS "snapshotLeaseToken",
        "snapshot_lease_expires_at" AS "snapshotLeaseExpiresAt"
      FROM "yjs_documents"
      WHERE "id" = ${lease.documentId}::uuid
      FOR UPDATE
    `
    const document = documents[0]
    if (
      !document ||
      document.snapshotGeneration !== lease.snapshotGeneration ||
      document.snapshotLeaseToken !== lease.snapshotLeaseToken ||
      !document.snapshotLeaseExpiresAt ||
      document.snapshotLeaseExpiresAt.getTime() <= now
    ) {
      throw new StaleSnapshotWorkerError('The Yjs snapshot lease was superseded')
    }
    if (lease.throughSequence > document.latestSequence) {
      throw new PermanentSnapshotError(
        'YJS_SNAPSHOT_TARGET_INVALID',
        'The snapshot target exceeds the latest document sequence.',
      )
    }
    if (document.latestSnapshotSequence < lease.throughSequence) {
      const snapshotHash = createHash('sha256').update(snapshot.bytes).digest('hex')
      await transaction.yjsSnapshot.create({
        data: {
          documentId: lease.documentId,
          throughSequence: lease.throughSequence,
          snapshotBytes: copyBytes(snapshot.bytes),
          stateVector: copyBytes(snapshot.stateVector),
          snapshotHash,
        },
      })
      await transaction.yjsUpdate.deleteMany({
        where: {
          documentId: lease.documentId,
          sequence: { lte: lease.throughSequence },
        },
      })
    }

    await transaction.yjsDocument.update({
      where: { id: lease.documentId },
      data: {
        latestSnapshotSequence:
          document.latestSnapshotSequence < lease.throughSequence
            ? lease.throughSequence
            : document.latestSnapshotSequence,
        snapshotLeaseToken: null,
        snapshotLeaseExpiresAt: null,
      },
    })
    const completed = await transaction.outboxJob.updateMany({
      where: {
        id: lease.outboxJobId,
        dispatchGeneration: lease.dispatchGeneration,
        workerLeaseToken: lease.workerLeaseToken,
        status: { in: ['LEASED', 'DISPATCHED'] },
      },
      data: {
        status: 'COMPLETED',
        completedAt: new Date(now),
        workerLeaseToken: null,
        workerLeaseExpiresAt: null,
        lastErrorCode: null,
        lastError: null,
      },
    })
    if (completed.count !== 1) {
      throw new StaleSnapshotWorkerError('The Yjs outbox worker lease was superseded')
    }
  })
}

async function releaseFailedSnapshot(
  prisma: PrismaClient,
  lease: SnapshotLease,
  failure: { code: string; message: string; terminal: boolean },
  now: number,
): Promise<void> {
  await prisma.$transaction(async (transaction) => {
    await transaction.yjsDocument.updateMany({
      where: {
        id: lease.documentId,
        snapshotGeneration: lease.snapshotGeneration,
        snapshotLeaseToken: lease.snapshotLeaseToken,
      },
      data: { snapshotLeaseToken: null, snapshotLeaseExpiresAt: null },
    })
    await transaction.outboxJob.updateMany({
      where: {
        id: lease.outboxJobId,
        dispatchGeneration: lease.dispatchGeneration,
        workerLeaseToken: lease.workerLeaseToken,
      },
      data: {
        status: failure.terminal ? 'FAILED' : 'DISPATCHED',
        failedAt: failure.terminal ? new Date(now) : null,
        workerLeaseToken: null,
        workerLeaseExpiresAt: null,
        lastErrorCode: failure.code,
        lastError: failure.message.slice(0, 2_048),
      },
    })
  })
}

export async function processYjsSnapshotJob(
  prisma: PrismaClient,
  rawData: unknown,
  options: SnapshotWorkerOptions = {},
): Promise<void> {
  const now = options.now ?? Date.now
  const parsed = YjsSnapshotJobSchema.safeParse(rawData)
  if (!parsed.success) {
    throw new UnrecoverableError('The Yjs snapshot job payload is invalid.')
  }
  const job = parsed.data
  const workerLeaseMs =
    options.workerLeaseMs ?? positiveInteger(process.env.YJS_SNAPSHOT_WORKER_LEASE_MS, 120_000, 'YJS_SNAPSHOT_WORKER_LEASE_MS')
  const heartbeatMs =
    options.heartbeatMs ?? positiveInteger(process.env.YJS_SNAPSHOT_WORKER_HEARTBEAT_MS, 20_000, 'YJS_SNAPSHOT_WORKER_HEARTBEAT_MS')
  const maxUpdates = options.maxUpdates ?? positiveInteger(process.env.YJS_SNAPSHOT_MAX_UPDATES, 10_000, 'YJS_SNAPSHOT_MAX_UPDATES')
  const maxSnapshotBytes =
    options.maxSnapshotBytes ?? positiveInteger(process.env.YJS_SNAPSHOT_MAX_BYTES, 10_485_760, 'YJS_SNAPSHOT_MAX_BYTES')
  if (heartbeatMs >= workerLeaseMs) {
    throw new Error('Yjs snapshot worker heartbeat must be shorter than its lease')
  }

  const acquired = await acquireSnapshotLease(prisma, job, { workerLeaseMs, now })
  if (acquired.kind === 'completed' || acquired.kind === 'stale' || acquired.kind === 'busy') {
    return
  }
  if (acquired.kind === 'permanent') {
    await prisma.outboxJob.updateMany({
      where: {
        id: job.outboxJobId,
        dispatchGeneration: BigInt(job.dispatchGeneration),
        status: { in: ['LEASED', 'DISPATCHED'] },
      },
      data: {
        status: 'FAILED',
        failedAt: new Date(now()),
        leaseToken: null,
        leaseExpiresAt: null,
        workerLeaseToken: null,
        workerLeaseExpiresAt: null,
        lastErrorCode: acquired.code ?? 'YJS_SNAPSHOT_INVALID',
        lastError: 'The Yjs snapshot target is invalid or unavailable.',
      },
    })
    throw new UnrecoverableError('The Yjs snapshot could not be completed.')
  }

  const lease = acquired.lease
  let leaseLost = false
  const heartbeat = setInterval(() => {
    void renewSnapshotLease(prisma, lease, now(), workerLeaseMs)
      .then((renewed) => {
        if (!renewed) {
          leaseLost = true
        }
      })
      .catch((error: unknown) => {
        leaseLost = true
        console.error('Yjs snapshot lease heartbeat failed', {
          name: error instanceof Error ? error.name : 'UnknownError',
        })
      })
  }, heartbeatMs)

  try {
    const snapshot = await reconstructSnapshot(prisma, lease, { maxUpdates, maxSnapshotBytes })
    if (leaseLost) {
      throw new StaleSnapshotWorkerError('The Yjs snapshot lease was superseded')
    }
    await commitSnapshot(prisma, lease, snapshot, now())
  } catch (error) {
    if (error instanceof StaleSnapshotWorkerError) {
      return
    }
    const terminal = error instanceof PermanentSnapshotError
    const code = terminal ? error.code : 'YJS_SNAPSHOT_RETRY'
    const message = terminal
      ? error.message
      : 'The Yjs snapshot worker encountered a retryable failure.'
    await releaseFailedSnapshot(prisma, lease, { code, message, terminal }, now())
    if (terminal) {
      throw new UnrecoverableError('The Yjs snapshot could not be completed.')
    }
    throw error
  } finally {
    clearInterval(heartbeat)
  }
}

export function createYjsSnapshotWorker(
  prisma: PrismaClient,
  connection: Redis,
  config: QueueRuntimeConfig,
): Worker<YjsSnapshotJob> {
  const concurrency = positiveInteger(
    process.env.YJS_SNAPSHOT_WORKER_CONCURRENCY,
    1,
    'YJS_SNAPSHOT_WORKER_CONCURRENCY',
  )
  const workerLeaseMs = positiveInteger(
    process.env.YJS_SNAPSHOT_WORKER_LEASE_MS,
    120_000,
    'YJS_SNAPSHOT_WORKER_LEASE_MS',
  )
  const heartbeatMs = positiveInteger(
    process.env.YJS_SNAPSHOT_WORKER_HEARTBEAT_MS,
    20_000,
    'YJS_SNAPSHOT_WORKER_HEARTBEAT_MS',
  )
  const lockDuration = positiveInteger(
    process.env.YJS_SNAPSHOT_WORKER_LOCK_MS,
    150_000,
    'YJS_SNAPSHOT_WORKER_LOCK_MS',
  )
  if (heartbeatMs >= workerLeaseMs || lockDuration < workerLeaseMs) {
    throw new Error('Yjs snapshot worker lock and heartbeat configuration is invalid')
  }
  return new Worker<YjsSnapshotJob>(
    QUEUE_NAMES.yjsSnapshots,
    async (job) => {
      if (job.name !== JOB_NAMES.yjsSnapshot) {
        throw new UnrecoverableError('The queue job name is not supported.')
      }
      await processYjsSnapshotJob(prisma, job.data, {
        workerLeaseMs,
        heartbeatMs,
      })
    },
    {
      connection,
      prefix: config.prefix,
      concurrency,
      lockDuration,
    },
  )
}
