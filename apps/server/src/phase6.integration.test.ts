/**
 * @jest-environment node
 */
import { randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import request from 'supertest'
import * as Y from 'yjs'
import type { OidcIdentity } from '@restate/contracts'
import { createWorkspaceApiClient } from '../../web/src/api/client.js'
import { ReStateDatabase } from '../../web/src/persistence/database.js'
import { YjsDocumentSession } from '../../web/src/sync/yjs-document.js'
import {
  YjsSnapshotOutboxDispatcher,
  type YjsSnapshotQueuePublisher,
} from './services/yjs-snapshot-dispatcher.js'
import { processYjsSnapshotJob } from './services/yjs-snapshot-worker.js'
import type { YjsSnapshotJob } from './queues/jobs.js'
import { createApp } from './app.js'
import type { TokenVerifier } from './auth/oidc.js'
import { prisma } from './db/prisma.js'

const issuer = 'https://issuer.example.test/'
const audience = 'restate-test-api'
const testTokens = new Map<string, OidcIdentity>()
const workspaceIds: string[] = []
const userIds = new Set<string>()
const localDatabases: ReStateDatabase[] = []
const verifier: TokenVerifier = {
  async verify(token) {
    const identity = testTokens.get(token)
    if (!identity) {
      throw new Error('invalid test token')
    }
    return identity
  },
}
const app = createApp({ prisma, verifier })
let apiServer: Server
let apiOrigin: string

function createToken(subject: string): string {
  userIds.add(subject)
  const token = `phase6.${randomUUID()}`
  const now = Math.floor(Date.now() / 1000)
  testTokens.set(token, {
    subject,
    issuer,
    audience,
    issuedAt: now - 1,
    expiresAt: now + 300,
  })
  return token
}

function auth(token: string): { Authorization: string } {
  return { Authorization: `Bearer ${token}` }
}

async function createWorkspace(token: string): Promise<string> {
  const response = await request(app)
    .post('/v1/workspaces')
    .set(auth(token))
    .send({ name: 'Yjs integration', initialState: { draft: {} } })
  expect(response.status).toBe(201)
  workspaceIds.push(response.body.id as string)
  return response.body.id as string
}

async function createDocument(token: string, workspaceId: string): Promise<string> {
  const response = await request(app)
    .post(`/v1/workspaces/${workspaceId}/documents`)
    .set(auth(token))
    .send({ name: 'Shared notes' })
  expect(response.status).toBe(201)
  return response.body.id as string
}

function updateBody(documentId: string, clientUpdateId: string, update: Uint8Array) {
  return {
    documentId,
    clientUpdateId,
    update: Buffer.from(update).toString('base64'),
  }
}

beforeAll(async () => {
  await prisma.$connect()
  apiServer = createServer(app)
  await new Promise<void>((resolve, reject) => {
    apiServer.once('error', reject)
    apiServer.listen(0, '127.0.0.1', resolve)
  })
  const address = apiServer.address()
  if (!address || typeof address === 'string') {
    throw new Error('Phase 6 API test server did not bind to a TCP port')
  }
  apiOrigin = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  if (workspaceIds.length > 0) {
    const documents = await prisma.yjsDocument.findMany({
      where: { workspaceId: { in: workspaceIds } },
      select: { id: true },
    })
    const documentIds = documents.map(({ id }) => id)
    await prisma.$transaction(async (transaction) => {
      await transaction.yjsSnapshot.deleteMany({ where: { documentId: { in: documentIds } } })
      await transaction.yjsUpdateReceipt.deleteMany({
        where: { documentId: { in: documentIds } },
      })
      await transaction.yjsUpdate.deleteMany({ where: { documentId: { in: documentIds } } })
      await transaction.yjsDocument.deleteMany({ where: { id: { in: documentIds } } })
      await transaction.outboxJob.deleteMany({
        where: { jobType: 'yjs_snapshot', aggregateId: { in: documentIds } },
      })
      await transaction.workspaceMember.deleteMany({
        where: { workspaceId: { in: workspaceIds } },
      })
      await transaction.workspaceRevision.deleteMany({
        where: { workspaceId: { in: workspaceIds } },
      })
      await transaction.workspace.deleteMany({ where: { id: { in: workspaceIds } } })
      await transaction.user.deleteMany({ where: { id: { in: [...userIds] } } })
    })
  }
  workspaceIds.length = 0
  userIds.clear()
  testTokens.clear()
  const databases = localDatabases.splice(0)
  for (const database of databases) {
    database.close()
    await database.delete()
  }
})

afterAll(async () => {
  apiServer.closeAllConnections()
  await new Promise<void>((resolve, reject) => {
    apiServer.close((error) => (error ? reject(error) : resolve()))
  })
  await prisma.$disconnect()
})

describe('Yjs document synchronization API', () => {
  test('persists updates atomically, replays stable receipts, and reconciles state vectors', async () => {
    const token = createToken(`phase6-owner-${randomUUID()}`)
    const workspaceId = await createWorkspace(token)
    const documentId = await createDocument(token, workspaceId)
    const clientUpdateId = randomUUID()
    const localDocument = new Y.Doc()
    localDocument.getText('body').insert(0, 'hello from offline')
    const body = updateBody(
      documentId,
      clientUpdateId,
      Y.encodeStateAsUpdate(localDocument),
    )

    const first = await request(app)
      .post(`/v1/workspaces/${workspaceId}/documents/${documentId}/updates`)
      .set(auth(token))
      .send(body)
    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({
      documentId,
      clientUpdateId,
      sequence: 1,
      replayed: false,
    })

    const replay = await request(app)
      .post(`/v1/workspaces/${workspaceId}/documents/${documentId}/updates`)
      .set(auth(token))
      .send(body)
    expect(replay.status).toBe(200)
    expect(replay.body).toMatchObject({ sequence: 1, replayed: true })

    const changedDocument = new Y.Doc()
    changedDocument.getText('body').insert(0, 'different payload')
    const reusedId = await request(app)
      .post(`/v1/workspaces/${workspaceId}/documents/${documentId}/updates`)
      .set(auth(token))
      .send(updateBody(documentId, clientUpdateId, Y.encodeStateAsUpdate(changedDocument)))
    expect(reusedId.status).toBe(409)
    expect(reusedId.body.code).toBe('IDEMPOTENCY_KEY_REUSE')

    const emptyDocument = new Y.Doc()
    const sync = await request(app)
      .post(`/v1/workspaces/${workspaceId}/documents/${documentId}/sync`)
      .set(auth(token))
      .send({
        documentId,
        stateVector: Buffer.from(Y.encodeStateVector(emptyDocument)).toString('base64'),
      })
    expect(sync.status).toBe(200)

    const restoredDocument = new Y.Doc()
    Y.applyUpdate(restoredDocument, Buffer.from(sync.body.update as string, 'base64'))
    expect(restoredDocument.getText('body').toString()).toBe('hello from offline')
    expect(sync.body.sequence).toBe(1)
  })

  test('merges independent offline edits and enforces workspace roles', async () => {
    const ownerToken = createToken(`phase6-owner-${randomUUID()}`)
    const ownerId = testTokens.get(ownerToken)?.subject
    if (!ownerId) {
      throw new Error('Owner token was not initialized')
    }
    const workspaceId = await createWorkspace(ownerToken)
    const documentId = await createDocument(ownerToken, workspaceId)
    const editorId = `phase6-editor-${randomUUID()}`
    const viewerId = `phase6-viewer-${randomUUID()}`
    userIds.add(editorId)
    userIds.add(viewerId)
    await prisma.user.createMany({
      data: [{ id: editorId }, { id: viewerId }],
    })
    await prisma.workspaceMember.createMany({
      data: [
        { workspaceId, userId: editorId, role: 'EDITOR' },
        { workspaceId, userId: viewerId, role: 'VIEWER' },
      ],
    })
    const editorToken = createToken(editorId)
    const viewerToken = createToken(viewerId)
    const localA = new Y.Doc()
    const localB = new Y.Doc()
    localA.getText('body').insert(0, 'A')
    localB.getText('body').insert(0, 'B')
    const clientAUpdateId = randomUUID()
    const clientBUpdateId = randomUUID()

    const acceptedA = await request(app)
      .post(`/v1/workspaces/${workspaceId}/documents/${documentId}/updates`)
      .set(auth(editorToken))
      .send(updateBody(documentId, clientAUpdateId, Y.encodeStateAsUpdate(localA)))
    const acceptedB = await request(app)
      .post(`/v1/workspaces/${workspaceId}/documents/${documentId}/updates`)
      .set(auth(editorToken))
      .send(updateBody(documentId, clientBUpdateId, Y.encodeStateAsUpdate(localB)))
    expect(acceptedA.status).toBe(200)
    expect(acceptedB.status).toBe(200)

    for (const localDocument of [localA, localB]) {
      const response = await request(app)
        .post(`/v1/workspaces/${workspaceId}/documents/${documentId}/sync`)
        .set(auth(editorToken))
        .send({
          documentId,
          stateVector: Buffer.from(Y.encodeStateVector(localDocument)).toString('base64'),
        })
      expect(response.status).toBe(200)
      Y.applyUpdate(localDocument, Buffer.from(response.body.update as string, 'base64'))
    }
    expect(localA.getText('body').toString()).toBe(localB.getText('body').toString())
    expect(localA.getText('body').toString()).toContain('A')
    expect(localA.getText('body').toString()).toContain('B')

    const viewerList = await request(app)
      .get(`/v1/workspaces/${workspaceId}/documents`)
      .set(auth(viewerToken))
    expect(viewerList.status).toBe(200)
    expect(viewerList.body.documents).toHaveLength(1)
    const deniedUpdate = await request(app)
      .post(`/v1/workspaces/${workspaceId}/documents/${documentId}/updates`)
      .set(auth(viewerToken))
      .send(updateBody(documentId, randomUUID(), Y.encodeStateAsUpdate(localA)))
    expect(deniedUpdate.status).toBe(403)

    const otherWorkspaceToken = createToken(`phase6-other-${randomUUID()}`)
    const otherWorkspaceId = await createWorkspace(otherWorkspaceToken)
    const deniedSync = await request(app)
      .post(`/v1/workspaces/${otherWorkspaceId}/documents/${documentId}/sync`)
      .set(auth(otherWorkspaceToken))
      .send({
        documentId,
        stateVector: Buffer.from(Y.encodeStateVector(new Y.Doc())).toString('base64'),
      })
    expect(deniedSync.status).toBe(404)
  })

  test('rejects malformed or oversized document updates before persistence', async () => {
    const token = createToken(`phase6-owner-${randomUUID()}`)
    const workspaceId = await createWorkspace(token)
    const documentId = await createDocument(token, workspaceId)
    const invalid = await request(app)
      .post(`/v1/workspaces/${workspaceId}/documents/${documentId}/updates`)
      .set(auth(token))
      .send(updateBody(documentId, randomUUID(), new Uint8Array([0xff])))
    expect(invalid.status).toBe(400)
    expect(invalid.body.code).toBe('INVALID_DOCUMENT_UPDATE')
    expect(await prisma.yjsUpdate.count({ where: { documentId } })).toBe(0)
    expect(await prisma.yjsUpdateReceipt.count({ where: { documentId } })).toBe(0)
  })

  test('restores offline edits after reload and converges after reconnect', async () => {
    const token = createToken(`phase6-owner-${randomUUID()}`)
    const workspaceId = await createWorkspace(token)
    const documentId = await createDocument(token, workspaceId)
    const databaseName = `phase6-local-${randomUUID()}`
    let database = new ReStateDatabase(databaseName)
    localDatabases.push(database)
    const api = createWorkspaceApiClient({
      baseUrl: apiOrigin,
      getAccessToken: async () => token,
    })
    let session = await YjsDocumentSession.open({
      database,
      api,
      workspaceId,
      documentId,
    })
    session.replaceText('saved while offline')
    await session.waitForLocalPersistence()
    await session.close()
    database.close()
    localDatabases.pop()

    database = new ReStateDatabase(databaseName)
    localDatabases.push(database)
    session = await YjsDocumentSession.open({
      database,
      api,
      workspaceId,
      documentId,
    })
    expect(session.text.toString()).toBe('saved while offline')
    await expect(session.synchronize()).resolves.toBe(1)
    expect(await prisma.yjsUpdate.count({ where: { documentId } })).toBe(1)
    expect(await prisma.yjsUpdateReceipt.count({ where: { documentId } })).toBe(1)

    const remoteDocument = new Y.Doc()
    const remoteSync = await api.synchronizeYjsDocument(
      workspaceId,
      documentId,
      Buffer.from(Y.encodeStateVector(remoteDocument)).toString('base64'),
    )
    Y.applyUpdate(remoteDocument, Buffer.from(remoteSync.update, 'base64'))
    expect(remoteDocument.getText('body').toString()).toBe('saved while offline')
    expect(remoteSync.sequence).toBe(1)
    expect(await prisma.yjsUpdate.count({ where: { documentId } })).toBe(1)
    await session.close()
  })

  test('dispatches a fixed-sequence snapshot and prunes only covered update bytes', async () => {
    const previousInterval = process.env.YJS_SNAPSHOT_INTERVAL
    process.env.YJS_SNAPSHOT_INTERVAL = '1'
    try {
      const token = createToken(`phase6-owner-${randomUUID()}`)
      const workspaceId = await createWorkspace(token)
      const documentId = await createDocument(token, workspaceId)
      const clientUpdateId = randomUUID()
      const localDocument = new Y.Doc()
      localDocument.getText('body').insert(0, 'checkpointed text')
      const accepted = await request(app)
        .post(`/v1/workspaces/${workspaceId}/documents/${documentId}/updates`)
        .set(auth(token))
        .send(updateBody(documentId, clientUpdateId, Y.encodeStateAsUpdate(localDocument)))
      expect(accepted.status).toBe(200)

      const queued: YjsSnapshotJob[] = []
      const queue: YjsSnapshotQueuePublisher = {
        async add(_name, data) {
          queued.push(data)
        },
        async getJob() {
          return null
        },
      }
      const dispatcher = new YjsSnapshotOutboxDispatcher(prisma, queue, {
        leaseMs: 1_000,
        addTimeoutMs: 500,
      })
      await expect(dispatcher.dispatchBatch()).resolves.toMatchObject({
        claimed: 1,
        dispatched: 1,
        failed: 0,
      })
      expect(queued).toHaveLength(1)
      const job = queued[0]
      if (!job) {
        throw new Error('Snapshot outbox job was not published')
      }
      await processYjsSnapshotJob(prisma, job, {
        workerLeaseMs: 1_000,
        heartbeatMs: 100,
        maxUpdates: 10,
        maxSnapshotBytes: 1_000_000,
      })

      expect(await prisma.yjsUpdate.count({ where: { documentId } })).toBe(0)
      expect(await prisma.yjsUpdateReceipt.count({ where: { documentId } })).toBe(1)
      await expect(
        prisma.yjsDocument.findUniqueOrThrow({ where: { id: documentId } }),
      ).resolves.toMatchObject({ latestSequence: 1n, latestSnapshotSequence: 1n })
      await expect(
        prisma.outboxJob.findUniqueOrThrow({ where: { id: job.outboxJobId } }),
      ).resolves.toMatchObject({ status: 'COMPLETED' })

      const restored = await request(app)
        .post(`/v1/workspaces/${workspaceId}/documents/${documentId}/sync`)
        .set(auth(token))
        .send({
          documentId,
          stateVector: Buffer.from(Y.encodeStateVector(new Y.Doc())).toString('base64'),
        })
      expect(restored.status).toBe(200)
      const restoredDocument = new Y.Doc()
      Y.applyUpdate(restoredDocument, Buffer.from(restored.body.update as string, 'base64'))
      expect(restoredDocument.getText('body').toString()).toBe('checkpointed text')
    } finally {
      if (previousInterval === undefined) {
        delete process.env.YJS_SNAPSHOT_INTERVAL
      } else {
        process.env.YJS_SNAPSHOT_INTERVAL = previousInterval
      }
    }
  })
})
