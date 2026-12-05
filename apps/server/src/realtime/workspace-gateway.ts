import type { PrismaClient } from '@prisma/client'
import {
  WorkspaceRoomAcknowledgementSchema,
  WorkspaceRoomRequestSchema,
  type WorkspaceClientToServerEvents,
  type WorkspaceServerToClientEvents,
  type WorkspaceRoomAcknowledgement,
  type WorkspaceChangedEvent,
  type YjsChangedEvent,
} from '@restate/contracts'
import type { Server as HttpServer } from 'node:http'
import { Server as SocketIoServer, type Socket } from 'socket.io'
import type { OidcIdentity } from '@restate/contracts'
import type { TokenVerifier } from '../auth/oidc.js'
import { ApiError } from '../http/errors.js'
import { createRedisConnection } from '../queues/redis.js'
import { lockAuthorizedWorkspace } from '../services/workspace-access.js'
import { createAdapter } from '@socket.io/redis-adapter'
import type { WorkspaceRealtimeConfig } from './config.js'
import { isAllowedSocketOrigin } from './config.js'
import {
  authenticatedUserRoom,
  workspaceMemberRoom,
  workspaceRoom,
} from './rooms.js'
import {
  createWorkspaceRealtimeGateway,
  emitWorkspaceChangedLocally,
  emitYjsChangedLocally,
} from './workspace-events.js'
import { z } from 'zod'

interface WorkspaceInterServerEvents {
  'workspace:notify': (event: WorkspaceChangedEvent) => void
  'yjs:notify': (event: YjsChangedEvent) => void
}

interface WorkspaceSocketData {
  subject: string
  identity: OidcIdentity
}

export type WorkspaceSocketServer = SocketIoServer<
  WorkspaceClientToServerEvents,
  WorkspaceServerToClientEvents,
  WorkspaceInterServerEvents,
  WorkspaceSocketData
>

type WorkspaceSocket = Socket<
  WorkspaceClientToServerEvents,
  WorkspaceServerToClientEvents,
  WorkspaceInterServerEvents,
  WorkspaceSocketData
>

const SOCKET_AUTH_SCHEMA = z
  .object({ accessToken: z.string().min(1).max(16_384) })
  .strict()

const MAX_TIMER_MS = 2_147_000_000

function acknowledge(
  callback: ((result: WorkspaceRoomAcknowledgement) => void) | undefined,
  result: WorkspaceRoomAcknowledgement,
): void {
  const parsed = WorkspaceRoomAcknowledgementSchema.parse(result)
  callback?.(parsed)
}

function publicJoinError(error: unknown): WorkspaceRoomAcknowledgement {
  if (
    error instanceof ApiError &&
    (error.statusCode === 403 || error.statusCode === 404)
  ) {
    return { ok: false, code: 'WORKSPACE_NOT_FOUND' }
  }
  return { ok: false, code: 'SERVER_UNAVAILABLE' }
}

function logSocketError(message: string, error: unknown, workspaceId?: string): void {
  console.error(message, {
    ...(workspaceId ? { workspaceId } : {}),
    name: error instanceof Error ? error.name : 'UnknownError',
  })
}

function expireSocketAt(
  socket: WorkspaceSocket,
  identity: OidcIdentity,
): () => void {
  let timer: NodeJS.Timeout | undefined
  const schedule = (): void => {
    const remaining = identity.expiresAt * 1_000 - Date.now()
    if (remaining <= 0) {
      socket.disconnect(true)
      return
    }
    timer = setTimeout(schedule, Math.min(remaining, MAX_TIMER_MS))
    timer.unref()
  }
  schedule()
  return () => {
    if (timer) {
      clearTimeout(timer)
    }
  }
}

async function joinWorkspaceRoom(
  socket: WorkspaceSocket,
  prisma: PrismaClient,
  payload: unknown,
  callback: (result: WorkspaceRoomAcknowledgement) => void,
  userRoomReady: Promise<void>,
): Promise<void> {
  const parsed = WorkspaceRoomRequestSchema.safeParse(payload)
  if (!parsed.success) {
    acknowledge(callback, { ok: false, code: 'INVALID_EVENT_PAYLOAD' })
    return
  }

  const { workspaceId } = parsed.data
  const subject = socket.data.subject
  const rooms = [workspaceRoom(workspaceId), workspaceMemberRoom(workspaceId, subject)]

  try {
    await userRoomReady
    await prisma.$transaction((transaction) =>
      lockAuthorizedWorkspace(transaction, workspaceId, subject, 'read', 'share'),
    )
    if (!socket.connected) {
      return
    }
    await Promise.all(rooms.map((room) => Promise.resolve(socket.join(room))))
    await prisma.$transaction((transaction) =>
      lockAuthorizedWorkspace(transaction, workspaceId, subject, 'read', 'share'),
    )
    acknowledge(callback, { ok: true })
  } catch (error) {
    await Promise.all(
      rooms.map((room) =>
        Promise.resolve(socket.leave(room)).catch((leaveError: unknown) => {
          logSocketError(
            'Could not remove unauthorized workspace socket rooms',
            leaveError,
            workspaceId,
          )
        }),
      ),
    )
    acknowledge(callback, publicJoinError(error))
    if (!(error instanceof ApiError)) {
      logSocketError('Workspace socket room authorization failed', error, workspaceId)
    }
  }
}

function installSocketHandlers(
  io: WorkspaceSocketServer,
  prisma: PrismaClient,
  verifier: TokenVerifier,
): void {
  io.on('workspace:notify', (event) => {
    void emitWorkspaceChangedLocally(io, prisma, event)
  })
  io.on('yjs:notify', (event) => {
    void emitYjsChangedLocally(io, prisma, event)
  })

  io.use(async (socket, next) => {
    const auth = SOCKET_AUTH_SCHEMA.safeParse(socket.handshake.auth)
    if (!auth.success) {
      next(new Error('UNAUTHENTICATED'))
      return
    }

    try {
      const identity = await verifier.verify(auth.data.accessToken)
      if (identity.expiresAt <= Math.floor(Date.now() / 1_000)) {
        next(new Error('UNAUTHENTICATED'))
        return
      }
      socket.data.subject = identity.subject
      socket.data.identity = identity
      next()
    } catch {
      next(new Error('UNAUTHENTICATED'))
    }
  })

  io.on('connection', (socket) => {
    const identity = socket.data.identity
    const clearExpiry = expireSocketAt(socket, identity)
    const userRoomReady = Promise.resolve(socket.join(authenticatedUserRoom(identity.subject))).catch(
      (error: unknown) => {
        logSocketError('Could not initialize authenticated socket room', error)
        socket.disconnect(true)
      },
    )

    socket.on('workspace:join', (payload, callback) => {
      void joinWorkspaceRoom(socket, prisma, payload, callback, userRoomReady)
    })
    socket.on('workspace:leave', (payload, callback) => {
      const parsed = WorkspaceRoomRequestSchema.safeParse(payload)
      if (!parsed.success) {
        acknowledge(callback, { ok: false, code: 'INVALID_EVENT_PAYLOAD' })
        return
      }
      const rooms = [
        workspaceRoom(parsed.data.workspaceId),
        workspaceMemberRoom(parsed.data.workspaceId, identity.subject),
      ]
      void Promise.all(rooms.map((room) => Promise.resolve(socket.leave(room)))).then(
        () => acknowledge(callback, { ok: true }),
        (error: unknown) => {
          logSocketError('Could not leave workspace socket room', error, parsed.data.workspaceId)
          acknowledge(callback, { ok: false, code: 'SERVER_UNAVAILABLE' })
        },
      )
    })
    socket.once('disconnect', clearExpiry)
  })
}

export interface WorkspaceRealtimeServer {
  io: WorkspaceSocketServer
  gateway: ReturnType<typeof createWorkspaceRealtimeGateway>
  redisConnections: readonly [
    ReturnType<typeof createRedisConnection>,
    ReturnType<typeof createRedisConnection>,
  ]
  waitUntilRedisReady(timeoutMs?: number): Promise<void>
  close(): Promise<void>
}

function waitForReady(
  client: ReturnType<typeof createRedisConnection>,
  timeoutMs: number,
): Promise<void> {
  if (client.status === 'ready') {
    return Promise.resolve()
  }
  return new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup()
      reject(new Error('Timed out waiting for Socket.IO Redis adapter connection'))
    }, timeoutMs)
    const onReady = (): void => {
      cleanup()
      resolve()
    }
    const onEnd = (): void => {
      cleanup()
      reject(new Error('Socket.IO Redis adapter connection ended before becoming ready'))
    }
    const cleanup = (): void => {
      clearTimeout(timeout)
      client.off('ready', onReady)
      client.off('end', onEnd)
    }
    client.once('ready', onReady)
    client.once('end', onEnd)
  })
}

async function closeRedisConnection(
  client: ReturnType<typeof createRedisConnection>,
): Promise<void> {
  if (client.status !== 'ready') {
    client.disconnect()
    return
  }
  await client.quit().catch((error: unknown) => {
    logSocketError('Could not gracefully close Socket.IO Redis adapter connection', error)
    client.disconnect()
  })
}

export function createWorkspaceRealtimeServer(
  httpServer: HttpServer,
  prisma: PrismaClient,
  verifier: TokenVerifier,
  config: WorkspaceRealtimeConfig,
): WorkspaceRealtimeServer {
  const io = new SocketIoServer<
    WorkspaceClientToServerEvents,
    WorkspaceServerToClientEvents,
    WorkspaceInterServerEvents,
    WorkspaceSocketData
  >(httpServer, {
    serveClient: false,
    transports: config.transports,
    cors: {
      origin: (origin, callback) => {
        callback(null, origin === undefined || isAllowedSocketOrigin(origin, config.corsOrigins))
      },
      methods: ['GET', 'POST'],
    },
    allowRequest: (request, callback) => {
      const origin = request.headers.origin
      callback(
        null,
        origin === undefined || isAllowedSocketOrigin(origin, config.corsOrigins),
      )
    },
  })
  const publisher = createRedisConnection({ redisUrl: config.redisUrl })
  const subscriber = publisher.duplicate()
  subscriber.on('error', (error: Error) => {
    logSocketError('Socket.IO Redis subscriber error', error)
  })
  io.adapter(createAdapter(publisher, subscriber, { key: `${config.redisPrefix}:socket.io` }))
  installSocketHandlers(io, prisma, verifier)

  return {
    io,
    gateway: createWorkspaceRealtimeGateway(io, prisma),
    redisConnections: [publisher, subscriber],
    async waitUntilRedisReady(timeoutMs = 10_000) {
      await Promise.all([
        waitForReady(publisher, timeoutMs),
        waitForReady(subscriber, timeoutMs),
      ])
    },
    async close() {
      await new Promise<void>((resolve, reject) =>
        io.close((error) => (error ? reject(error) : resolve())),
      )
      await Promise.all([
        closeRedisConnection(publisher),
        closeRedisConnection(subscriber),
      ])
    },
  }
}
