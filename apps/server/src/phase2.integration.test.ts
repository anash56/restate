/**
 * @jest-environment node
 */
import { randomUUID } from 'node:crypto'
import type { Server } from 'node:http'
import { Prisma } from '@prisma/client'
import request from 'supertest'
import type { JsonObject, OidcIdentity } from '@restate/contracts'
import {
  cacheWorkspace,
  captureWorkspaceEdit,
  getCachedWorkspace,
  listWorkspaceOperations,
  ReStateDatabase,
} from '../../web/src/persistence/database.js'
import {
  createWorkspaceApiClient,
  WorkspaceApiError,
  type WorkspaceSyncApiClient,
} from '../../web/src/api/client.js'
import { WorkspaceSyncCoordinator } from '../../web/src/sync/coordinator.js'
import { createApp } from './app.js'
import type { TokenVerifier } from './auth/oidc.js'
import { prisma } from './db/prisma.js'
import { lockAuthorizedWorkspace, lockMemberForRevocation } from './services/workspace-access.js'

const issuer = 'https://issuer.example.test/'
const audience = 'restate-test-api'
const operationIds: string[] = []
const workspaceIds: string[] = []
const userIds = new Set<string>()
const testTokens = new Map<string, { identity?: OidcIdentity; error?: string }>()
let app: ReturnType<typeof createApp>
let apiOrigin: string
let apiServer: Server
const localDatabases: ReStateDatabase[] = []
const testVerifier: TokenVerifier = {
  async verify(token) {
    const entry = testTokens.get(token)
    if (!entry?.identity) {
      throw new Error(entry?.error ?? 'invalid signature')
    }
    return entry.identity
  },
}

function createToken(
  subject: string,
  options: {
    issuer?: string
    audience?: string
    expiresAt?: number
    invalid?: string
  } = {},
): string {
  userIds.add(subject)
  const token = `test.${randomUUID()}`
  const now = Math.floor(Date.now() / 1000)
  const identity: OidcIdentity = {
    subject,
    issuer: options.issuer ?? issuer,
    audience: options.audience ?? audience,
    issuedAt: now - 1,
    expiresAt: options.expiresAt ?? now + 300,
  }
  const audienceMatches = Array.isArray(identity.audience)
    ? identity.audience.includes(audience)
    : identity.audience === audience
  const invalidClaim =
    identity.issuer !== issuer || !audienceMatches || identity.expiresAt <= now
  testTokens.set(token, {
    identity: invalidClaim || options.invalid ? undefined : identity,
    error: invalidClaim || options.invalid ? options.invalid ?? 'invalid claims' : undefined,
  })
  return token
}

function auth(token: string) {
  return { Authorization: `Bearer ${token}` }
}

async function createWorkspace(
  token: string,
  initialState: JsonObject = { draft: { title: 'Initial' } },
) {
  const response = await request(app)
    .post('/v1/workspaces')
    .set(auth(token))
    .send({ name: 'Phase 2 integration', initialState })
  expect(response.status).toBe(201)
  workspaceIds.push(response.body.id as string)
  return response.body as {
    id: string
    name: string
    version: number
    state: JsonObject
    updatedAt: string
  }
}

async function createLocalSyncContext(
  token: string,
  workspace: Awaited<ReturnType<typeof createWorkspace>>,
  fetchImplementation: typeof fetch = globalThis.fetch,
) {
  const database = new ReStateDatabase(`phase3-${randomUUID()}`)
  localDatabases.push(database)
  await cacheWorkspace(database, {
    id: workspace.id,
    name: workspace.name,
    state: workspace.state,
    serverVersion: workspace.version,
    updatedAt: Date.parse(workspace.updatedAt),
  })
  const api = createWorkspaceApiClient({
    baseUrl: apiOrigin,
    getAccessToken: async () => token,
    fetchImplementation,
    timeoutMs: 5_000,
  })
  return { database, api }
}

async function createMember(
  workspaceId: string,
  subject: string,
  role: 'EDITOR' | 'VIEWER',
): Promise<void> {
  userIds.add(subject)
  await prisma.user.upsert({
    where: { id: subject },
    create: { id: subject },
    update: {},
  })
  await prisma.workspaceMember.create({
    data: { workspaceId, userId: subject, role },
  })
}

async function submitOperation(
  token: string,
  workspaceId: string,
  operationId: string,
  baseVersion: number,
  changes: Array<Record<string, unknown>>,
) {
  operationIds.push(operationId)
  return request(app)
    .post(`/v1/workspaces/${workspaceId}/operations`)
    .set(auth(token))
    .send({ operationId, baseVersion, changes })
}

async function waitForBlockedWorkspaceLock(): Promise<void> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const waiting = await prisma.$queryRaw<Array<{ query: string }>>`
      SELECT query
      FROM pg_stat_activity
      WHERE datname = current_database()
        AND wait_event_type = 'Lock'
        AND query ILIKE '%FOR UPDATE%'
        AND query ILIKE '%FROM "workspaces"%'
    `
    if (waiting.length > 0) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('Timed out waiting for a transaction blocked on a workspace lock')
}

beforeAll(async () => {
  app = createApp({
    prisma,
    verifier: testVerifier,
  })
  apiServer = app.listen(0, '127.0.0.1')
  await new Promise<void>((resolve, reject) => {
    apiServer.once('error', reject)
    apiServer.once('listening', resolve)
  })
  const address = apiServer.address()
  if (!address || typeof address === 'string') {
    throw new Error('Phase 3 API test server did not bind to a TCP port')
  }
  apiOrigin = `http://127.0.0.1:${address.port}`
  await prisma.$connect()
})

beforeEach(async () => {
  const ownerId = `phase2-owner-${randomUUID()}`
  const ownerToken = await createToken(ownerId)
  await createWorkspace(ownerToken)
})

afterEach(async () => {
  if (workspaceIds.length > 0) {
    await prisma.$transaction(async (transaction) => {
      await transaction.conflict.deleteMany({
        where: { operation: { workspaceId: { in: workspaceIds } } },
      })
      await transaction.operation.deleteMany({ where: { workspaceId: { in: workspaceIds } } })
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
  operationIds.length = 0
  userIds.clear()
  testTokens.clear()
  const databases = localDatabases.splice(0)
  for (const localDatabase of databases) {
    localDatabase.close()
  }
  for (const localDatabase of databases) {
    await localDatabase.delete()
  }
})

afterAll(async () => {
  apiServer.closeAllConnections()
  await new Promise<void>((resolve, reject) => {
    apiServer.close((error) => (error ? reject(error) : resolve()))
  })
  await prisma.$disconnect()
})

describe('Phase 2 authenticated API and PostgreSQL transactions', () => {
  test('rejects missing, invalid-signature, wrong-issuer, wrong-audience, and expired credentials', async () => {
    const ownerId = `auth-owner-${randomUUID()}`
    const invalidSignature = await createToken(`bad-signature-${randomUUID()}`, {
      invalid: 'invalid signature',
    })
    const wrongIssuer = await createToken(`wrong-issuer-${randomUUID()}`, {
      issuer: 'http://127.0.0.1/wrong',
    })
    const wrongAudience = await createToken(`wrong-audience-${randomUUID()}`, {
      audience: 'another-api',
    })
    const expired = await createToken(`expired-${randomUUID()}`, {
      expiresAt: Math.floor(Date.now() / 1000) - 30,
    })

    const responses = await Promise.all([
      request(app).get('/v1/auth/me'),
      request(app).get('/v1/auth/me').set(auth(invalidSignature)),
      request(app).get('/v1/auth/me').set(auth(wrongIssuer)),
      request(app).get('/v1/auth/me').set(auth(wrongAudience)),
      request(app).get('/v1/auth/me').set(auth(expired)),
    ])
    for (const response of responses) {
      expect(response.status).toBe(401)
      expect(response.body).toMatchObject({ code: 'UNAUTHENTICATED' })
      expect(response.body.requestId).toBeTruthy()
    }
    expect(await prisma.user.findUnique({ where: { id: ownerId } })).toBeNull()
  })

  test('validates a signed identity and uses only the verified subject', async () => {
    const subject = `auth-valid-${randomUUID()}`
    const token = await createToken(subject)
    const response = await request(app).get('/v1/auth/me').set(auth(token))

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ userId: subject })
    expect(await prisma.user.findUnique({ where: { id: subject } })).not.toBeNull()
  })

  test('creates an owner membership and initial revision atomically; lists only memberships', async () => {
    const ownerId = `workspace-owner-${randomUUID()}`
    const ownerToken = await createToken(ownerId)
    const workspace = await createWorkspace(ownerToken, { draft: { title: 'Initial' } })
    const databaseWorkspace = await prisma.workspace.findUnique({
      where: { id: workspace.id },
      include: { members: true, revisions: true },
    })

    expect(databaseWorkspace?.version).toBe(1n)
    expect(databaseWorkspace?.members).toMatchObject([{ userId: ownerId, role: 'OWNER' }])
    expect(databaseWorkspace?.revisions).toHaveLength(1)
    expect(databaseWorkspace?.revisions[0]?.state).toEqual({ draft: { title: 'Initial' } })

    const outsiderId = `workspace-outsider-${randomUUID()}`
    const outsiderToken = await createToken(outsiderId)
    const listed = await request(app).get('/v1/workspaces').set(auth(ownerToken))
    const outsiderList = await request(app).get('/v1/workspaces').set(auth(outsiderToken))
    expect(listed.body.workspaces).toContainEqual(
      expect.objectContaining({ id: workspace.id, role: 'owner', version: 1 }),
    )
    expect(outsiderList.body.workspaces).toEqual([])

    const state = await request(app)
      .get(`/v1/workspaces/${workspace.id}/state`)
      .set(auth(ownerToken))
    expect(state.status).toBe(200)
    expect(state.body).toMatchObject({ version: 1, state: { draft: { title: 'Initial' } } })
  })

  test('enforces owner, editor, viewer, and non-member authorization', async () => {
    const ownerId = `role-owner-${randomUUID()}`
    const editorId = `role-editor-${randomUUID()}`
    const viewerId = `role-viewer-${randomUUID()}`
    const outsiderId = `role-outsider-${randomUUID()}`
    const ownerToken = await createToken(ownerId)
    const editorToken = await createToken(editorId)
    const viewerToken = await createToken(viewerId)
    const outsiderToken = await createToken(outsiderId)
    const workspace = await createWorkspace(ownerToken)
    await createMember(workspace.id, editorId, 'EDITOR')
    await createMember(workspace.id, viewerId, 'VIEWER')

    const ownerRead = await request(app)
      .get(`/v1/workspaces/${workspace.id}/state`)
      .set(auth(ownerToken))
    const editorRead = await request(app)
      .get(`/v1/workspaces/${workspace.id}/state`)
      .set(auth(editorToken))
    const viewerRead = await request(app)
      .get(`/v1/workspaces/${workspace.id}/state`)
      .set(auth(viewerToken))
    const outsiderRead = await request(app)
      .get(`/v1/workspaces/${workspace.id}/state`)
      .set(auth(outsiderToken))
    expect([ownerRead.status, editorRead.status, viewerRead.status]).toEqual([200, 200, 200])
    expect(outsiderRead.status).toBe(404)

    const ownerEdit = await submitOperation(ownerToken, workspace.id, randomUUID(), 1, [
      { op: 'set', path: '/draft/title', value: 'Owner edit' },
    ])
    const editorEdit = await submitOperation(editorToken, workspace.id, randomUUID(), 2, [
      { op: 'set', path: '/draft/summary', value: 'Editor edit' },
    ])
    const viewerEdit = await submitOperation(viewerToken, workspace.id, randomUUID(), 1, [
      { op: 'set', path: '/draft/title', value: 'Denied edit' },
    ])
    const outsiderEdit = await submitOperation(outsiderToken, workspace.id, randomUUID(), 1, [
      { op: 'set', path: '/draft/title', value: 'Denied edit' },
    ])
    expect(ownerEdit.status).toBe(200)
    expect(editorEdit.status).toBe(200)
    expect(viewerEdit.status).toBe(403)
    expect(outsiderEdit.status).toBe(404)

    const ownerRevokes = await request(app)
      .delete(`/v1/workspaces/${workspace.id}/members/${viewerId}`)
      .set(auth(ownerToken))
    const revokedEdit = await submitOperation(viewerToken, workspace.id, randomUUID(), 3, [
      { op: 'set', path: '/draft/summary', value: 'Revoked edit' },
    ])
    expect(ownerRevokes.status).toBe(204)
    expect(revokedEdit.status).toBe(404)

    const editorRevokes = await request(app)
      .delete(`/v1/workspaces/${workspace.id}/members/${editorId}`)
      .set(auth(editorToken))
    const ownerRevokesSelf = await request(app)
      .delete(`/v1/workspaces/${workspace.id}/members/${ownerId}`)
      .set(auth(ownerToken))
    expect(editorRevokes.status).toBe(403)
    expect(ownerRevokesSelf.status).toBe(409)
  })

  test('merges disjoint stale edits and persists conflict receipts without changing state', async () => {
    const ownerId = `merge-owner-${randomUUID()}`
    const token = await createToken(ownerId)
    const workspace = await createWorkspace(token, {
      draft: { title: 'Initial' },
      tabs: [{ scrollY: 0 }],
    })

    const first = await submitOperation(token, workspace.id, randomUUID(), 1, [
      { op: 'set', path: '/draft/title', value: 'Remote title' },
    ])
    const disjoint = await submitOperation(token, workspace.id, randomUUID(), 1, [
      { op: 'set', path: '/tabs/0/scrollY', value: 42 },
    ])
    expect(first.body.status).toBe('accepted')
    expect(disjoint.body).toMatchObject({
      status: 'accepted',
      resultVersion: 3,
      resultState: { draft: { title: 'Remote title' }, tabs: [{ scrollY: 42 }] },
    })

    const conflictId = randomUUID()
    const conflicting = await submitOperation(token, workspace.id, conflictId, 1, [
      { op: 'set', path: '/draft/title', value: 'Another title' },
    ])
    expect(conflicting.status).toBe(409)
    expect(conflicting.body).toMatchObject({
      code: 'STATE_CONFLICT',
      status: 'conflict',
      replayed: false,
      conflictingPaths: ['/draft/title'],
    })
    const afterConflict = await prisma.workspace.findUniqueOrThrow({
      where: { id: workspace.id },
    })
    expect(afterConflict.version).toBe(3n)
    expect(afterConflict.state).toEqual({
      draft: { title: 'Remote title' },
      tabs: [{ scrollY: 42 }],
    })
    expect(await prisma.conflict.count({ where: { operationId: conflictId } })).toBe(1)

    const replay = await submitOperation(token, workspace.id, conflictId, 1, [
      { op: 'set', path: '/draft/title', value: 'Another title' },
    ])
    expect(replay.status).toBe(409)
    expect(replay.body).toMatchObject({ replayed: true, conflictingPaths: ['/draft/title'] })
  })

  test('replays an immutable accepted result, rejects altered/global ID reuse, and serializes retries', async () => {
    const ownerId = `idempotency-owner-${randomUUID()}`
    const token = await createToken(ownerId)
    const firstWorkspace = await createWorkspace(token)
    const secondWorkspace = await createWorkspace(token)
    const editorId = `idempotency-editor-${randomUUID()}`
    const editorToken = createToken(editorId)
    await createMember(firstWorkspace.id, editorId, 'EDITOR')
    const operationId = randomUUID()
    const payload = [{ op: 'set', path: '/draft/title', value: 'Accepted once' }]

    const concurrent = await Promise.all([
      submitOperation(token, firstWorkspace.id, operationId, 1, payload),
      submitOperation(token, firstWorkspace.id, operationId, 1, payload),
    ])
    expect(concurrent.map((item) => item.status).sort()).toEqual([200, 200])
    expect(concurrent.map((item) => item.body.replayed).sort()).toEqual([false, true])
    expect(await prisma.workspaceRevision.count({ where: { workspaceId: firstWorkspace.id } })).toBe(2)

    const altered = await submitOperation(token, firstWorkspace.id, operationId, 1, [
      { op: 'set', path: '/draft/title', value: 'Altered body' },
    ])
    const crossWorkspace = await submitOperation(token, secondWorkspace.id, operationId, 1, payload)
    const otherActor = await submitOperation(editorToken, firstWorkspace.id, operationId, 1, payload)
    expect(altered.status).toBe(409)
    expect(crossWorkspace.status).toBe(409)
    expect(otherActor.status).toBe(409)
    expect(altered.body.code).toBe('IDEMPOTENCY_KEY_REUSE')
    expect(crossWorkspace.body.code).toBe('IDEMPOTENCY_KEY_REUSE')
    expect(otherActor.body.code).toBe('IDEMPOTENCY_KEY_REUSE')

    const receipt = await request(app)
      .get(`/v1/workspaces/${firstWorkspace.id}/operations/${operationId}`)
      .set(auth(token))
    expect(receipt.status).toBe(200)
    expect(receipt.body).toMatchObject({
      operationId,
      status: 'accepted',
      resultVersion: 2,
      resultState: { draft: { title: 'Accepted once' } },
      replayed: true,
    })
  })

  test('recovers global UUID races across workspace locks without duplicate effects', async () => {
    const ownerId = `global-race-owner-${randomUUID()}`
    const token = await createToken(ownerId)
    const left = await createWorkspace(token)
    const right = await createWorkspace(token)
    const operationId = randomUUID()
    const results = await Promise.all([
      submitOperation(token, left.id, operationId, 1, [
        { op: 'set', path: '/draft/title', value: 'Left' },
      ]),
      submitOperation(token, right.id, operationId, 1, [
        { op: 'set', path: '/draft/title', value: 'Right' },
      ]),
    ])

    expect(results.map((result) => result.status).sort()).toEqual([200, 409])
    expect(results.find((result) => result.status === 409)?.body.code).toBe(
      'IDEMPOTENCY_KEY_REUSE',
    )
    const revisionCounts = await Promise.all([
      prisma.workspaceRevision.count({ where: { workspaceId: left.id } }),
      prisma.workspaceRevision.count({ where: { workspaceId: right.id } }),
    ])
    expect(revisionCounts.sort()).toEqual([1, 2])
  })

  test('serializes parallel distinct operations and preserves both disjoint changes', async () => {
    const ownerId = `parallel-owner-${randomUUID()}`
    const token = createToken(ownerId)
    const workspace = await createWorkspace(token, {
      draft: { title: 'Initial' },
      tabs: [{ scrollY: 0 }],
    })
    const results = await Promise.all([
      submitOperation(token, workspace.id, randomUUID(), 1, [
        { op: 'set', path: '/draft/title', value: 'Parallel title' },
      ]),
      submitOperation(token, workspace.id, randomUUID(), 1, [
        { op: 'set', path: '/tabs/0/scrollY', value: 64 },
      ]),
    ])

    expect(results.map((result) => result.status)).toEqual([200, 200])
    expect(results.map((result) => result.body.resultVersion).sort()).toEqual([2, 3])
    expect(await prisma.workspaceRevision.count({ where: { workspaceId: workspace.id } })).toBe(3)
    expect(await prisma.workspace.findUniqueOrThrow({ where: { id: workspace.id } })).toMatchObject({
      version: 3n,
      state: { draft: { title: 'Parallel title' }, tabs: [{ scrollY: 64 }] },
    })
  })

  test('paginates newest-first history and returns no other actor receipt', async () => {
    const ownerId = `history-owner-${randomUUID()}`
    const otherId = `history-other-${randomUUID()}`
    const token = await createToken(ownerId)
    const otherToken = await createToken(otherId)
    const workspace = await createWorkspace(token)
    const firstId = randomUUID()
    const secondId = randomUUID()
    await submitOperation(token, workspace.id, firstId, 1, [
      { op: 'set', path: '/draft/title', value: 'First' },
    ])
    await submitOperation(token, workspace.id, secondId, 2, [
      { op: 'set', path: '/draft/title', value: 'Second' },
    ])

    const firstPage = await request(app)
      .get(`/v1/workspaces/${workspace.id}/operations?limit=1`)
      .set(auth(token))
    expect(firstPage.body.operations).toHaveLength(1)
    expect(firstPage.body.operations[0].operationId).toBe(secondId)
    expect(firstPage.body.nextCursor).toBeTruthy()
    const secondPage = await request(app)
      .get(
        `/v1/workspaces/${workspace.id}/operations?limit=1&cursor=${encodeURIComponent(firstPage.body.nextCursor)}`,
      )
      .set(auth(token))
    expect(secondPage.body.operations[0].operationId).toBe(firstId)

    const otherReceipt = await request(app)
      .get(`/v1/workspaces/${workspace.id}/operations/${firstId}`)
      .set(auth(otherToken))
    expect(otherReceipt.status).toBe(404)
  })

  test('rolls back revision and workspace changes when PostgreSQL rejects receipt insertion', async () => {
    const ownerId = `rollback-owner-${randomUUID()}`
    const token = await createToken(ownerId)
    const workspace = await createWorkspace(token)
    const triggerFunction = `phase2_fail_operation_${randomUUID().replace(/-/g, '')}`
    const triggerName = `${triggerFunction}_trigger`
    const operationId = randomUUID()
    operationIds.push(operationId)
    await prisma.$executeRaw`CREATE FUNCTION ${Prisma.raw(`"${triggerFunction}"`)}()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'forced integration failure'; END; $$`
    await prisma.$executeRaw`CREATE TRIGGER ${Prisma.raw(`"${triggerName}"`)}
      BEFORE INSERT ON "operations" FOR EACH ROW
      EXECUTE FUNCTION ${Prisma.raw(`"${triggerFunction}"`)}()`
    try {
      const response = await submitOperation(token, workspace.id, operationId, 1, [
        { op: 'set', path: '/draft/title', value: 'Must roll back' },
      ])
      expect(response.status).toBe(500)
      expect(response.body).toMatchObject({ code: 'SERVER_ERROR' })
      expect(response.body.message).not.toContain('forced integration failure')
      expect(
        await prisma.workspace.findUniqueOrThrow({ where: { id: workspace.id } }),
      ).toMatchObject({ version: 1n, state: { draft: { title: 'Initial' } } })
      expect(await prisma.workspaceRevision.count({ where: { workspaceId: workspace.id } })).toBe(1)
      expect(await prisma.operation.findUnique({ where: { id: operationId } })).toBeNull()
    } finally {
      await prisma.$executeRaw`DROP TRIGGER IF EXISTS ${Prisma.raw(`"${triggerName}"`)} ON "operations"`
      await prisma.$executeRaw`DROP FUNCTION IF EXISTS ${Prisma.raw(`"${triggerFunction}"`)}()`
    }
  })

  test('serializes operation authorization before a revocation commit', async () => {
    const ownerId = `lock-owner-${randomUUID()}`
    const editorId = `lock-editor-${randomUUID()}`
    const ownerToken = await createToken(ownerId)
    const editorToken = await createToken(editorId)
    const workspace = await createWorkspace(ownerToken)
    await createMember(workspace.id, editorId, 'EDITOR')
    let release!: () => void
    let acquired!: () => void
    const acquiredLock = new Promise<void>((resolve) => {
      acquired = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    const holder = prisma.$transaction(async (transaction) => {
      await lockAuthorizedWorkspace(transaction, workspace.id, editorId, 'edit', 'update')
      acquired()
      await gate
      await transaction.workspace.update({
        where: { id: workspace.id },
        data: { name: 'Authorized action committed first' },
      })
    })
    await acquiredLock

    const operationId = randomUUID()
    const operationPromise = submitOperation(editorToken, workspace.id, operationId, 1, [
      { op: 'set', path: '/draft/title', value: 'Before revocation' },
    ])
    operationIds.push(operationId)
    await waitForBlockedWorkspaceLock()
    const revokePromise = request(app)
      .delete(`/v1/workspaces/${workspace.id}/members/${editorId}`)
      .set(auth(ownerToken))
    release()
    await holder
    const [operation, revoked] = await Promise.all([operationPromise, revokePromise])
    expect(operation.status).toBe(200)
    expect(revoked.status).toBe(204)
  })

  test('a revocation commit wins over an operation waiting for the workspace lock', async () => {
    const ownerId = `revoke-first-owner-${randomUUID()}`
    const editorId = `revoke-first-editor-${randomUUID()}`
    const ownerToken = await createToken(ownerId)
    const editorToken = await createToken(editorId)
    const workspace = await createWorkspace(ownerToken)
    await createMember(workspace.id, editorId, 'EDITOR')
    let release!: () => void
    let revokedLock!: () => void
    const acquiredLock = new Promise<void>((resolve) => {
      revokedLock = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    const revocation = prisma.$transaction(async (transaction) => {
      await lockAuthorizedWorkspace(transaction, workspace.id, ownerId, 'manage', 'update')
      await lockMemberForRevocation(transaction, workspace.id, editorId)
      await transaction.workspaceMember.delete({
        where: { workspaceId_userId: { workspaceId: workspace.id, userId: editorId } },
      })
      revokedLock()
      await gate
    })
    await acquiredLock

    const operationId = randomUUID()
    const operationPromise = submitOperation(editorToken, workspace.id, operationId, 1, [
      { op: 'set', path: '/draft/title', value: 'After revocation' },
    ])
    await waitForBlockedWorkspaceLock()
    release()
    await revocation
    const operation = await operationPromise
    expect(operation.status).toBe(404)
    expect(operation.body.code).toBe('WORKSPACE_NOT_FOUND')
    expect(await prisma.workspace.findUniqueOrThrow({ where: { id: workspace.id } })).toMatchObject({
      version: 1n,
      state: { draft: { title: 'Initial' } },
    })
  })

  test('rejects invalid operation shapes before changing PostgreSQL state', async () => {
    const ownerId = `invalid-operation-owner-${randomUUID()}`
    const token = await createToken(ownerId)
    const workspace = await createWorkspace(token)
    const response = await request(app)
      .post(`/v1/workspaces/${workspace.id}/operations`)
      .set(auth(token))
      .send({
        operationId: randomUUID(),
        baseVersion: 1,
        changes: [{ op: 'set', path: '', value: { replacement: true } }],
      })
    expect(response.status).toBe(400)
    expect(response.body.code).toBe('INVALID_OPERATION')

    const nonexistentPath = await submitOperation(token, workspace.id, randomUUID(), 1, [
      { op: 'remove', path: '/draft/missing' },
    ])
    expect(nonexistentPath.status).toBe(400)
    expect(nonexistentPath.body.code).toBe('INVALID_OPERATION')
    expect(await prisma.workspace.findUniqueOrThrow({ where: { id: workspace.id } })).toMatchObject({
      version: 1n,
      state: { draft: { title: 'Initial' } },
    })

    const expiredBase = await submitOperation(token, workspace.id, randomUUID(), 99, [
      { op: 'set', path: '/draft/title', value: 'Unavailable base' },
    ])
    expect(expiredBase.status).toBe(422)
    expect(expiredBase.body.code).toBe('BASE_VERSION_EXPIRED')
  })

  test('maps merged state over the configured size to STATE_TOO_LARGE without mutation', async () => {
    const ownerId = `oversized-result-owner-${randomUUID()}`
    const token = await createToken(ownerId)
    const workspace = await createWorkspace(token, {
      payload: 'x'.repeat(1_048_400),
    })
    const response = await submitOperation(token, workspace.id, randomUUID(), 1, [
      { op: 'set', path: '/extra', value: 'y'.repeat(512) },
    ])

    expect(response.status).toBe(413)
    expect(response.body.code).toBe('STATE_TOO_LARGE')
    const stored = await prisma.workspace.findUniqueOrThrow({ where: { id: workspace.id } })
    expect(stored.version).toBe(1n)
    expect(await prisma.workspaceRevision.count({ where: { workspaceId: workspace.id } })).toBe(1)
  })

  test('offline edits survive reload and reach PostgreSQL in outbox sequence order', async () => {
    const ownerId = `offline-owner-${randomUUID()}`
    const token = createToken(ownerId)
    const workspace = await createWorkspace(token)
    const { database, api } = await createLocalSyncContext(token, workspace)
    await captureWorkspaceEdit(database, workspace.id, [
      { op: 'set', path: '/draft/title', value: 'Offline title' },
    ])
    await captureWorkspaceEdit(database, workspace.id, [
      { op: 'set', path: '/draft/summary', value: 'Offline summary' },
    ])
    const name = database.name
    database.close()
    const reloaded = new ReStateDatabase(name)
    localDatabases.push(reloaded)

    expect(await getCachedWorkspace(reloaded, workspace.id)).toMatchObject({
      state: { draft: { title: 'Offline title', summary: 'Offline summary' } },
      serverVersion: 1,
      nextOperationSequence: 2,
    })
    expect((await listWorkspaceOperations(reloaded, workspace.id)).map((item) => item.sequence)).toEqual([
      1,
      2,
    ])

    const coordinator = new WorkspaceSyncCoordinator(reloaded, api)
    const result = await coordinator.syncWorkspace(workspace.id)
    expect(result).toMatchObject({ status: 'complete', submitted: 2 })
    const receipts = await prisma.operation.findMany({
      where: { workspaceId: workspace.id },
      orderBy: { resultVersion: 'asc' },
    })
    expect(receipts.map((receipt) => Number(receipt.resultVersion))).toEqual([2, 3])
    expect(await prisma.workspace.findUniqueOrThrow({ where: { id: workspace.id } })).toMatchObject({
      version: 3n,
      state: { draft: { title: 'Offline title', summary: 'Offline summary' } },
    })
    expect(
      (await listWorkspaceOperations(reloaded, workspace.id)).map(
        (operation) => operation.deliveryStatus,
      ),
    ).toEqual(['acknowledged', 'acknowledged'])
  })

  test('rebases a disjoint remote edit and pauses on overlap without losing either candidate', async () => {
    const ownerId = `offline-rebase-owner-${randomUUID()}`
    const token = createToken(ownerId)
    const workspace = await createWorkspace(token, {
      draft: { title: 'Initial' },
      tabs: [{ scrollY: 0 }],
    })
    const { database, api } = await createLocalSyncContext(token, workspace)
    await captureWorkspaceEdit(database, workspace.id, [
      { op: 'set', path: '/draft/title', value: 'Local title' },
    ])
    const remoteDisjoint = await submitOperation(token, workspace.id, randomUUID(), 1, [
      { op: 'set', path: '/tabs/0/scrollY', value: 73 },
    ])
    expect(remoteDisjoint.status).toBe(200)
    const coordinator = new WorkspaceSyncCoordinator(database, api)
    const synced = await coordinator.syncWorkspace(workspace.id)
    expect(synced).toMatchObject({ status: 'complete', submitted: 1 })
    expect(await prisma.workspace.findUniqueOrThrow({ where: { id: workspace.id } })).toMatchObject({
      version: 3n,
      state: { draft: { title: 'Local title' }, tabs: [{ scrollY: 73 }] },
    })

    const overlappingWorkspace = await createWorkspace(token, {
      draft: { title: 'Starting title' },
    })
    const overlappingLocal = await createLocalSyncContext(token, overlappingWorkspace)
    await captureWorkspaceEdit(overlappingLocal.database, overlappingWorkspace.id, [
      { op: 'set', path: '/draft/title', value: 'Local candidate' },
    ])
    const remoteOverlap = await submitOperation(token, overlappingWorkspace.id, randomUUID(), 1, [
      { op: 'set', path: '/draft/title', value: 'Server candidate' },
    ])
    expect(remoteOverlap.status).toBe(200)

    const paused = await new WorkspaceSyncCoordinator(
      overlappingLocal.database,
      overlappingLocal.api,
    ).syncWorkspace(overlappingWorkspace.id)
    expect(paused.status).toBe('paused')
    const localState = await getCachedWorkspace(overlappingLocal.database, overlappingWorkspace.id)
    expect(localState?.state).toEqual({ draft: { title: 'Local candidate' } })
    const conflict = await overlappingLocal.database.syncConflicts.get(
      (paused as { operationId: string }).operationId,
    )
    expect(conflict).toMatchObject({
      serverState: { draft: { title: 'Server candidate' } },
      localState: { draft: { title: 'Local candidate' } },
      conflictingPaths: ['/draft/title'],
    })
    expect(
      (await listWorkspaceOperations(overlappingLocal.database, overlappingWorkspace.id)).map(
        (operation) => operation.deliveryStatus,
      ),
    ).toEqual(['conflict'])
  })

  test('resolves an explicit local conflict as a new operation and preserves later queued work', async () => {
    const ownerId = `resolution-owner-${randomUUID()}`
    const token = createToken(ownerId)
    const workspace = await createWorkspace(token, { draft: { title: 'Initial' } })
    const { database, api } = await createLocalSyncContext(token, workspace)
    const conflicted = await captureWorkspaceEdit(database, workspace.id, [
      { op: 'set', path: '/draft/title', value: 'Local title' },
    ])
    await captureWorkspaceEdit(database, workspace.id, [
      { op: 'set', path: '/draft/summary', value: 'Preserved later edit' },
    ])
    await submitOperation(token, workspace.id, randomUUID(), 1, [
      { op: 'set', path: '/draft/title', value: 'Remote title' },
    ])
    const coordinator = new WorkspaceSyncCoordinator(database, api)
    const paused = await coordinator.syncWorkspace(workspace.id)
    expect(paused).toMatchObject({ status: 'paused', operationId: conflicted.operation.operationId })

    const resolutionId = randomUUID()
    const resolved = await coordinator.resolveConflict(
      conflicted.operation.operationId,
      [{ op: 'set', path: '/draft/title', value: 'Chosen resolution' }],
      resolutionId,
    )
    expect(resolved).toMatchObject({ status: 'complete' })
    const finalWorkspace = await prisma.workspace.findUniqueOrThrow({
      where: { id: workspace.id },
    })
    expect(finalWorkspace.state).toEqual({
      draft: { title: 'Chosen resolution', summary: 'Preserved later edit' },
    })
    expect(await prisma.operation.findUnique({ where: { id: resolutionId } })).toMatchObject({
      baseVersion: 2n,
      resultVersion: 3n,
      status: 'ACCEPTED',
    })
    expect(
      await database.syncConflicts.get(conflicted.operation.operationId),
    ).toMatchObject({ resolvedByOperationId: resolutionId, resolvedAt: expect.any(Number) })
  })

  test('retries a lost committed response with the identical body and does not duplicate its effect', async () => {
    const ownerId = `uncertain-owner-${randomUUID()}`
    const token = createToken(ownerId)
    const workspace = await createWorkspace(token)
    const requestBodies: string[] = []
    let loseFirstResponse = true
    const fetchAfterCommit: typeof fetch = async (input, init) => {
      const body = typeof init?.body === 'string' ? init.body : ''
      if (new URL(String(input)).pathname.endsWith('/operations') && body) {
        requestBodies.push(body)
      }
      const response = await globalThis.fetch(input, init)
      if (
        loseFirstResponse &&
        new URL(String(input)).pathname.endsWith('/operations') &&
        body
      ) {
        loseFirstResponse = false
        await response.arrayBuffer()
        throw new Error('simulated lost response after server commit')
      }
      return response
    }
    const { database, api } = await createLocalSyncContext(token, workspace, fetchAfterCommit)
    const local = await captureWorkspaceEdit(database, workspace.id, [
      { op: 'set', path: '/draft/title', value: 'Committed once' },
    ])
    let now = Date.now()
    const coordinator = new WorkspaceSyncCoordinator(database, api, {
      now: () => now,
      random: () => 0,
      retryBaseMs: 1_000,
      ownerId: () => 'lost-response-worker',
    })

    const uncertain = await coordinator.syncWorkspace(workspace.id)
    expect(uncertain).toMatchObject({
      status: 'retry-scheduled',
      operationId: local.operation.operationId,
    })
    expect(
      await database.operationOutbox.get(local.operation.operationId),
    ).toMatchObject({ deliveryStatus: 'uncertain', attemptCount: 1 })
    await expect(
      captureWorkspaceEdit(
        database,
        workspace.id,
        [{ op: 'set', path: '/draft/title', value: 'Mutated uncertain request' }],
        local.operation.operationId,
      ),
    ).rejects.toThrow('already used by a different local intent')

    now += 1_000
    const retried = await coordinator.syncWorkspace(workspace.id)
    expect(retried).toMatchObject({ status: 'complete' })
    expect(requestBodies).toHaveLength(2)
    expect(requestBodies[1]).toBe(requestBodies[0])
    expect(await prisma.operation.count({ where: { id: local.operation.operationId } })).toBe(1)
    expect(await prisma.workspaceRevision.count({ where: { workspaceId: workspace.id } })).toBe(2)
    expect(await database.operationOutbox.get(local.operation.operationId)).toMatchObject({
      deliveryStatus: 'acknowledged',
      attemptCount: 2,
    })
  })

  test('stores accepted outcome before canonical fetch and completes reconciliation without resubmitting', async () => {
    const ownerId = `accepted-fetch-owner-${randomUUID()}`
    const token = createToken(ownerId)
    const workspace = await createWorkspace(token)
    let failCanonicalRead = true
    let operationPosts = 0
    const fetchImplementation: typeof fetch = async (input, init) => {
      const pathname = new URL(String(input)).pathname
      if (pathname.endsWith('/operations') && init?.method === 'POST') {
        operationPosts += 1
      }
      if (failCanonicalRead && operationPosts > 0 && pathname.endsWith('/state')) {
        failCanonicalRead = false
        return new Response(
          JSON.stringify({
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'Temporary read failure',
            requestId: randomUUID(),
          }),
          { status: 503, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return globalThis.fetch(input, init)
    }
    const { database, api } = await createLocalSyncContext(token, workspace, fetchImplementation)
    const local = await captureWorkspaceEdit(database, workspace.id, [
      { op: 'set', path: '/draft/title', value: 'Accepted remotely' },
    ])
    let now = Date.now()
    const coordinator = new WorkspaceSyncCoordinator(database, api, {
      now: () => now,
      random: () => 0,
      retryBaseMs: 1_000,
    })

    const pending = await coordinator.syncWorkspace(workspace.id)
    expect(pending.status).toBe('retry-scheduled')
    expect(await database.operationOutbox.get(local.operation.operationId)).toMatchObject({
      deliveryStatus: 'accepted',
      acceptedResultVersion: 2,
    })
    now += 1_000
    expect(await coordinator.syncWorkspace(workspace.id)).toMatchObject({ status: 'complete' })
    expect(operationPosts).toBe(1)
    expect(await database.operationOutbox.get(local.operation.operationId)).toMatchObject({
      deliveryStatus: 'acknowledged',
    })
  })

  test('multiple sync triggers and coordinator instances share a workspace lease', async () => {
    const ownerId = `single-flight-owner-${randomUUID()}`
    const token = createToken(ownerId)
    const workspace = await createWorkspace(token)
    let releaseResponse!: () => void
    let postStarted!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseResponse = resolve
    })
    const started = new Promise<void>((resolve) => {
      postStarted = resolve
    })
    let activePosts = 0
    let maxActivePosts = 0
    let postCount = 0
    const blockedFetch: typeof fetch = async (input, init) => {
      const response = await globalThis.fetch(input, init)
      if (new URL(String(input)).pathname.endsWith('/operations') && init?.method === 'POST') {
        activePosts += 1
        postCount += 1
        maxActivePosts = Math.max(maxActivePosts, activePosts)
        postStarted()
        await gate
        activePosts -= 1
      }
      return response
    }
    const { database, api } = await createLocalSyncContext(token, workspace, blockedFetch)
    await captureWorkspaceEdit(database, workspace.id, [
      { op: 'set', path: '/draft/title', value: 'One in flight' },
    ])
    const first = new WorkspaceSyncCoordinator(database, api, {
      ownerId: () => 'workspace-worker-one',
    })
    const second = new WorkspaceSyncCoordinator(database, api, {
      ownerId: () => 'workspace-worker-two',
    })
    const firstRun = first.syncWorkspace(workspace.id)
    const duplicateTrigger = first.syncWorkspace(workspace.id)
    expect(duplicateTrigger).toBe(firstRun)
    await started
    const secondRun = await second.syncWorkspace(workspace.id)
    expect(secondRun).toEqual({ status: 'locked', submitted: 0 })
    releaseResponse()
    expect(await Promise.all([firstRun, duplicateTrigger])).toEqual([
      { status: 'complete', submitted: 1 },
      { status: 'complete', submitted: 1 },
    ])
    expect(postCount).toBe(1)
    expect(maxActivePosts).toBe(1)
  })

  test('acknowledged operations are not resubmitted after reloading IndexedDB', async () => {
    const ownerId = `ack-reload-owner-${randomUUID()}`
    const token = createToken(ownerId)
    const workspace = await createWorkspace(token)
    let postCount = 0
    const countedFetch: typeof fetch = async (input, init) => {
      if (new URL(String(input)).pathname.endsWith('/operations') && init?.method === 'POST') {
        postCount += 1
      }
      return globalThis.fetch(input, init)
    }
    const { database, api } = await createLocalSyncContext(token, workspace, countedFetch)
    const local = await captureWorkspaceEdit(database, workspace.id, [
      { op: 'set', path: '/draft/title', value: 'Acknowledged' },
    ])
    const first = new WorkspaceSyncCoordinator(database, api)
    expect(await first.syncWorkspace(workspace.id)).toMatchObject({ status: 'complete' })
    expect(postCount).toBe(1)
    const name = database.name
    database.close()
    const reloaded = new ReStateDatabase(name)
    localDatabases.push(reloaded)
    const second = new WorkspaceSyncCoordinator(reloaded, api)
    expect(await second.syncWorkspace(workspace.id)).toMatchObject({ status: 'complete' })
    expect(postCount).toBe(1)
    expect(await reloaded.operationOutbox.get(local.operation.operationId)).toMatchObject({
      deliveryStatus: 'acknowledged',
    })
  })

  test('permanent operation API errors are retained and not retried automatically', async () => {
    const ownerId = `permanent-error-owner-${randomUUID()}`
    const token = createToken(ownerId)
    const workspace = await createWorkspace(token)
    const { database } = await createLocalSyncContext(token, workspace)
    const local = await captureWorkspaceEdit(database, workspace.id, [
      { op: 'set', path: '/draft/title', value: 'Rejected' },
    ])
    let postAttempts = 0
    const api: WorkspaceSyncApiClient = {
      async getWorkspaceState(workspaceId) {
        return {
          workspaceId,
          version: 1,
          state: workspace.state,
          updatedAt: Date.now(),
        }
      },
      async submitOperation() {
        postAttempts += 1
        throw new WorkspaceApiError(400, 'INVALID_OPERATION', 'Rejected permanently.', false)
      },
    }
    const coordinator = new WorkspaceSyncCoordinator(database, api)
    expect(await coordinator.syncWorkspace(workspace.id)).toMatchObject({
      status: 'failed',
      code: 'INVALID_OPERATION',
    })
    expect(await coordinator.syncWorkspace(workspace.id)).toMatchObject({
      status: 'failed',
      code: 'INVALID_OPERATION',
    })
    expect(postAttempts).toBe(1)
    expect(await database.operationOutbox.get(local.operation.operationId)).toMatchObject({
      deliveryStatus: 'failed',
      lastErrorCode: 'INVALID_OPERATION',
    })
  })
})
