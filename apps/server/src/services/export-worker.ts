import { createHash, randomUUID } from 'node:crypto'
import { Worker, UnrecoverableError } from 'bullmq'
import type { Prisma, PrismaClient } from '@prisma/client'
import { z } from 'zod'
import {
  WorkspaceStateSchema,
  canonicalJsonStringify,
  type JsonObject,
} from '@restate/contracts'
import type { QueueRuntimeConfig } from '../queues/config.js'
import {
  JOB_NAMES,
  QUEUE_NAMES,
  WorkspaceExportJobSchema,
  WorkspaceExportOutboxPayloadSchema,
  type WorkspaceExportJob,
} from '../queues/jobs.js'
import type { Redis } from 'ioredis'
import type { ExportArtifactStore } from './export-storage.js'

interface WorkerLease {
  token: string
  generation: bigint
  outboxJobId: string
  exportId: string
  workspaceId: string
  revisionVersion: number
  format: 'json'
}

interface ExportWorkerOptions {
  workerLeaseMs?: number
  heartbeatMs?: number
  retentionDays?: number
  retryBaseMs?: number
  retryMaxMs?: number
  now?: () => number
}

class PermanentExportError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'PermanentExportError'
  }
}

class StaleWorkerError extends Error {}

function checksum(state: JsonObject): string {
  return createHash('sha256')
    .update(canonicalJsonStringify(state), 'utf8')
    .digest('hex')
}

function isPermanentStorageError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    '$metadata' in error &&
    typeof error.$metadata === 'object' &&
    error.$metadata !== null &&
    'httpStatusCode' in error.$metadata &&
    typeof error.$metadata.httpStatusCode === 'number' &&
    error.$metadata.httpStatusCode >= 400 &&
    error.$metadata.httpStatusCode < 500 &&
    error.$metadata.httpStatusCode !== 408 &&
    error.$metadata.httpStatusCode !== 429
  )
}

export async function processWorkspaceExportJob(
  prisma: PrismaClient,
  storage: ExportArtifactStore,
  rawData: unknown,
  jobAttemptsMade = 0,
  configuredAttempts = 3,
  options: ExportWorkerOptions = {},
): Promise<void> {
  const now = options.now ?? Date.now
  const parsed = WorkspaceExportJobSchema.safeParse(rawData)
  if (!parsed.success) {
    const envelope = zodEnvelope(rawData)
    if (envelope) {
      await failMalformedPayload(prisma, envelope)
    }
    throw new UnrecoverableError('The export job payload is invalid.')
  }

  const job = parsed.data
  const generation = BigInt(job.dispatchGeneration)
  const lease = await acquireWorkerLease(prisma, job, generation, options)
  if (lease.kind === 'completed' || lease.kind === 'stale' || lease.kind === 'busy') {
    return
  }
  const workerLease = lease.lease

  let leaseLost = false
  const heartbeatMs = options.heartbeatMs ?? 10_000
  const workerLeaseMs = options.workerLeaseMs ?? 60_000
  const heartbeat = setInterval(() => {
    void prisma.outboxJob
      .updateMany({
        where: {
          id: workerLease.outboxJobId,
          dispatchGeneration: generation,
          workerLeaseToken: workerLease.token,
          status: { in: ['LEASED', 'DISPATCHED'] },
        },
        data: { workerLeaseExpiresAt: new Date(now() + workerLeaseMs) },
      })
      .then((result) => {
        if (result.count !== 1) {
          leaseLost = true
        }
      })
      .catch((error: unknown) => {
        leaseLost = true
        console.error('Export worker lease heartbeat failed', {
          name: error instanceof Error ? error.name : 'UnknownError',
        })
      })
  }, heartbeatMs)

  try {
    const exportData = await readExportSnapshot(prisma, workerLease)
    if (leaseLost) {
      throw new StaleWorkerError('The export worker lease was superseded')
    }

    const generationPath = `g-${generation.toString()}`
    const artifactKey = `exports/${workerLease.exportId}/${generationPath}/${workerLease.token}.json`
    const content = Buffer.from(JSON.stringify(exportData), 'utf8')
    await storage.put(artifactKey, content, 'application/json; charset=utf-8')
    if (leaseLost) {
      throw new StaleWorkerError('The export worker lease was superseded')
    }
    await finalizeExport(prisma, workerLease, artifactKey, {
      now: now(),
      retentionDays: options.retentionDays ?? 7,
    })
  } catch (error) {
    if (error instanceof StaleWorkerError) {
      return
    }
    if (
      error instanceof PermanentExportError ||
      error instanceof RangeError ||
      isPermanentStorageError(error)
    ) {
      const code =
        error instanceof PermanentExportError ? error.code : 'ARTIFACT_STORAGE_REJECTED'
      await markExportFailure(prisma, workerLease, code)
      throw new UnrecoverableError('The export could not be completed.')
    }

    const finalAttempt = jobAttemptsMade + 1 >= configuredAttempts
    await recordTransientFailure(prisma, workerLease, {
      finalAttempt,
      retryBaseMs: options.retryBaseMs ?? 1_000,
      retryMaxMs: options.retryMaxMs ?? 60_000,
      now: now(),
    })
    throw error
  } finally {
    clearInterval(heartbeat)
  }
}

export function createWorkspaceExportWorker(
  prisma: PrismaClient,
  storage: ExportArtifactStore,
  connection: Redis,
  config: QueueRuntimeConfig,
  options: ExportWorkerOptions = {},
): Worker<WorkspaceExportJob> {
  const concurrency = positiveInteger(process.env.EXPORT_WORKER_CONCURRENCY, 2)
  const workerLeaseMs =
    options.workerLeaseMs ?? positiveInteger(process.env.EXPORT_WORKER_LEASE_MS, 60_000)
  const heartbeatMs =
    options.heartbeatMs ?? positiveInteger(process.env.EXPORT_WORKER_HEARTBEAT_MS, 10_000)
  const lockDuration = positiveInteger(process.env.EXPORT_WORKER_LOCK_MS, 60_000)
  const configuredOptions: ExportWorkerOptions = {
    ...options,
    workerLeaseMs,
    heartbeatMs,
    retentionDays:
      options.retentionDays ?? positiveInteger(process.env.EXPORT_RETENTION_DAYS, 7),
    retryBaseMs:
      options.retryBaseMs ?? positiveInteger(process.env.OUTBOX_RETRY_BASE_MS, 1_000),
    retryMaxMs:
      options.retryMaxMs ?? positiveInteger(process.env.OUTBOX_RETRY_MAX_MS, 60_000),
  }
  if (heartbeatMs >= workerLeaseMs || lockDuration < workerLeaseMs) {
    throw new Error(
      'Worker heartbeat must be shorter than its lease, and BullMQ lock duration must cover the lease',
    )
  }
  return new Worker<WorkspaceExportJob>(
    QUEUE_NAMES.exports,
    async (job) => {
      if (job.name !== JOB_NAMES.workspaceExport) {
        throw new UnrecoverableError('The queue job name is not supported.')
      }
      await processWorkspaceExportJob(
        prisma,
        storage,
        job.data,
        job.attemptsMade,
        Number(job.opts.attempts ?? config.attempts),
        configuredOptions,
      )
    },
    {
      connection,
      prefix: config.prefix,
      concurrency,
      lockDuration,
    },
  )
}

async function acquireWorkerLease(
  prisma: PrismaClient,
  job: WorkspaceExportJob,
  generation: bigint,
  options: ExportWorkerOptions,
): Promise<
  | { kind: 'completed' }
  | { kind: 'stale' }
  | { kind: 'busy' }
  | { kind: 'acquired'; lease: WorkerLease }
> {
  const token = randomUUID()
  const now = options.now ?? Date.now
  const workerLeaseMs = options.workerLeaseMs ?? 60_000
  return prisma.$transaction(async (transaction) => {
    const rows = await transaction.$queryRaw<
      Array<{
        status: string
        jobType: string
        aggregateType: string
        aggregateId: string
        payload: Prisma.JsonValue
        dispatchGeneration: bigint
        workerLeaseToken: string | null
        workerLeaseExpiresAt: Date | null
      }>
    >`
      SELECT
        "status"::text AS "status",
        "job_type" AS "jobType",
        "aggregate_type" AS "aggregateType",
        "aggregate_id" AS "aggregateId",
        "payload",
        "dispatch_generation" AS "dispatchGeneration",
        "worker_lease_token" AS "workerLeaseToken",
        "worker_lease_expires_at" AS "workerLeaseExpiresAt"
      FROM "outbox_jobs"
      WHERE "id" = ${job.outboxJobId}::uuid
      FOR UPDATE
    `
    const row = rows[0]
    if (!row || row.dispatchGeneration !== generation) {
      return { kind: 'stale' } as const
    }
    if (row.status === 'completed') {
      return { kind: 'completed' } as const
    }
    if (
      row.status !== 'leased' &&
      row.status !== 'dispatched'
    ) {
      return { kind: 'stale' } as const
    }
    if (row.workerLeaseExpiresAt && row.workerLeaseExpiresAt.getTime() > now()) {
      return { kind: 'busy' } as const
    }

    const payload = WorkspaceExportOutboxPayloadSchema.safeParse(row.payload)
    if (
      row.jobType !== 'workspace_export' ||
      row.aggregateType !== 'workspace_export' ||
      row.aggregateId !== job.exportId ||
      !payload.success ||
      payload.data.exportId !== job.exportId ||
      payload.data.workspaceId !== job.workspaceId ||
      payload.data.revisionVersion !== job.revisionVersion ||
      payload.data.format !== job.format
    ) {
      throw new PermanentExportError('OUTBOX_PAYLOAD_MISMATCH', 'The export payload does not match PostgreSQL.')
    }

    await transaction.outboxJob.update({
      where: { id: job.outboxJobId },
      data: {
        workerLeaseToken: token,
        workerLeaseExpiresAt: new Date(now() + workerLeaseMs),
      },
    })
    return {
      kind: 'acquired',
      lease: {
        token,
        generation,
        outboxJobId: job.outboxJobId,
        exportId: job.exportId,
        workspaceId: job.workspaceId,
        revisionVersion: job.revisionVersion,
        format: job.format,
      },
    } as const
  }).then(async (result) => {
    if (result.kind === 'acquired') {
      return result
    }
    if (result.kind === 'stale') {
      return result
    }
    return result
  }).catch(async (error: unknown) => {
    if (error instanceof PermanentExportError) {
      const fallback: WorkerLease = {
        token,
        generation,
        outboxJobId: job.outboxJobId,
        exportId: job.exportId,
        workspaceId: job.workspaceId,
        revisionVersion: job.revisionVersion,
        format: job.format,
      }
      await markExportFailure(prisma, fallback, error.code, false)
      throw new UnrecoverableError('The durable export payload is invalid.')
    }
    throw error
  })
}

async function readExportSnapshot(
  prisma: PrismaClient,
  lease: WorkerLease,
): Promise<{ workspaceId: string; revisionVersion: number; checksum: string; state: JsonObject }> {
  return prisma.$transaction(
    async (transaction) => {
      const exportRecord = await transaction.workspaceExport.findUnique({
        where: { id: lease.exportId },
        select: {
          workspaceId: true,
          revisionVersion: true,
          format: true,
          status: true,
          outboxJobId: true,
        },
      })
      if (
        !exportRecord ||
        exportRecord.workspaceId !== lease.workspaceId ||
        Number(exportRecord.revisionVersion) !== lease.revisionVersion ||
        exportRecord.format !== lease.format ||
        exportRecord.outboxJobId !== lease.outboxJobId
      ) {
        throw new PermanentExportError('EXPORT_RECORD_INVALID', 'The export record is inconsistent.')
      }
      if (exportRecord.status !== 'PENDING') {
        throw new PermanentExportError('EXPORT_ALREADY_FAILED', 'The export is already failed.')
      }

      const revision = await transaction.workspaceRevision.findUnique({
        where: {
          workspaceId_version: {
            workspaceId: lease.workspaceId,
            version: BigInt(lease.revisionVersion),
          },
        },
        select: { state: true, checksum: true },
      })
      if (!revision) {
        throw new PermanentExportError('EXPORT_REVISION_MISSING', 'The export revision is unavailable.')
      }
      const stateResult = WorkspaceStateSchema.safeParse(revision.state)
      if (!stateResult.success) {
        throw new PermanentExportError(
          'EXPORT_REVISION_INVALID',
          'The export revision does not match the workspace state contract.',
        )
      }
      const state = stateResult.data
      if (checksum(state) !== revision.checksum.trim()) {
        throw new PermanentExportError('EXPORT_REVISION_CHECKSUM_INVALID', 'The export revision checksum is invalid.')
      }
      return {
        workspaceId: lease.workspaceId,
        revisionVersion: lease.revisionVersion,
        checksum: revision.checksum.trim(),
        state,
      }
    },
    { isolationLevel: 'RepeatableRead' },
  )
}

async function finalizeExport(
  prisma: PrismaClient,
  lease: WorkerLease,
  artifactKey: string,
  options: { now: number; retentionDays: number },
): Promise<void> {
  await prisma.$transaction(async (transaction) => {
    const rows = await transaction.$queryRaw<
      Array<{
        status: string
        dispatchGeneration: bigint
        workerLeaseToken: string | null
        workerLeaseExpiresAt: Date | null
      }>
    >`
      SELECT
        "status"::text AS "status",
        "dispatch_generation" AS "dispatchGeneration",
        "worker_lease_token" AS "workerLeaseToken",
        "worker_lease_expires_at" AS "workerLeaseExpiresAt"
      FROM "outbox_jobs"
      WHERE "id" = ${lease.outboxJobId}::uuid
      FOR UPDATE
    `
    const row = rows[0]
    if (
      !row ||
      row.dispatchGeneration !== lease.generation ||
      row.workerLeaseToken !== lease.token ||
      !row.workerLeaseExpiresAt ||
      row.workerLeaseExpiresAt.getTime() <= options.now ||
      (row.status !== 'leased' && row.status !== 'dispatched')
    ) {
      return
    }
    const expiresAt = new Date(options.now + options.retentionDays * 86_400_000)
    await transaction.workspaceExport.update({
      where: { id: lease.exportId },
      data: {
        status: 'COMPLETED',
        artifactKey,
        completedAt: new Date(options.now),
        expiresAt,
        lastErrorCode: null,
      },
    })
    await transaction.outboxJob.update({
      where: { id: lease.outboxJobId },
      data: {
        status: 'COMPLETED',
        completedAt: new Date(options.now),
        workerLeaseToken: null,
        workerLeaseExpiresAt: null,
        leaseToken: null,
        leaseExpiresAt: null,
        lastErrorCode: null,
        lastError: null,
      },
    })
  })
}

async function markExportFailure(
  prisma: PrismaClient,
  lease: WorkerLease,
  errorCode: string,
  requireWorkerLease = true,
): Promise<void> {
  await prisma.$transaction(async (transaction) => {
    const rows = await transaction.$queryRaw<
      Array<{
        status: string
        generation: bigint
      aggregateId: string
        workerLeaseToken: string | null
        workerLeaseExpiresAt: Date | null
      }>
    >`
      SELECT
        "status"::text AS "status",
        "dispatch_generation" AS "generation",
        "aggregate_id" AS "aggregateId",
        "worker_lease_token" AS "workerLeaseToken",
        "worker_lease_expires_at" AS "workerLeaseExpiresAt"
      FROM "outbox_jobs"
      WHERE "id" = ${lease.outboxJobId}::uuid
      FOR UPDATE
    `
    const row = rows[0]
    if (
      !row ||
      row.generation !== lease.generation ||
      row.status === 'completed' ||
      row.status === 'failed' ||
      (requireWorkerLease && row.workerLeaseToken !== lease.token) ||
      (!requireWorkerLease &&
        row.workerLeaseToken !== null &&
        row.workerLeaseExpiresAt !== null &&
        row.workerLeaseExpiresAt.getTime() > Date.now())
    ) {
      return
    }
    await transaction.outboxJob.update({
      where: { id: lease.outboxJobId },
      data: {
        status: 'FAILED',
        failedAt: new Date(),
        leaseToken: null,
        leaseExpiresAt: null,
        workerLeaseToken: null,
        workerLeaseExpiresAt: null,
        lastErrorCode: errorCode,
        lastError: 'The export job failed validation or encountered a permanent storage error.',
      },
    })
    await transaction.workspaceExport.updateMany({
      where: { id: row.aggregateId, status: 'PENDING' },
      data: { status: 'FAILED', lastErrorCode: errorCode },
    })
  })
}

async function recordTransientFailure(
  prisma: PrismaClient,
  lease: WorkerLease,
  options: { finalAttempt: boolean; retryBaseMs: number; retryMaxMs: number; now: number },
): Promise<void> {
  await prisma.$transaction(async (transaction) => {
    const rows = await transaction.$queryRaw<
      Array<{
        status: string
        generation: bigint
        attemptCount: number
        maxAttempts: number
        workerLeaseToken: string | null
      }>
    >`
      SELECT
        "status"::text AS "status",
        "dispatch_generation" AS "generation",
        "attempt_count" AS "attemptCount",
        "max_attempts" AS "maxAttempts",
        "worker_lease_token" AS "workerLeaseToken"
      FROM "outbox_jobs"
      WHERE "id" = ${lease.outboxJobId}::uuid
      FOR UPDATE
    `
    const row = rows[0]
    if (
      !row ||
      row.generation !== lease.generation ||
      row.workerLeaseToken !== lease.token ||
      row.status === 'completed' ||
      row.status === 'failed'
    ) {
      return
    }

    const exhausted = options.finalAttempt && row.attemptCount >= row.maxAttempts
    if (options.finalAttempt) {
      const delay = Math.min(
        options.retryMaxMs,
        options.retryBaseMs * 2 ** Math.min(Math.max(row.attemptCount - 1, 0), 30),
      )
      await transaction.outboxJob.update({
        where: { id: lease.outboxJobId },
        data: {
          status: exhausted ? 'FAILED' : 'PENDING',
          availableAt: new Date(options.now + delay),
          failedAt: exhausted ? new Date(options.now) : null,
          dispatchedAt: null,
          workerLeaseToken: null,
          workerLeaseExpiresAt: null,
          lastErrorCode: 'EXPORT_TRANSIENT_FAILURE',
          lastError: 'The export worker encountered a transient failure.',
        },
      })
      if (exhausted) {
        await transaction.workspaceExport.updateMany({
          where: { id: lease.exportId, status: 'PENDING' },
          data: { status: 'FAILED', lastErrorCode: 'EXPORT_RETRIES_EXHAUSTED' },
        })
      }
    } else {
      await transaction.outboxJob.update({
        where: { id: lease.outboxJobId },
        data: {
          workerLeaseToken: null,
          workerLeaseExpiresAt: null,
          lastErrorCode: 'EXPORT_TRANSIENT_FAILURE',
          lastError: 'The export worker encountered a transient failure and will retry.',
        },
      })
    }
  })
}

async function failMalformedPayload(
  prisma: PrismaClient,
  envelope: { outboxJobId: string; dispatchGeneration: string; exportId: string },
): Promise<void> {
  const generation = BigInt(envelope.dispatchGeneration)
  await prisma.$transaction(async (transaction) => {
    const rows = await transaction.$queryRaw<
      Array<{
        status: string
        generation: bigint
        aggregateId: string
        jobType: string
        aggregateType: string
        workerLeaseToken: string | null
        workerLeaseExpiresAt: Date | null
      }>
    >`
      SELECT
        "status"::text AS "status",
        "dispatch_generation" AS "generation",
        "aggregate_id" AS "aggregateId",
        "job_type" AS "jobType",
        "aggregate_type" AS "aggregateType",
        "worker_lease_token" AS "workerLeaseToken",
        "worker_lease_expires_at" AS "workerLeaseExpiresAt"
      FROM "outbox_jobs"
      WHERE "id" = ${envelope.outboxJobId}::uuid
        AND "job_type" = 'workspace_export'
        AND "aggregate_type" = 'workspace_export'
        AND "aggregate_id" = ${envelope.exportId}::uuid
        AND "status" IN ('leased', 'dispatched')
      FOR UPDATE
    `
    const row = rows[0]
    if (
      !row ||
      row.generation !== generation ||
      row.jobType !== 'workspace_export' ||
      row.aggregateType !== 'workspace_export' ||
      row.aggregateId !== envelope.exportId ||
      row.status === 'completed' ||
      row.status === 'failed' ||
      (row.workerLeaseToken !== null &&
        row.workerLeaseExpiresAt !== null &&
        row.workerLeaseExpiresAt.getTime() > Date.now())
    ) {
      return
    }
    await transaction.outboxJob.update({
      where: { id: envelope.outboxJobId },
      data: {
        status: 'FAILED',
        failedAt: new Date(),
        leaseToken: null,
        leaseExpiresAt: null,
        workerLeaseToken: null,
        workerLeaseExpiresAt: null,
        lastErrorCode: 'INVALID_JOB_PAYLOAD',
        lastError: 'The export job payload failed schema validation.',
      },
    })
    await transaction.workspaceExport.updateMany({
      where: { id: envelope.exportId, status: 'PENDING' },
      data: { status: 'FAILED', lastErrorCode: 'INVALID_JOB_PAYLOAD' },
    })
  })
}

function zodEnvelope(
  value: unknown,
): { outboxJobId: string; dispatchGeneration: string; exportId: string } | undefined {
  const parsed = z.object({
    outboxJobId: z.string().uuid(),
    dispatchGeneration: z.string().regex(/^[1-9]\d*$/),
    exportId: z.string().uuid(),
  }).passthrough().safeParse(value)
  return parsed.success ? parsed.data : undefined
}

function positiveInteger(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') {
    return fallback
  }
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error('EXPORT_WORKER_CONCURRENCY must be a positive safe integer')
  }
  return parsed
}
