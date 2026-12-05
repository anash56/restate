/**
 * @jest-environment node
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Redis } from 'ioredis'
import request from 'supertest'
import type { OidcIdentity } from '@restate/contracts'
import { canonicalJsonStringify } from '@restate/contracts'
import { createApp } from './app.js'
import { prisma } from './db/prisma.js'
import { createExportQueue } from './queues/export-queue.js'
import type { QueueRuntimeConfig } from './queues/config.js'
import { JOB_NAMES } from './queues/jobs.js'
import { LocalFilesystemArtifactStore } from './services/export-storage.js'
import { cleanupOrphanedExportArtifacts } from './services/export-artifact-cleanup.js'
import {
  OutboxDispatcher,
  type ExportQueuePublisher,
} from './services/outbox-dispatcher.js'
import {
  createWorkspaceExportWorker,
  processWorkspaceExportJob,
} from './services/export-worker.js'
import {
  readWorkspaceExportStatus,
  requestWorkspaceExport,
} from './services/exports.js'
import type { TokenVerifier } from './auth/oidc.js'

const issuer = 'https://phase4.example.test/'
const audience = 'restate-phase4-test'
const userIds = new Set<string>()
const workspaceIds: string[] = []
const outboxIds: string[] = []
const tokens = new Map<string, OidcIdentity>()
const state = { draft: { title: 'Revision one' } }
const checksum = createHash('sha256')
  .update(canonicalJsonStringify(state), 'utf8')
  .digest('hex')

let ownerId: string
let workspaceId: string
let ownerToken: string
let storageRoot: string
let storage: LocalFilesystemArtifactStore
let redis: Redis
let queue: ReturnType<typeof createExportQueue>
let config: QueueRuntimeConfig
let app: ReturnType<typeof createApp>

const verifier: TokenVerifier = {
  async verify(token) {
    const identity = tokens.get(token)
    if (!identity) {
      throw new Error('Invalid test token')
    }
    return identity
  },
}

function createToken(subject: string): string {
  userIds.add(subject)
  const token = randomUUID()
  const issuedAt = Math.floor(Date.now() / 1000)
  tokens.set(token, {
    subject,
    issuer,
    audience,
    issuedAt,
    expiresAt: issuedAt + 3_600,
  })
  return token
}

function auth(token: string) {
  return { Authorization: `Bearer ${token}` }
}

async function requestExport(
  revisionVersion?: number,
): Promise<{ exportId: string; revisionVersion: number; status: 'pending' }> {
  const result = await requestWorkspaceExport(prisma, {
    workspaceId,
    requestedBy: ownerId,
    body: revisionVersion === undefined ? {} : { revisionVersion },
  })
  const record = await prisma.workspaceExport.findUniqueOrThrow({
    where: { id: result.exportId },
    select: { outboxJobId: true },
  })
  outboxIds.push(record.outboxJobId)
  return result
}

function createDispatcher(
  publisher: ExportQueuePublisher = queue,
  options: ConstructorParameters<typeof OutboxDispatcher>[2] = {},
): OutboxDispatcher {
  return new OutboxDispatcher(prisma, publisher, {
    batchSize: 10,
    leaseMs: 5_000,
    retryBaseMs: 1,
    retryMaxMs: 1,
    reconcileGraceMs: 60_000,
    addTimeoutMs: 2_000,
    random: () => 0,
    ...options,
  })
}

async function createOutboxJob(
  input: {
    exportId: string
    workspaceId: string
    generation?: bigint
    status?: 'PENDING' | 'LEASED' | 'DISPATCHED' | 'COMPLETED'
    workerLeaseToken?: string | null
    workerLeaseExpiresAt?: Date | null
    dispatchedAt?: Date | null
    leaseExpiresAt?: Date | null
    leaseToken?: string | null
    maxAttempts?: number
  },
): Promise<string> {
  const outboxJob = await prisma.outboxJob.create({
    data: {
      jobType: 'workspace_export',
      aggregateType: 'workspace_export',
      aggregateId: input.exportId,
      payload: {
        exportId: input.exportId,
        workspaceId: input.workspaceId,
        revisionVersion: 1,
        format: 'json',
      },
      status: input.status ?? 'PENDING',
      dispatchGeneration: input.generation ?? 0n,
      attemptCount: input.generation ? 1 : 0,
      ...(input.maxAttempts !== undefined ? { maxAttempts: input.maxAttempts } : {}),
      ...(input.leaseToken !== undefined ? { leaseToken: input.leaseToken } : {}),
      ...(input.leaseExpiresAt !== undefined ? { leaseExpiresAt: input.leaseExpiresAt } : {}),
      ...(input.workerLeaseToken !== undefined
        ? { workerLeaseToken: input.workerLeaseToken }
        : {}),
      ...(input.workerLeaseExpiresAt !== undefined
        ? { workerLeaseExpiresAt: input.workerLeaseExpiresAt }
        : {}),
      ...(input.dispatchedAt !== undefined ? { dispatchedAt: input.dispatchedAt } : {}),
    },
  })
  outboxIds.push(outboxJob.id)
  return outboxJob.id
}

beforeAll(async () => {
  await prisma.$connect()
  const redisUrl = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379'
  redis = new Redis(redisUrl, { maxRetriesPerRequest: null })
  await redis.ping()
  config = {
    redisUrl,
    prefix: `phase4-test-${randomUUID()}`,
    attempts: 3,
    backoffMs: 50,
    completedRetentionSeconds: 3_600,
    failedRetentionSeconds: 3_600,
  }
  queue = createExportQueue(redis, config)
  await queue.waitUntilReady()
  storageRoot = await mkdtemp(join(tmpdir(), 'restate-phase4-'))
  storage = new LocalFilesystemArtifactStore(storageRoot)
  app = createApp({ prisma, verifier, artifactStore: storage })
})

beforeEach(async () => {
  ownerId = `phase4-owner-${randomUUID()}`
  userIds.add(ownerId)
  await prisma.user.create({ data: { id: ownerId } })
  ownerToken = createToken(ownerId)
  const workspace = await prisma.workspace.create({
    data: {
      ownerId,
      name: 'Phase 4 export test',
      state,
      members: { create: { userId: ownerId, role: 'OWNER' } },
      revisions: {
        create: {
          version: 1n,
          actorId: ownerId,
          state,
          checksum,
        },
      },
    },
  })
  workspaceId = workspace.id
  workspaceIds.push(workspaceId)
})

afterEach(async () => {
  await queue.obliterate({ force: true })
  await rm(join(storageRoot, 'exports'), { recursive: true, force: true })
  if (workspaceIds.length > 0) {
    await prisma.$transaction(async (transaction) => {
      const relatedOutboxes = await transaction.workspaceExport.findMany({
        where: { workspaceId: { in: workspaceIds } },
        select: { outboxJobId: true },
      })
      await transaction.workspaceExport.deleteMany({
        where: { workspaceId: { in: workspaceIds } },
      })
      await transaction.outboxJob.deleteMany({
        where: { id: { in: [...outboxIds, ...relatedOutboxes.map((row) => row.outboxJobId)] } },
      })
      await transaction.workspaceRevision.deleteMany({
        where: { workspaceId: { in: workspaceIds } },
      })
      await transaction.workspaceMember.deleteMany({
        where: { workspaceId: { in: workspaceIds } },
      })
      await transaction.workspace.deleteMany({ where: { id: { in: workspaceIds } } })
      await transaction.user.deleteMany({ where: { id: { in: [...userIds] } } })
    })
  }
  workspaceIds.length = 0
  outboxIds.length = 0
  userIds.clear()
  tokens.clear()
})

afterAll(async () => {
  await queue.close()
  await redis.quit()
  await prisma.$disconnect()
  await rm(storageRoot, { recursive: true, force: true })
})

describe('Phase 4 transactional outbox and export workflow', () => {
  test('commits export and outbox together and rolls both back on a later transaction failure', async () => {
    const initialOutboxCount = await prisma.outboxJob.count({
      where: { jobType: 'workspace_export' },
    })
    await expect(requestExport(99)).rejects.toMatchObject({ code: 'BASE_VERSION_EXPIRED' })
    expect(await prisma.workspaceExport.count({ where: { workspaceId } })).toBe(0)
    expect(await prisma.outboxJob.count({ where: { jobType: 'workspace_export' } })).toBe(
      initialOutboxCount,
    )

    const result = await requestExport()
    const record = await prisma.workspaceExport.findUniqueOrThrow({
      where: { id: result.exportId },
      include: { outboxJob: true },
    })
    expect(record.status).toBe('PENDING')
    expect(record.outboxJob.status).toBe('PENDING')
    expect(record.outboxJob.payload).toMatchObject({
      exportId: result.exportId,
      workspaceId,
      revisionVersion: 1,
      format: 'json',
    })

    const invalidExportId = randomUUID()
    const rollbackOutboxId = randomUUID()
    await expect(
      prisma.$transaction(async (transaction) => {
        await transaction.outboxJob.create({
          data: {
            id: rollbackOutboxId,
            jobType: 'workspace_export',
            aggregateType: 'workspace_export',
            aggregateId: invalidExportId,
            payload: {},
          },
        })
        await transaction.workspaceExport.create({
          data: {
            id: invalidExportId,
            workspaceId,
            requestedBy: `missing-${randomUUID()}`,
            revisionVersion: 1n,
            format: 'json',
            outboxJobId: rollbackOutboxId,
          },
        })
      }),
    ).rejects.toMatchObject({ code: 'P2003' })
    expect(await prisma.outboxJob.findUnique({ where: { id: rollbackOutboxId } })).toBeNull()
  })

  test('denies inaccessible export requests and status reads through the API', async () => {
    const accepted = await request(app)
      .post(`/v1/workspaces/${workspaceId}/exports`)
      .set(auth(ownerToken))
      .send({})
    expect(accepted.status).toBe(202)
    expect(accepted.body).toMatchObject({ status: 'pending', revisionVersion: 1 })

    const outsiderToken = createToken(`phase4-outsider-${randomUUID()}`)
    const deniedRequest = await request(app)
      .post(`/v1/workspaces/${workspaceId}/exports`)
      .set(auth(outsiderToken))
      .send({})
    expect(deniedRequest.status).toBe(404)

    const deniedStatus = await request(app)
      .get(`/v1/exports/${accepted.body.exportId as string}`)
      .set(auth(outsiderToken))
    expect(deniedStatus.status).toBe(404)
    const deniedDownload = await request(app)
      .get(`/v1/exports/${accepted.body.exportId as string}/download`)
      .set(auth(outsiderToken))
    expect(deniedDownload.status).toBe(404)
  })

  test('two dispatchers claim one row once and the worker exports its exact immutable revision', async () => {
    const result = await requestExport()
    const first = createDispatcher()
    const second = createDispatcher()
    const [firstResult, secondResult] = await Promise.all([
      first.dispatchBatch(),
      second.dispatchBatch(),
    ])
    expect(firstResult.claimed + secondResult.claimed).toBe(1)

    const outbox = await prisma.workspaceExport.findUniqueOrThrow({
      where: { id: result.exportId },
      select: { outboxJobId: true },
    })
    const job = await queue.getJob(`outbox-${outbox.outboxJobId}-g1`)
    expect(job).not.toBeNull()
    const data = job?.data
    if (!data) {
      throw new Error('The export job was not published')
    }

    const changedState = { draft: { title: 'Revision two' } }
    const changedChecksum = createHash('sha256')
      .update(canonicalJsonStringify(changedState), 'utf8')
      .digest('hex')
    await prisma.$transaction([
      prisma.workspaceRevision.create({
        data: {
          workspaceId,
          version: 2n,
          actorId: ownerId,
          state: changedState,
          checksum: changedChecksum,
        },
      }),
      prisma.workspace.update({
        where: { id: workspaceId },
        data: { version: 2n, state: changedState },
      }),
    ])

    await processWorkspaceExportJob(prisma, storage, data)
    await processWorkspaceExportJob(prisma, storage, data)
    const status = await readWorkspaceExportStatus(prisma, {
      exportId: result.exportId,
      requestedBy: ownerId,
    })
    expect(status.status).toBe('completed')
    const download = await request(app)
      .get(`/v1/exports/${result.exportId}/download`)
      .set(auth(ownerToken))
    expect(download.status).toBe(200)
    expect(JSON.parse(download.text)).toMatchObject({
      workspaceId,
      revisionVersion: 1,
      state,
    })
    expect(
      await prisma.outboxJob.findUniqueOrThrow({ where: { id: outbox.outboxJobId } }),
    ).toMatchObject({ status: 'COMPLETED' })
  })

  test('recovers a lost Redis job and redispatches it from PostgreSQL after restart', async () => {
    const exportId = randomUUID()
    const outboxId = await createOutboxJob({
      exportId,
      workspaceId,
      generation: 1n,
      status: 'DISPATCHED',
      dispatchedAt: new Date(Date.now() - 5_000),
    })
    await prisma.workspaceExport.create({
      data: {
        id: exportId,
        workspaceId,
        requestedBy: ownerId,
        revisionVersion: 1n,
        format: 'json',
        outboxJobId: outboxId,
      },
    })

    const result = await createDispatcher(queue, { reconcileGraceMs: 1 }).dispatchBatch()
    expect(result.recovered).toBe(1)
    expect(result.dispatched).toBe(1)
    expect(await queue.getJob(`outbox-${outboxId}-g2`)).not.toBeNull()
    expect(await prisma.outboxJob.findUniqueOrThrow({ where: { id: outboxId } })).toMatchObject({
      status: 'DISPATCHED',
      dispatchGeneration: 2n,
    })
  })

  test('advances reconciliation pages past healthy waiting jobs', async () => {
    const waitingExportId = randomUUID()
    const waitingOutboxId = await createOutboxJob({
      exportId: waitingExportId,
      workspaceId,
      generation: 1n,
      status: 'DISPATCHED',
      dispatchedAt: new Date(Date.now() - 10_000),
    })
    const missingExportId = randomUUID()
    const missingOutboxId = await createOutboxJob({
      exportId: missingExportId,
      workspaceId,
      generation: 1n,
      status: 'DISPATCHED',
      dispatchedAt: new Date(Date.now() - 5_000),
    })
    for (const [exportId, outboxJobId] of [
      [waitingExportId, waitingOutboxId],
      [missingExportId, missingOutboxId],
    ]) {
      await prisma.workspaceExport.create({
        data: {
          id: exportId,
          workspaceId,
          requestedBy: ownerId,
          revisionVersion: 1n,
          format: 'json',
          outboxJobId,
        },
      })
    }
    await queue.add(
      JOB_NAMES.workspaceExport,
      {
        exportId: waitingExportId,
        workspaceId,
        revisionVersion: 1,
        format: 'json',
        outboxJobId: waitingOutboxId,
        dispatchGeneration: '1',
      },
      { jobId: `outbox-${waitingOutboxId}-g1` },
    )
    const dispatcher = createDispatcher(queue, { batchSize: 1, reconcileGraceMs: 1 })

    expect((await dispatcher.dispatchBatch()).recovered).toBe(0)
    const nextPage = await dispatcher.dispatchBatch()
    expect(nextPage.recovered).toBe(1)
    expect(nextPage.dispatched).toBe(1)
    expect(await prisma.outboxJob.findUniqueOrThrow({ where: { id: waitingOutboxId } })).toMatchObject({
      status: 'DISPATCHED',
      dispatchGeneration: 1n,
    })
    expect(await queue.getJob(`outbox-${missingOutboxId}-g2`)).not.toBeNull()
  })

  test('marks expired exhausted dispatcher leases terminal instead of leaving them stuck', async () => {
    const exportId = randomUUID()
    const workerLeaseToken = randomUUID()
    const outboxId = await createOutboxJob({
      exportId,
      workspaceId,
      generation: 1n,
      status: 'LEASED',
      leaseToken: randomUUID(),
      leaseExpiresAt: new Date(Date.now() - 1_000),
      workerLeaseToken,
      workerLeaseExpiresAt: new Date(Date.now() + 60_000),
      maxAttempts: 1,
    })
    await prisma.workspaceExport.create({
      data: {
        id: exportId,
        workspaceId,
        requestedBy: ownerId,
        revisionVersion: 1n,
        format: 'json',
        outboxJobId: outboxId,
      },
    })

    const firstResult = await createDispatcher().dispatchBatch()
    expect(firstResult.failed).toBe(0)
    expect(await prisma.outboxJob.findUniqueOrThrow({ where: { id: outboxId } })).toMatchObject({
      status: 'LEASED',
      workerLeaseToken,
    })
    await prisma.outboxJob.update({
      where: { id: outboxId },
      data: { workerLeaseExpiresAt: new Date(Date.now() - 1_000) },
    })
    const result = await createDispatcher().dispatchBatch()
    expect(result.failed).toBe(1)
    expect(await prisma.outboxJob.findUniqueOrThrow({ where: { id: outboxId } })).toMatchObject({
      status: 'FAILED',
      lastErrorCode: 'DISPATCH_RETRIES_EXHAUSTED',
    })
    expect(
      await prisma.workspaceExport.findUniqueOrThrow({ where: { id: exportId } }),
    ).toMatchObject({ status: 'FAILED', lastErrorCode: 'DISPATCH_RETRIES_EXHAUSTED' })
  })

  test('records Redis submission failures, retries boundedly, and exposes terminal failures', async () => {
    const result = await requestWorkspaceExport(prisma, {
      workspaceId,
      requestedBy: ownerId,
      body: {},
      maxAttempts: 2,
    })
    const exportRecord = await prisma.workspaceExport.findUniqueOrThrow({
      where: { id: result.exportId },
      select: { outboxJobId: true },
    })
    outboxIds.push(exportRecord.outboxJobId)
    const unavailablePublisher: ExportQueuePublisher = {
      async add() {
        throw new Error('Redis unavailable')
      },
      async getJob() {
        return null
      },
    }

    await createDispatcher(unavailablePublisher).dispatchBatch()
    expect(
      await prisma.outboxJob.findUniqueOrThrow({ where: { id: exportRecord.outboxJobId } }),
    ).toMatchObject({ status: 'PENDING', attemptCount: 1, lastErrorCode: 'QUEUE_SUBMISSION_FAILED' })
    await createDispatcher(unavailablePublisher).dispatchBatch()
    expect(
      await prisma.outboxJob.findUniqueOrThrow({ where: { id: exportRecord.outboxJobId } }),
    ).toMatchObject({ status: 'FAILED', attemptCount: 2, lastErrorCode: 'QUEUE_SUBMISSION_FAILED' })
    expect(
      await prisma.workspaceExport.findUniqueOrThrow({ where: { id: result.exportId } }),
    ).toMatchObject({ status: 'FAILED', lastErrorCode: 'QUEUE_SUBMISSION_FAILED' })
  })

  test('retries an uncertain enqueue with a new fenced generation and never applies the stale job', async () => {
    const result = await requestExport()
    const outbox = await prisma.workspaceExport.findUniqueOrThrow({
      where: { id: result.exportId },
      select: { outboxJobId: true },
    })
    const faultingPrisma = prismaWithOneOutboxUpdateFailure()
    const firstDispatcher = new OutboxDispatcher(faultingPrisma, queue, {
      leaseMs: 5_000,
      retryBaseMs: 1,
      retryMaxMs: 1,
      random: () => 0,
      addTimeoutMs: 2_000,
    })

    const firstResult = await firstDispatcher.dispatchBatch()
    expect(firstResult.failed).toBe(1)
    expect(await queue.getJob(`outbox-${outbox.outboxJobId}-g1`)).not.toBeNull()

    await createDispatcher().dispatchBatch()
    const staleJob = await queue.getJob(`outbox-${outbox.outboxJobId}-g1`)
    const currentJob = await queue.getJob(`outbox-${outbox.outboxJobId}-g2`)
    if (!staleJob || !currentJob) {
      throw new Error('Expected both generations to be present in Redis')
    }
    await processWorkspaceExportJob(prisma, storage, staleJob.data)
    expect(
      await prisma.workspaceExport.findUniqueOrThrow({ where: { id: result.exportId } }),
    ).toMatchObject({ status: 'PENDING', artifactKey: null })
    await processWorkspaceExportJob(prisma, storage, currentJob.data)
    expect(
      await prisma.workspaceExport.findUniqueOrThrow({ where: { id: result.exportId } }),
    ).toMatchObject({ status: 'COMPLETED' })
  })

  test('returns transient worker failures to BullMQ retry and makes permanent payload errors terminal', async () => {
    const transientExport = await requestExport()
    await createDispatcher().dispatchBatch()
    const transientRecord = await prisma.workspaceExport.findUniqueOrThrow({
      where: { id: transientExport.exportId },
      select: { outboxJobId: true },
    })
    const transientJob = await queue.getJob(`outbox-${transientRecord.outboxJobId}-g1`)
    if (!transientJob) {
      throw new Error('Expected a dispatched transient test job')
    }
    let failOnce = true
    const failOnceStorage = {
      put: async (key: string, content: Buffer) => {
        if (failOnce) {
          failOnce = false
          throw new Error('Temporary object-store outage')
        }
        await storage.put(key, content)
      },
      get: storage.get.bind(storage),
      open: storage.open.bind(storage),
      list: storage.list.bind(storage),
      delete: storage.delete.bind(storage),
    }
    await expect(
      processWorkspaceExportJob(prisma, failOnceStorage, transientJob.data, 0, 3),
    ).rejects.toThrow('Temporary object-store outage')
    expect(
      await prisma.outboxJob.findUniqueOrThrow({ where: { id: transientRecord.outboxJobId } }),
    ).toMatchObject({ status: 'DISPATCHED', workerLeaseToken: null })
    await processWorkspaceExportJob(prisma, storage, transientJob.data, 1, 3)
    expect(
      await prisma.workspaceExport.findUniqueOrThrow({ where: { id: transientExport.exportId } }),
    ).toMatchObject({ status: 'COMPLETED' })

    const permanentExport = await requestExport()
    await createDispatcher().dispatchBatch()
    const permanentRecord = await prisma.workspaceExport.findUniqueOrThrow({
      where: { id: permanentExport.exportId },
      select: { outboxJobId: true },
    })
    const permanentJob = await queue.getJob(`outbox-${permanentRecord.outboxJobId}-g1`)
    if (!permanentJob) {
      throw new Error('Expected a dispatched permanent test job')
    }
    await expect(
      processWorkspaceExportJob(
        prisma,
        storage,
        { ...permanentJob.data, format: 'unsupported' },
      ),
    ).rejects.toThrow('The export job payload is invalid.')
    expect(
      await prisma.workspaceExport.findUniqueOrThrow({ where: { id: permanentExport.exportId } }),
    ).toMatchObject({ status: 'FAILED', lastErrorCode: 'INVALID_JOB_PAYLOAD' })
  })

  test('recovers a failed BullMQ attempt after worker restart using the same job payload', async () => {
    const result = await requestExport()
    await createDispatcher().dispatchBatch()
    const outbox = await prisma.workspaceExport.findUniqueOrThrow({
      where: { id: result.exportId },
      select: { outboxJobId: true },
    })
    const job = await queue.getJob(`outbox-${outbox.outboxJobId}-g1`)
    if (!job) {
      throw new Error('Expected the export job to be available for the worker')
    }
    const originalData = structuredClone(job.data)
    let failOnce = true
    const restartStorage = {
      async put(key: string, content: Buffer) {
        if (failOnce) {
          failOnce = false
          throw new Error('Worker interrupted during temporary storage')
        }
        await storage.put(key, content)
      },
      get: storage.get.bind(storage),
      open: storage.open.bind(storage),
      list: storage.list.bind(storage),
      delete: storage.delete.bind(storage),
    }

    const firstWorker = createWorkspaceExportWorker(prisma, restartStorage, redis, config, {
      heartbeatMs: 50,
      workerLeaseMs: 1_000,
    })
    const failedAttempt = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('BullMQ worker did not fail its first attempt')), 5_000)
      firstWorker.once('failed', (failedJob) => {
        if (failedJob?.id === job.id) {
          clearTimeout(timeout)
          resolve()
        }
      })
    })
    try {
      await firstWorker.waitUntilReady()
      await failedAttempt
    } finally {
      await firstWorker.close()
    }
    expect(await job.getState()).toBe('delayed')
    expect(job.data).toEqual(originalData)

    const restartedWorker = createWorkspaceExportWorker(prisma, storage, redis, config, {
      heartbeatMs: 50,
      workerLeaseMs: 1_000,
    })
    try {
      await restartedWorker.waitUntilReady()
      const deadline = Date.now() + 10_000
      let state = await job.getState()
      while (state !== 'completed' && state !== 'failed' && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25))
        state = await job.getState()
      }
      expect(state).toBe('completed')
    } finally {
      await restartedWorker.close()
    }
    expect(
      await prisma.workspaceExport.findUniqueOrThrow({ where: { id: result.exportId } }),
    ).toMatchObject({ status: 'COMPLETED' })
    expect(job.data).toEqual(originalData)
  })

  test('preserves canonical and live-lease artifacts while deleting only aged orphans', async () => {
    const canonicalExportId = randomUUID()
    const canonicalOutboxId = await createOutboxJob({
      exportId: canonicalExportId,
      workspaceId,
      generation: 1n,
      status: 'COMPLETED',
    })
    const canonicalKey = `exports/${canonicalExportId}/g-1/${randomUUID()}.json`
    await prisma.workspaceExport.create({
      data: {
        id: canonicalExportId,
        workspaceId,
        requestedBy: ownerId,
        revisionVersion: 1n,
        format: 'json',
        outboxJobId: canonicalOutboxId,
        status: 'COMPLETED',
        artifactKey: canonicalKey,
        completedAt: new Date(),
      },
    })

    const expiredExportId = randomUUID()
    const expiredOutboxId = await createOutboxJob({
      exportId: expiredExportId,
      workspaceId,
      generation: 1n,
      status: 'COMPLETED',
    })
    const expiredKey = `exports/${expiredExportId}/g-1/${randomUUID()}.json`
    await prisma.workspaceExport.create({
      data: {
        id: expiredExportId,
        workspaceId,
        requestedBy: ownerId,
        revisionVersion: 1n,
        format: 'json',
        outboxJobId: expiredOutboxId,
        status: 'COMPLETED',
        artifactKey: expiredKey,
        completedAt: new Date(Date.now() - 3 * 86_400_000),
        expiresAt: new Date(Date.now() - 86_400_000),
      },
    })

    const activeExportId = randomUUID()
    const leaseToken = randomUUID()
    const activeOutboxId = await createOutboxJob({
      exportId: activeExportId,
      workspaceId,
      generation: 1n,
      status: 'DISPATCHED',
      workerLeaseToken: leaseToken,
      workerLeaseExpiresAt: new Date(Date.now() + 60_000),
      dispatchedAt: new Date(),
    })
    await prisma.workspaceExport.create({
      data: {
        id: activeExportId,
        workspaceId,
        requestedBy: ownerId,
        revisionVersion: 1n,
        format: 'json',
        outboxJobId: activeOutboxId,
      },
    })

    const liveKey = `exports/${activeExportId}/g-1/${leaseToken}.json`
    const orphanKey = `exports/${randomUUID()}/g-1/${randomUUID()}.json`
    const oldTime = new Date(Date.now() - 2 * 86_400_000)
    for (const key of [canonicalKey, expiredKey, liveKey, orphanKey]) {
      await storage.put(key, Buffer.from('{}'))
      const path = join(storageRoot, ...key.split('/'))
      await utimes(path, oldTime, oldTime)
    }

    const result = await cleanupOrphanedExportArtifacts(prisma, storage, {
      minimumAgeMs: 86_400_000,
      workerLeaseMs: 60_000,
    })
    expect(result).toMatchObject({ scanned: 4, deleted: 2 })
    await expect(storage.get(canonicalKey)).resolves.toEqual(Buffer.from('{}'))
    await expect(storage.get(liveKey)).resolves.toEqual(Buffer.from('{}'))
    await expect(storage.get(orphanKey)).rejects.toThrow()
    await expect(storage.get(expiredKey)).rejects.toThrow()
    expect(
      await readWorkspaceExportStatus(prisma, {
        exportId: expiredExportId,
        requestedBy: ownerId,
      }),
    ).toMatchObject({ status: 'completed', downloadUrl: null })
  })
})

function prismaWithOneOutboxUpdateFailure() {
  let fail = true
  const outboxJob = new Proxy(prisma.outboxJob, {
    get(target, property, receiver) {
      if (property === 'updateMany') {
        return async (...args: Parameters<typeof prisma.outboxJob.updateMany>) => {
          if (fail) {
            fail = false
            throw new Error('Simulated dispatcher crash after enqueue')
          }
          return target.updateMany(...args)
        }
      }
      const value = Reflect.get(target, property, receiver) as unknown
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return new Proxy(prisma, {
    get(target, property, receiver) {
      if (property === 'outboxJob') {
        return outboxJob
      }
      const value = Reflect.get(target, property, receiver) as unknown
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}
