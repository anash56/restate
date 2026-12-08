/**
 * @jest-environment node
 */
import { jest } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createServer, type Server as HttpServer } from 'node:http'
import request from 'supertest'
import {
  type WorkspaceClientToServerEvents,
  type WorkspaceServerToClientEvents,
  type JsonObject,
  type OidcIdentity,
  type WorkspaceChangedEvent,
  type WorkspaceRoomAcknowledgement,
} from '@restate/contracts'
import { io, type Socket } from 'socket.io-client'
import type { Express } from 'express'
import {
  cacheWorkspace,
  getCachedWorkspace,
  ReStateDatabase,
} from '../../web/src/persistence/database.js'
import { createWorkspaceApiClient } from '../../web/src/api/client.js'
import { WorkspaceRealtimeClient } from '../../web/src/sync/realtime.js'
import { WorkspaceSyncCoordinator } from '../../web/src/sync/coordinator.js'
import { createApp } from './app.js'
import type { TokenVerifier } from './auth/oidc.js'
import { prisma } from './db/prisma.js'
import { workspaceRealtimeConfigFromEnvironment } from './realtime/config.js'
import {
  createWorkspaceRealtimeServer,
  type WorkspaceRealtimeServer,
} from './realtime/workspace-gateway.js'
import { workspaceMemberRoom } from './realtime/rooms.js'
import { emitWorkspaceChangedLocally } from './realtime/workspace-events.js'

const issuer = 'https://issuer.example.test/'
const audience = 'restate-socket-test'
const adapterPrefix = `phase5-${randomUUID().replace(/-/g, '')}`
const identities = new Map<string, OidcIdentity>()
const workspaceIds: string[] = []
const userIds = new Set<string>()
const sockets: Array<Socket<WorkspaceServerToClientEvents, WorkspaceClientToServerEvents>> = []
const localDatabases: ReStateDatabase[] = []
const realtimeClients: WorkspaceRealtimeClient[] = []
const redisContainerId = findRunningComposeRedisContainer()
const redisOutageTest = redisContainerId ? test : test.skip
const verifier: TokenVerifier = {
  async verify(token) {
    const identity = identities.get(token)
    if (!identity) {
      throw new Error('Invalid test token')
    }
    return identity
  },
}

interface ApiInstance {
  app: Express
  server: HttpServer
  origin: string
  realtime: WorkspaceRealtimeServer
}

let instanceOne: ApiInstance
let instanceTwo: ApiInstance

function findRunningComposeRedisContainer(): string | undefined {
  try {
    const redisUrl = new URL(process.env.REDIS_URL ?? '')
    const redisPort = redisUrl.port || (redisUrl.protocol === 'rediss:' ? '6380' : '6379')
    const output = execFileSync(
      'docker',
      [
        'ps',
        '--quiet',
        '--filter',
        'label=com.docker.compose.service=redis',
        '--filter',
        `label=com.docker.compose.project.working_dir=${process.cwd()}`,
      ],
      { encoding: 'utf8', stdio: 'pipe', timeout: 5_000 },
    )
    const containers = output.trim().split(/\r?\n/).filter(Boolean)
    if (containers.length !== 1) {
      return undefined
    }

    const portOutput = execFileSync(
      'docker',
      ['inspect', '--format', '{{json .NetworkSettings.Ports}}', containers[0]],
      { encoding: 'utf8', stdio: 'pipe', timeout: 5_000 },
    )
    const portMappings = JSON.parse(portOutput) as Record<
      string,
      Array<{ HostIp?: string; HostPort?: string }> | null
    >
    const hostBindings = portMappings['6379/tcp']
    if (!hostBindings?.some((binding) => binding.HostPort === redisPort)) {
      return undefined
    }
    if (!['localhost', '127.0.0.1', '[::1]'].includes(redisUrl.hostname)) {
      return undefined
    }
    return containers[0]
  } catch {
    return undefined
  }
}

function runDocker(...args: string[]): void {
  execFileSync('docker', args, { stdio: 'pipe', timeout: 30_000 })
}

function createToken(
  subject: string,
  expiresAt = Math.floor(Date.now() / 1_000) + 300,
): string {
  userIds.add(subject)
  const token = `socket-test.${randomUUID()}`
  identities.set(token, {
    subject,
    issuer,
    audience,
    issuedAt: Math.floor(Date.now() / 1_000) - 1,
    expiresAt,
  })
  return token
}

async function createApiInstance(): Promise<ApiInstance> {
  const server = createServer()
  const config = workspaceRealtimeConfigFromEnvironment({
    ...process.env,
    QUEUE_PREFIX: adapterPrefix,
    SOCKET_CORS_ORIGINS: 'http://localhost:5173',
    SOCKET_TRANSPORTS: 'websocket',
  })
  const realtime = createWorkspaceRealtimeServer(server, prisma, verifier, config)
  const app = createApp({ prisma, verifier, realtime: realtime.gateway })
  server.on('request', app)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Phase 5 Socket.IO test server did not bind to a TCP port')
  }
  await realtime.waitUntilRedisReady()
  return { app, server, origin: `http://127.0.0.1:${address.port}`, realtime }
}

async function createWorkspace(
  ownerToken: string,
  app: Express = instanceOne.app,
): Promise<{ id: string; version: number; state: JsonObject }> {
  const response = await request(app)
    .post('/v1/workspaces')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ name: 'Phase 5 workspace', initialState: { draft: { title: 'Initial' } } })
  expect(response.status).toBe(201)
  workspaceIds.push(response.body.id as string)
  return response.body as { id: string; version: number; state: JsonObject }
}

async function addMember(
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

function connectSocket(
  origin: string,
  token: string,
): Promise<Socket<WorkspaceServerToClientEvents, WorkspaceClientToServerEvents>> {
  return new Promise((resolve, reject) => {
    const socket = io(origin, {
      autoConnect: false,
      reconnection: false,
      timeout: 5_000,
      transports: ['websocket'],
      auth: { accessToken: token },
    }) as Socket<WorkspaceServerToClientEvents, WorkspaceClientToServerEvents>
    sockets.push(socket)
    socket.once('connect', () => resolve(socket))
    socket.once('connect_error', reject)
    socket.connect()
  })
}

async function connectionError(origin: string, token: string): Promise<Error> {
  const socket = io(origin, {
    autoConnect: false,
    reconnection: false,
    timeout: 5_000,
    transports: ['websocket'],
    auth: { accessToken: token },
  }) as Socket<WorkspaceServerToClientEvents, WorkspaceClientToServerEvents>
  sockets.push(socket)
  const error = new Promise<Error>((resolve) => {
    socket.once('connect_error', resolve)
  })
  socket.connect()
  return error
}

function joinWorkspace(
  socket: Socket<WorkspaceServerToClientEvents, WorkspaceClientToServerEvents>,
  workspaceId: unknown,
): Promise<WorkspaceRoomAcknowledgement> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Workspace room join timed out')), 5_000)
    socket.emit(
      'workspace:join',
      workspaceId as { workspaceId: string },
      (result) => {
        clearTimeout(timer)
        resolve(result)
      },
    )
  })
}

async function submitOperation(
  app: Express,
  token: string,
  workspaceId: string,
  baseVersion: number,
  path: string,
  value: string,
) {
  return request(app)
    .post(`/v1/workspaces/${workspaceId}/operations`)
    .set('Authorization', `Bearer ${token}`)
    .send({ operationId: randomUUID(), baseVersion, changes: [{ op: 'set', path, value }] })
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  message: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(message)
}

beforeAll(async () => {
  await prisma.$connect()
  instanceOne = await createApiInstance()
  instanceTwo = await createApiInstance()
})

afterEach(async () => {
  for (const socket of sockets.splice(0)) {
    socket.disconnect()
  }
  for (const realtimeClient of realtimeClients.splice(0)) {
    realtimeClient.stop()
  }
  if (workspaceIds.length > 0) {
    await prisma.$transaction(async (transaction) => {
      for (const workspaceId of [...workspaceIds].sort()) {
        await transaction.$queryRaw<Array<{ id: string }>>`
          SELECT "id" FROM "workspaces" WHERE "id" = ${workspaceId}::uuid FOR UPDATE
        `
      }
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
  userIds.clear()
  identities.clear()
  for (const database of localDatabases.splice(0)) {
    database.close()
    await database.delete()
  }
})

afterAll(async () => {
  await Promise.all([instanceOne.realtime.close(), instanceTwo.realtime.close()])
  await prisma.$disconnect()
})

describe('Phase 5 Socket.IO authentication, rooms, and cross-instance hints', () => {
  test('authenticates verified subjects and rejects invalid and expired credentials', async () => {
    const subject = `socket-auth-${randomUUID()}`
    const validSocket = await connectSocket(instanceOne.origin, createToken(subject))
    expect(validSocket.connected).toBe(true)

    const invalid = await connectionError(instanceOne.origin, 'invalid-token')
    expect(invalid.message).toBe('UNAUTHENTICATED')

    const expired = await connectionError(
      instanceOne.origin,
      createToken(`socket-expired-${randomUUID()}`, Math.floor(Date.now() / 1_000) - 1),
    )
    expect(expired.message).toBe('UNAUTHENTICATED')
    const shortLivedSocket = await connectSocket(
      instanceOne.origin,
      createToken(`socket-short-lived-${randomUUID()}`, Math.floor(Date.now() / 1_000) + 2),
    )
    await new Promise<void>((resolve) => shortLivedSocket.once('disconnect', () => resolve()))
    expect(shortLivedSocket.connected).toBe(false)
  }, 10_000)

  test('rejects malformed or inaccessible room joins and cleans up leaves and disconnects', async () => {
    const ownerToken = createToken(`socket-room-owner-${randomUUID()}`)
    const workspace = await createWorkspace(ownerToken)
    const ownerSocket = await connectSocket(instanceOne.origin, ownerToken)
    const malformed = await joinWorkspace(ownerSocket, {
      workspaceId: workspace.id,
      role: 'owner',
    })
    expect(malformed).toEqual({ ok: false, code: 'INVALID_EVENT_PAYLOAD' })
    expect(
      await joinWorkspace(ownerSocket, {
        workspaceId: workspace.id,
        userId: 'another-user',
        role: 'owner',
      }),
    ).toEqual({ ok: false, code: 'INVALID_EVENT_PAYLOAD' })

    const outsiderToken = createToken(`socket-room-outsider-${randomUUID()}`)
    const outsider = await connectSocket(instanceTwo.origin, outsiderToken)
    expect(await joinWorkspace(outsider, { workspaceId: workspace.id })).toEqual({
      ok: false,
      code: 'WORKSPACE_NOT_FOUND',
    })

    const memberSubject = `socket-room-viewer-${randomUUID()}`
    await addMember(workspace.id, memberSubject, 'VIEWER')
    const viewer = await connectSocket(instanceTwo.origin, createToken(memberSubject))
    expect(await joinWorkspace(viewer, { workspaceId: workspace.id })).toEqual({ ok: true })

    const received = jest.fn()
    viewer.on('workspace:changed', received)
    const leaveResult = await new Promise<WorkspaceRoomAcknowledgement>((resolve) => {
      viewer.emit('workspace:leave', { workspaceId: workspace.id }, resolve)
    })
    expect(leaveResult).toEqual({ ok: true })

    const operation = await submitOperation(
      instanceOne.app,
      ownerToken,
      workspace.id,
      1,
      '/draft/title',
      'After leave',
    )
    expect(operation.status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(received).not.toHaveBeenCalled()

    expect(await joinWorkspace(viewer, { workspaceId: workspace.id })).toEqual({ ok: true })
    viewer.disconnect()
    const disconnectedOperation = await submitOperation(
      instanceOne.app,
      ownerToken,
      workspace.id,
      2,
      '/draft/summary',
      'After disconnect',
    )
    expect(disconnectedOperation.status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(received).not.toHaveBeenCalled()

    ownerSocket.disconnect()
    expect(ownerSocket.connected).toBe(false)
  })

  test('fans out committed metadata across instances and evicts a revoked member', async () => {
    const ownerToken = createToken(`socket-fanout-owner-${randomUUID()}`)
    const workspace = await createWorkspace(ownerToken)
    const editorSubject = `socket-fanout-editor-${randomUUID()}`
    const editorToken = createToken(editorSubject)
    await addMember(workspace.id, editorSubject, 'EDITOR')
    const ownerSocket = await connectSocket(instanceOne.origin, ownerToken)
    const editorSocket = await connectSocket(instanceTwo.origin, editorToken)
    expect(await joinWorkspace(ownerSocket, { workspaceId: workspace.id })).toEqual({ ok: true })
    expect(await joinWorkspace(editorSocket, { workspaceId: workspace.id })).toEqual({ ok: true })

    const outsiderSocket = await connectSocket(
      instanceTwo.origin,
      createToken(`socket-fanout-outsider-${randomUUID()}`),
    )
    expect(await joinWorkspace(outsiderSocket, { workspaceId: workspace.id })).toEqual({
      ok: false,
      code: 'WORKSPACE_NOT_FOUND',
    })

    const ownerEvent = new Promise<WorkspaceChangedEvent>((resolve) =>
      ownerSocket.once('workspace:changed', resolve),
    )
    const editorEvent = new Promise<WorkspaceChangedEvent>((resolve) =>
      editorSocket.once('workspace:changed', resolve),
    )
    const outsiderReceive = jest.fn()
    outsiderSocket.on('workspace:changed', outsiderReceive)
    const accepted = await submitOperation(
      instanceOne.app,
      ownerToken,
      workspace.id,
      1,
      '/draft/title',
      'Committed title',
    )
    expect(accepted.status).toBe(200)
    const expected = {
      eventType: 'workspace:changed',
      workspaceId: workspace.id,
      version: 2,
      operationId: accepted.body.operationId as string,
    }
    expect(await ownerEvent).toEqual(expected)
    expect(await editorEvent).toEqual(expected)
    expect(Object.keys(expected).sort()).toEqual([
      'eventType',
      'operationId',
      'version',
      'workspaceId',
    ])
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(outsiderReceive).not.toHaveBeenCalled()

    const revokedNotice = new Promise<void>((resolve) =>
      editorSocket.once('workspace:access-revoked', () => resolve()),
    )
    const revoked = await request(instanceOne.app)
      .delete(`/v1/workspaces/${workspace.id}/members/${editorSubject}`)
      .set('Authorization', `Bearer ${ownerToken}`)
    expect(revoked.status).toBe(204)
    await revokedNotice
    const secondOwnerEvent = new Promise<WorkspaceChangedEvent>((resolve) =>
      ownerSocket.once('workspace:changed', resolve),
    )
    const secondOperation = await submitOperation(
      instanceOne.app,
      ownerToken,
      workspace.id,
      2,
      '/draft/summary',
      'Only current members receive this hint',
    )
    expect(secondOperation.status).toBe(200)
    expect(await secondOwnerEvent).toMatchObject({ version: 3 })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(outsiderReceive).not.toHaveBeenCalled()
    expect(await joinWorkspace(editorSocket, { workspaceId: workspace.id })).toEqual({
      ok: false,
      code: 'WORKSPACE_NOT_FOUND',
    })
  }, 30_000)

  test('recovers missed Redis hints through REST after reconnect and safely coalesces stale hints', async () => {
    const ownerToken = createToken(`socket-reconnect-owner-${randomUUID()}`)
    const workspace = await createWorkspace(ownerToken)
    const viewerSubject = `socket-reconnect-viewer-${randomUUID()}`
    const viewerToken = createToken(viewerSubject)
    await addMember(workspace.id, viewerSubject, 'VIEWER')

    const database = new ReStateDatabase(`phase5-${randomUUID()}`)
    localDatabases.push(database)
    await cacheWorkspace(database, {
      id: workspace.id,
      name: 'Phase 5 workspace',
      state: workspace.state,
      serverVersion: 1,
      updatedAt: Date.now(),
    })
    let canonicalReads = 0
    let blockNextRead = false
    let unblockRead!: () => void
    let readBlocked!: () => void
    const blockedRead = new Promise<void>((resolve) => {
      readBlocked = resolve
    })
    const readGate = new Promise<void>((resolve) => {
      unblockRead = resolve
    })
    const api = createWorkspaceApiClient({
      baseUrl: instanceTwo.origin,
      getAccessToken: async () => viewerToken,
      fetchImplementation: async (input, init) => {
        const url = new URL(String(input))
        const response = await globalThis.fetch(input, init)
        if (url.pathname.endsWith('/state')) {
          canonicalReads += 1
          if (blockNextRead) {
            blockNextRead = false
            readBlocked()
            await readGate
          }
        }
        return response
      },
    })
    const coordinator = new WorkspaceSyncCoordinator(database, api)
    let completedSyncs = 0
    const realtimeClient = new WorkspaceRealtimeClient({
      url: instanceTwo.origin,
      workspaceId: workspace.id,
      getAccessToken: async () => viewerToken,
      synchronize: async () => {
        const result = await coordinator.syncWorkspace(workspace.id)
        completedSyncs += 1
        return result
      },
      transports: ['websocket'],
    })
    realtimeClients.push(realtimeClient)
    realtimeClient.start()
    await waitFor(() => completedSyncs >= 1, 'Initial socket connection did not reconcile REST state')

    blockNextRead = true
    const operation = await submitOperation(
      instanceOne.app,
      ownerToken,
      workspace.id,
      1,
      '/draft/title',
      'Remote canonical title',
    )
    expect(operation.status).toBe(200)
    await blockedRead
    expect(await getCachedWorkspace(database, workspace.id)).toMatchObject({
      serverVersion: 1,
      state: { draft: { title: 'Initial' } },
    })
    unblockRead()
    await waitFor(
      async () =>
        (await getCachedWorkspace(database, workspace.id))?.serverVersion === 2,
      'Socket hint did not trigger canonical REST reconciliation',
    )
    expect(await getCachedWorkspace(database, workspace.id)).toMatchObject({
      serverVersion: 2,
      state: { draft: { title: 'Remote canonical title' } },
    })

    const readsAfterCommit = canonicalReads
    const currentHint: WorkspaceChangedEvent = {
      eventType: 'workspace:changed',
      workspaceId: workspace.id,
      version: 2,
      operationId: operation.body.operationId as string,
    }
    const memberRoom = workspaceMemberRoom(workspace.id, viewerSubject)
    instanceTwo.realtime.io.to(memberRoom).emit('workspace:changed', currentHint)
    instanceTwo.realtime.io.to(memberRoom).emit('workspace:changed', currentHint)
    instanceTwo.realtime.io.to(memberRoom).emit('workspace:changed', {
      ...currentHint,
      version: 1,
    })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(canonicalReads).toBe(readsAfterCommit)

    for (const connection of instanceTwo.realtime.redisConnections) {
      connection.disconnect()
    }
    await waitFor(
      () => instanceTwo.realtime.redisConnections.every((connection) => connection.status === 'end'),
      'Socket.IO adapter Redis connections did not disconnect',
    )
    const missedHintOperation = await submitOperation(
      instanceOne.app,
      ownerToken,
      workspace.id,
      2,
      '/draft/summary',
      'Committed while hints were offline',
    )
    expect(missedHintOperation.status).toBe(200)
    expect(
      (await prisma.workspace.findUniqueOrThrow({ where: { id: workspace.id } })).version,
    ).toBe(3n)
    const canonicalRead = await request(instanceTwo.app)
      .get(`/v1/workspaces/${workspace.id}/state`)
      .set('Authorization', `Bearer ${viewerToken}`)
    expect(canonicalRead.body).toMatchObject({ version: 3 })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(canonicalReads).toBe(readsAfterCommit)

    await Promise.all(
      instanceTwo.realtime.redisConnections.map((connection) => connection.connect()),
    )
    await instanceTwo.realtime.waitUntilRedisReady()
    const priorCompletedSyncs = completedSyncs
    realtimeClient.reconnect()
    await waitFor(
      () => completedSyncs > priorCompletedSyncs,
      'Socket reconnect did not trigger REST reconciliation',
    )
    await waitFor(
      async () =>
        (await getCachedWorkspace(database, workspace.id))?.serverVersion === 3,
      'REST reconciliation after reconnect did not recover the missed update',
    )
    const nextOperation = await submitOperation(
      instanceOne.app,
      ownerToken,
      workspace.id,
      3,
      '/draft/title',
      'Room was rejoined',
    )
    expect(nextOperation.status).toBe(200)
    await waitFor(
      async () =>
        (await getCachedWorkspace(database, workspace.id))?.serverVersion === 4,
      'Rejoined socket room did not deliver the subsequent change hint',
    )
    realtimeClient.stop()
  }, 30_000)

  redisOutageTest(
    'revalidates cross-instance membership after Redis outage and recovers canonical state',
    async () => {
      if (!redisContainerId) {
        throw new Error('The repository Compose Redis container is unavailable')
      }

      const ownerToken = createToken(`socket-outage-owner-${randomUUID()}`)
      const workspace = await createWorkspace(ownerToken)
      const revokedSubject = `socket-outage-revoked-${randomUUID()}`
      const revokedToken = createToken(revokedSubject)
      await addMember(workspace.id, revokedSubject, 'EDITOR')
      const viewerSubject = `socket-outage-viewer-${randomUUID()}`
      const viewerToken = createToken(viewerSubject)
      await addMember(workspace.id, viewerSubject, 'VIEWER')

      const ownerSocket = await connectSocket(instanceOne.origin, ownerToken)
      expect(await joinWorkspace(ownerSocket, { workspaceId: workspace.id })).toEqual({ ok: true })
      const revokedSocket = await connectSocket(instanceTwo.origin, revokedToken)
      expect(await joinWorkspace(revokedSocket, { workspaceId: workspace.id })).toEqual({
        ok: true,
      })
      const revokedHints: WorkspaceChangedEvent[] = []
      const revokedNotices: unknown[] = []
      revokedSocket.on('workspace:changed', (event) => revokedHints.push(event))
      revokedSocket.on('workspace:access-revoked', (event) => revokedNotices.push(event))

      const database = new ReStateDatabase(`phase5-outage-${randomUUID()}`)
      localDatabases.push(database)
      await cacheWorkspace(database, {
        id: workspace.id,
        name: 'Phase 5 workspace',
        state: workspace.state,
        serverVersion: 1,
        updatedAt: Date.now(),
      })
      const api = createWorkspaceApiClient({
        baseUrl: instanceTwo.origin,
        getAccessToken: async () => viewerToken,
      })
      const coordinator = new WorkspaceSyncCoordinator(database, api)
      let completedSyncs = 0
      let realtimeClient = new WorkspaceRealtimeClient({
        url: instanceTwo.origin,
        workspaceId: workspace.id,
        getAccessToken: async () => viewerToken,
        synchronize: async () => {
          const result = await coordinator.syncWorkspace(workspace.id)
          completedSyncs += 1
          return result
        },
        transports: ['websocket'],
      })
      realtimeClients.push(realtimeClient)
      realtimeClient.start()
      await waitFor(() => completedSyncs >= 1, 'Initial outage-test reconciliation did not run')

      let redisStopped = false
      let acceptedOperationId: string | undefined
      try {
        runDocker('stop', '--time', '2', redisContainerId)
        redisStopped = true
        await waitFor(
          () =>
            [...instanceOne.realtime.redisConnections, ...instanceTwo.realtime.redisConnections]
              .every((connection) => connection.status !== 'ready'),
          'Socket.IO Redis connections remained ready after Redis stopped',
          15_000,
        )

        const disconnectedClientSyncs = completedSyncs
        realtimeClient.stop()
        const accepted = await submitOperation(
          instanceOne.app,
          ownerToken,
          workspace.id,
          1,
          '/draft/title',
          'Committed while Redis was stopped',
        )
        expect(accepted.status).toBe(200)
        expect(accepted.body.resultVersion).toBe(2)
        acceptedOperationId = accepted.body.operationId as string
        expect(revokedHints).toHaveLength(0)
        expect(
          (await prisma.workspace.findUniqueOrThrow({ where: { id: workspace.id } })).version,
        ).toBe(2n)
        expect(revokedHints).toHaveLength(0)
        expect(await getCachedWorkspace(database, workspace.id)).toMatchObject({
          serverVersion: 1,
          state: { draft: { title: 'Initial' } },
        })
        expect(completedSyncs).toBe(disconnectedClientSyncs)

        const revoked = await request(instanceOne.app)
          .delete(`/v1/workspaces/${workspace.id}/members/${revokedSubject}`)
          .set('Authorization', `Bearer ${ownerToken}`)
        expect(revoked.status).toBe(204)
        expect(
          await prisma.workspaceMember.findUnique({
            where: { workspaceId_userId: { workspaceId: workspace.id, userId: revokedSubject } },
          }),
        ).toBeNull()
        await new Promise((resolve) => setTimeout(resolve, 100))
        expect(revokedNotices).toHaveLength(0)
        expect(revokedSocket.connected).toBe(true)
      } finally {
        if (redisStopped) {
          runDocker('start', redisContainerId)
        }
      }

      await Promise.all([
        instanceOne.realtime.waitUntilRedisReady(30_000),
        instanceTwo.realtime.waitUntilRedisReady(30_000),
      ])
      if (!acceptedOperationId) {
        throw new Error('The Redis-outage operation did not return an operation ID')
      }
      await emitWorkspaceChangedLocally(instanceTwo.realtime.io, prisma, {
        eventType: 'workspace:changed',
        workspaceId: workspace.id,
        version: 2,
        operationId: acceptedOperationId,
      })
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(revokedHints).toHaveLength(0)

      const priorSyncs = completedSyncs
      realtimeClient = new WorkspaceRealtimeClient({
        url: instanceTwo.origin,
        workspaceId: workspace.id,
        getAccessToken: async () => viewerToken,
        synchronize: async () => {
          const result = await coordinator.syncWorkspace(workspace.id)
          completedSyncs += 1
          return result
        },
        transports: ['websocket'],
      })
      realtimeClients.push(realtimeClient)
      realtimeClient.start()
      await waitFor(() => completedSyncs > priorSyncs, 'Reconnect did not reconcile via REST')
      await waitFor(
        async () =>
          (await getCachedWorkspace(database, workspace.id))?.serverVersion === 2,
        'Canonical REST reconciliation did not recover the committed state',
      )
      expect(await getCachedWorkspace(database, workspace.id)).toMatchObject({
        serverVersion: 2,
        state: { draft: { title: 'Committed while Redis was stopped' } },
      })

      const nextOwnerEvent = new Promise<WorkspaceChangedEvent>((resolve) =>
        ownerSocket.once('workspace:changed', resolve),
      )
      const nextOperation = await submitOperation(
        instanceOne.app,
        ownerToken,
        workspace.id,
        2,
        '/draft/summary',
        'Committed after Redis recovered',
      )
      expect(nextOperation.status).toBe(200)
      await nextOwnerEvent
      await waitFor(
        async () =>
          (await getCachedWorkspace(database, workspace.id))?.serverVersion === 3,
        'Post-recovery cross-instance hint did not reconcile canonical state',
      )
      expect(revokedSocket.connected).toBe(true)
      expect(revokedHints).toHaveLength(0)

      const reconnectedRevokedSocket = await connectSocket(instanceTwo.origin, revokedToken)
      expect(
        await joinWorkspace(reconnectedRevokedSocket, { workspaceId: workspace.id }),
      ).toEqual({ ok: false, code: 'WORKSPACE_NOT_FOUND' })
    },
    60_000,
  )
})
