import { Prisma, type PrismaClient } from '@prisma/client'
import {
  WorkspaceAccessRevokedEventSchema,
  WorkspaceChangedEventSchema,
  YjsChangedEventSchema,
  type WorkspaceChangedEvent,
  type YjsChangedEvent,
} from '@restate/contracts'
import type { WorkspaceSocketServer } from './workspace-gateway.js'
import {
  authenticatedUserRoom,
  workspaceMemberRoom,
  workspaceRoom,
} from './rooms.js'

function logRealtimeError(message: string, error: unknown, workspaceId: string): void {
  const code =
    error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined
  console.error(message, {
    workspaceId,
    name: error instanceof Error ? error.name : 'UnknownError',
    ...(code ? { code } : {}),
  })
}

export interface WorkspaceRealtimeService {
  publishWorkspaceChanged(event: WorkspaceChangedEvent): Promise<void>
  publishYjsChanged(event: YjsChangedEvent): Promise<void>
  revokeWorkspaceMember(workspaceId: string, subject: string): Promise<void>
}

export async function emitWorkspaceChangedLocally(
  io: WorkspaceSocketServer,
  prisma: PrismaClient,
  event: unknown,
): Promise<void> {
  const parsed = WorkspaceChangedEventSchema.safeParse(event)
  if (!parsed.success) {
    logRealtimeError(
      'Rejected malformed internal workspace change hint',
      parsed.error,
      'unknown',
    )
    return
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await prisma.$transaction(
        async (transaction) => {
          const workspaces = await transaction.$queryRaw<Array<{ id: string }>>`
            SELECT "id" FROM "workspaces"
            WHERE "id" = ${parsed.data.workspaceId}::uuid
            FOR SHARE
          `
          if (workspaces.length === 0) {
            return
          }

          const members = await transaction.$queryRaw<Array<{ userId: string }>>`
            SELECT "user_id" AS "userId"
            FROM "workspace_members"
            WHERE "workspace_id" = ${parsed.data.workspaceId}::uuid
            ORDER BY "user_id"
            FOR SHARE
          `
          if (members.length === 0) {
            return
          }

          const authorizedRooms = members.map(({ userId }) =>
            workspaceMemberRoom(parsed.data.workspaceId, userId),
          )
          io.local.to(authorizedRooms).emit('workspace:changed', parsed.data)
        },
        { maxWait: 5_000, timeout: 5_000 },
      )
      return
    } catch (error) {
      const retryable =
        (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2028') ||
        (error instanceof Prisma.PrismaClientUnknownRequestError &&
          error.message.includes('Unable to start a transaction in the given time'))
      if (attempt === 0 && retryable) {
        continue
      }
      logRealtimeError(
        'Could not deliver workspace change hint locally',
        error,
        parsed.data.workspaceId,
      )
      return
    }
  }
}

export async function emitYjsChangedLocally(
  io: WorkspaceSocketServer,
  prisma: PrismaClient,
  event: unknown,
): Promise<void> {
  const parsed = YjsChangedEventSchema.safeParse(event)
  if (!parsed.success) {
    logRealtimeError('Rejected malformed internal Yjs change hint', parsed.error, 'unknown')
    return
  }

  try {
    await prisma.$transaction(
      async (transaction) => {
        const workspaces = await transaction.$queryRaw<Array<{ id: string }>>`
          SELECT "id" FROM "workspaces"
          WHERE "id" = ${parsed.data.workspaceId}::uuid
          FOR SHARE
        `
        if (workspaces.length === 0) {
          return
        }

        const members = await transaction.$queryRaw<Array<{ userId: string }>>`
          SELECT "user_id" AS "userId"
          FROM "workspace_members"
          WHERE "workspace_id" = ${parsed.data.workspaceId}::uuid
          ORDER BY "user_id"
          FOR SHARE
        `
        if (members.length === 0) {
          return
        }

        const authorizedRooms = members.map(({ userId }) =>
          workspaceMemberRoom(parsed.data.workspaceId, userId),
        )
        io.local.to(authorizedRooms).emit('yjs:changed', parsed.data)
      },
      { maxWait: 5_000, timeout: 5_000 },
    )
  } catch (error) {
    logRealtimeError('Could not deliver Yjs change hint locally', error, parsed.data.workspaceId)
  }
}

export function createWorkspaceRealtimeGateway(
  io: WorkspaceSocketServer,
  prisma: PrismaClient,
): WorkspaceRealtimeService {
  return {
    async publishWorkspaceChanged(event) {
      const parsed = WorkspaceChangedEventSchema.parse(event)
      void emitWorkspaceChangedLocally(io, prisma, parsed)
      io.serverSideEmit('workspace:notify', parsed)
    },

    async publishYjsChanged(event) {
      const parsed = YjsChangedEventSchema.parse(event)
      void emitYjsChangedLocally(io, prisma, parsed)
      try {
        io.serverSideEmit('yjs:notify', parsed)
      } catch (error) {
        logRealtimeError('Could not publish Yjs change hint across instances', error, parsed.workspaceId)
      }
    },

    async revokeWorkspaceMember(workspaceId, subject) {
      const event = WorkspaceAccessRevokedEventSchema.parse({
        eventType: 'workspace:access-revoked',
        workspaceId,
      })
      const targetRoom = authenticatedUserRoom(subject)
      const revokedRooms = [workspaceRoom(workspaceId), workspaceMemberRoom(workspaceId, subject)]

      io.to(targetRoom).emit('workspace:access-revoked', event)
      try {
        await io.local.in(targetRoom).socketsLeave(revokedRooms)
      } catch (error) {
        logRealtimeError('Could not evict local revoked workspace sockets', error, workspaceId)
      }
      try {
        await io.in(targetRoom).socketsLeave(revokedRooms)
      } catch (error) {
        logRealtimeError('Could not evict revoked workspace sockets across instances', error, workspaceId)
      }
    },
  }
}
