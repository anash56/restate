import { createHash } from 'node:crypto'
import { Prisma, type PrismaClient } from '@prisma/client'
import {
  JsonPointerSchema,
  JsonValueSchema,
  OperationIdSchema,
  OperationRequestSchema,
  OperationStatusSchema,
  PositiveVersionSchema,
  UserSubjectSchema,
  WorkspaceCreationSchema,
  WorkspaceIdSchema,
  WorkspaceMetadataSchema,
  WorkspaceRenameSchema,
  WorkspaceStateSchema,
  WorkspaceRevisionPageSchema,
  WorkspaceRevisionSchema,
  canonicalJsonStringify,
} from '@restate/contracts'
import express, { type Router } from 'express'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import { createAuthenticationMiddleware, requireIdentity } from './auth/middleware.js'
import {
  executeOperation,
  replayStoredOperation,
  type OperationResponse,
} from './services/operations.js'
import {
  lockAuthorizedWorkspace,
  lockMemberForRevocation,
} from './services/workspace-access.js'
import type { TokenVerifier } from './auth/oidc.js'
import { ApiError } from './http/errors.js'
import {
  parseExportId,
  readWorkspaceExportStatus,
  requestWorkspaceExport,
  streamWorkspaceExport,
} from './services/exports.js'
import {
  ArtifactNotFoundError,
  createExportArtifactStore,
  type ExportArtifactStore,
} from './services/export-storage.js'
import type { WorkspaceRealtimeService } from './realtime/workspace-events.js'
import {
  createYjsDocument,
  listYjsDocuments,
  submitYjsUpdate,
  synchronizeYjsDocument,
} from './services/yjs-documents.js'

const WorkspaceListResponseSchema = z.object({
  workspaces: z.array(WorkspaceMetadataSchema),
}).strict()

const WorkspaceCreatedResponseSchema = z
  .object({
    id: WorkspaceIdSchema,
    name: z.string().min(1),
    role: z.literal('owner'),
    version: PositiveVersionSchema,
    updatedAt: z.string().datetime({ offset: true }),
    state: WorkspaceStateSchema,
  })
  .strict()

const WorkspaceStateResponseSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    version: PositiveVersionSchema,
    state: WorkspaceStateSchema,
    updatedAt: z.string().datetime({ offset: true }),
  })
  .strict()

const AcceptedOperationResponseSchema = z
  .object({
    operationId: OperationIdSchema,
    status: z.literal('accepted'),
    resultVersion: PositiveVersionSchema,
    resultState: WorkspaceStateSchema,
    replayed: z.boolean(),
  })
  .strict()

const ConflictOperationResponseSchema = z
  .object({
    code: z.literal('STATE_CONFLICT'),
    operationId: OperationIdSchema,
    status: z.literal('conflict'),
    baseVersion: PositiveVersionSchema,
    currentVersion: PositiveVersionSchema,
    conflictingPaths: z.array(JsonPointerSchema).min(1),
    baseValues: z.record(z.string(), JsonValueSchema),
    currentValues: z.record(z.string(), JsonValueSchema),
    proposedValues: z.record(z.string(), JsonValueSchema),
    replayed: z.boolean(),
  })
  .strict()

const OperationSummarySchema = z
  .object({
    operationId: OperationIdSchema,
    actorId: UserSubjectSchema,
    baseVersion: PositiveVersionSchema,
    resultVersion: PositiveVersionSchema.nullable(),
    status: OperationStatusSchema,
    createdAt: z.string().datetime({ offset: true }),
  })
  .strict()

const OperationHistoryResponseSchema = z
  .object({
    operations: z.array(OperationSummarySchema),
    nextCursor: z.string().nullable(),
  })
  .strict()

const OperationCursorSchema = z
  .object({
    id: OperationIdSchema,
    createdAt: z.string().datetime({ offset: true }),
  })
  .strict()

interface RouteDependencies {
  prisma: PrismaClient
  verifier: TokenVerifier
  artifactStore?: ExportArtifactStore
  realtime?: WorkspaceRealtimeService
}

interface WorkspaceListRow {
  id: string
  name: string
  role: 'owner' | 'editor' | 'viewer'
  version: bigint
  updatedAt: Date
}

function validationError(error: z.ZodError): ApiError {
  const tooLarge = error.issues.some((issue) =>
    issue.message.toLowerCase().includes('exceeds the maximum serialized size'),
  )

  return tooLarge
    ? new ApiError(413, 'STATE_TOO_LARGE', 'The state or operation exceeds the allowed size.')
    : new ApiError(400, 'INVALID_OPERATION', 'The request payload is invalid.')
}

function parseWorkspaceId(value: string): string {
  const parsed = WorkspaceIdSchema.safeParse(value)
  if (!parsed.success) {
    throw new ApiError(400, 'INVALID_OPERATION', 'The workspace ID is invalid.')
  }
  return parsed.data
}

function toApiVersion(version: bigint): number {
  const result = Number(version)
  if (!Number.isSafeInteger(result) || result < 1) {
    throw new Error('Stored workspace version is outside the safe integer range')
  }
  return result
}

function workspaceChecksum(state: object): string {
  return createHash('sha256').update(canonicalJsonStringify(state), 'utf8').digest('hex')
}

function encodeCursor(cursor: { id: string; createdAt: Date }): string {
  return Buffer.from(
    JSON.stringify({ id: cursor.id, createdAt: cursor.createdAt.toISOString() }),
    'utf8',
  ).toString('base64url')
}

function parseCursor(value: string | undefined): { id: string; createdAt: Date } | undefined {
  if (value === undefined) {
    return undefined
  }

  try {
    const decoded = Buffer.from(value, 'base64url').toString('utf8')
    if (Buffer.from(decoded, 'utf8').toString('base64url') !== value) {
      throw new Error('Invalid base64url cursor')
    }

    const parsed = OperationCursorSchema.parse(JSON.parse(decoded))
    return { id: parsed.id, createdAt: new Date(parsed.createdAt) }
  } catch {
    throw new ApiError(400, 'INVALID_OPERATION', 'The history cursor is invalid.')
  }
}

function operationResponseSchema(response: OperationResponse): OperationResponse {
  if (response.status === 'accepted') {
    return AcceptedOperationResponseSchema.parse(response)
  }
  return ConflictOperationResponseSchema.parse(response)
}

function parseLimit(value: unknown): number {
  if (value === undefined) {
    return 50
  }
  const parsed = z.coerce.number().int().min(1).max(100).safeParse(value)
  if (!parsed.success) {
    throw new ApiError(400, 'INVALID_OPERATION', 'The history limit is invalid.')
  }
  return parsed.data
}

export function createV1Router(dependencies: RouteDependencies): Router {
  const router = express.Router()
  const { prisma } = dependencies
  const artifactStore = dependencies.artifactStore ?? createExportArtifactStore()
  router.use(createAuthenticationMiddleware(prisma, dependencies.verifier))

  router.get('/auth/me', (request, response) => {
    const identity = requireIdentity(request)
    response.status(200).json({ userId: identity.subject })
  })

  router.post('/workspaces', async (request, response) => {
    const identity = requireIdentity(request)
    const parsed = WorkspaceCreationSchema.safeParse(request.body)
    if (!parsed.success) {
      throw validationError(parsed.error)
    }

    const workspace = await prisma.$transaction((transaction) =>
      transaction.workspace.create({
        data: {
          ownerId: identity.subject,
          name: parsed.data.name,
          state: parsed.data.initialState,
          version: 1n,
          members: {
            create: { userId: identity.subject, role: 'OWNER' },
          },
          revisions: {
            create: {
              version: 1n,
              actorId: identity.subject,
              state: parsed.data.initialState,
              checksum: workspaceChecksum(parsed.data.initialState),
            },
          },
        },
        select: {
          id: true,
          name: true,
          state: true,
          version: true,
          updatedAt: true,
        },
      }),
    )

    response.status(201).json(
      WorkspaceCreatedResponseSchema.parse({
        id: workspace.id,
        name: workspace.name,
        role: 'owner',
        version: toApiVersion(workspace.version),
        updatedAt: workspace.updatedAt.toISOString(),
        state: workspace.state,
      }),
    )
  })

  router.get('/workspaces', async (request, response) => {
    const identity = requireIdentity(request)
    const rows = await prisma.$transaction((transaction) =>
      transaction.$queryRaw<WorkspaceListRow[]>`
        SELECT
          w."id",
          w."name",
          m."role"::text AS "role",
          w."version",
          w."updated_at" AS "updatedAt"
        FROM "workspace_members" AS m
        INNER JOIN "workspaces" AS w ON w."id" = m."workspace_id"
        WHERE m."user_id" = ${identity.subject}
        ORDER BY w."id"
        FOR SHARE OF w, m
      `,
    )

    response.status(200).json(
      WorkspaceListResponseSchema.parse({
        workspaces: rows.map((row) => ({
          id: row.id,
          name: row.name,
          role: row.role,
          version: toApiVersion(row.version),
          updatedAt: row.updatedAt.toISOString(),
        })),
      }),
    )
  })

  router.patch('/workspaces/:workspaceId', async (request, response) => {
    const identity = requireIdentity(request)
    const workspaceId = parseWorkspaceId(request.params.workspaceId)
    const parsed = WorkspaceRenameSchema.safeParse(request.body)
    if (!parsed.success) {
      throw new ApiError(400, 'INVALID_OPERATION', 'The workspace name is invalid.')
    }

    const workspace = await prisma.$transaction(async (transaction) => {
      await lockAuthorizedWorkspace(transaction, workspaceId, identity.subject, 'manage', 'update')
      return transaction.workspace.update({
        where: { id: workspaceId },
        data: { name: parsed.data.name },
        select: { id: true, name: true },
      })
    })

    response.status(200).json(workspace)
  })

  router.get('/workspaces/:workspaceId/members', async (request, response) => {
    const identity = requireIdentity(request)
    const workspaceId = parseWorkspaceId(request.params.workspaceId)
    const members = await prisma.$transaction(async (transaction) => {
      await lockAuthorizedWorkspace(transaction, workspaceId, identity.subject, 'manage', 'share')
      return transaction.workspaceMember.findMany({
        where: { workspaceId },
        orderBy: [{ role: 'asc' }, { createdAt: 'asc' }],
        select: { userId: true, role: true, createdAt: true },
      })
    })

    response.status(200).json({
      members: members.map((member) => ({
        userId: member.userId,
        role: member.role.toLowerCase(),
        createdAt: member.createdAt.toISOString(),
      })),
    })
  })

  router.get('/workspaces/:workspaceId/state', async (request, response) => {
    const identity = requireIdentity(request)
    const workspaceId = parseWorkspaceId(request.params.workspaceId)
    const state = await prisma.$transaction(async (transaction) => {
      await lockAuthorizedWorkspace(transaction, workspaceId, identity.subject, 'read', 'share')
      return transaction.workspace.findUnique({
        where: { id: workspaceId },
        select: { id: true, state: true, version: true, updatedAt: true },
      })
    })

    if (!state) {
      throw new ApiError(404, 'WORKSPACE_NOT_FOUND', 'Workspace was not found.')
    }

    response.status(200).json(
      WorkspaceStateResponseSchema.parse({
        workspaceId: state.id,
        version: toApiVersion(state.version),
        state: state.state,
        updatedAt: state.updatedAt.toISOString(),
      }),
    )
  })

  router.get('/workspaces/:workspaceId/revisions', async (request, response) => {
    const identity = requireIdentity(request)
    const workspaceId = parseWorkspaceId(request.params.workspaceId)
    const limit = parseLimit(request.query.limit)
    if (request.query.beforeVersion !== undefined && typeof request.query.beforeVersion !== 'string') {
      throw new ApiError(400, 'INVALID_OPERATION', 'The revision cursor is invalid.')
    }

    let beforeVersion: number | undefined
    if (typeof request.query.beforeVersion === 'string') {
      const parsedBeforeVersion = PositiveVersionSchema.safeParse(Number(request.query.beforeVersion))
      if (!parsedBeforeVersion.success) {
        throw new ApiError(400, 'INVALID_OPERATION', 'The revision cursor is invalid.')
      }
      beforeVersion = parsedBeforeVersion.data
    }

    const page = await prisma.$transaction(async (transaction) => {
      await lockAuthorizedWorkspace(transaction, workspaceId, identity.subject, 'read', 'share')
      const rows = await transaction.workspaceRevision.findMany({
        where: {
          workspaceId,
          ...(beforeVersion === undefined ? {} : { version: { lt: BigInt(beforeVersion) } }),
        },
        orderBy: { version: 'desc' },
        take: limit + 1,
        select: {
          id: true,
          workspaceId: true,
          version: true,
          actorId: true,
          checksum: true,
          createdAt: true,
        },
      })

      const hasMore = rows.length > limit
      const revisions = rows.slice(0, limit)
      const oldest = revisions[revisions.length - 1]
      return {
        revisions: revisions.map((revision) => ({
          id: revision.id,
          workspaceId: revision.workspaceId,
          version: toApiVersion(revision.version),
          actorId: revision.actorId,
          checksum: revision.checksum,
          createdAt: revision.createdAt.toISOString(),
        })),
        nextBeforeVersion: hasMore && oldest ? toApiVersion(oldest.version) : null,
      }
    })

    response.status(200).json(WorkspaceRevisionPageSchema.parse(page))
  })

  router.get('/workspaces/:workspaceId/revisions/:version', async (request, response) => {
    const identity = requireIdentity(request)
    const workspaceId = parseWorkspaceId(request.params.workspaceId)
    const parsedVersion = PositiveVersionSchema.safeParse(Number(request.params.version))
    if (!parsedVersion.success) {
      throw new ApiError(400, 'INVALID_OPERATION', 'The revision version is invalid.')
    }

    const revision = await prisma.$transaction(async (transaction) => {
      await lockAuthorizedWorkspace(transaction, workspaceId, identity.subject, 'read', 'share')
      return transaction.workspaceRevision.findUnique({
        where: {
          workspaceId_version: {
            workspaceId,
            version: BigInt(parsedVersion.data),
          },
        },
        select: {
          id: true,
          workspaceId: true,
          version: true,
          actorId: true,
          state: true,
          checksum: true,
          createdAt: true,
        },
      })
    })

    if (!revision) {
      throw new ApiError(404, 'REVISION_NOT_FOUND', 'The saved workspace version was not found.')
    }

    response.status(200).json(WorkspaceRevisionSchema.parse({
      ...revision,
      version: toApiVersion(revision.version),
      createdAt: revision.createdAt.toISOString(),
    }))
  })
  router.get('/workspaces/:workspaceId/documents', async (request, response) => {
    const identity = requireIdentity(request)
    const workspaceId = parseWorkspaceId(request.params.workspaceId)
    const documents = await listYjsDocuments(prisma, workspaceId, identity.subject)
    response.status(200).json({ documents })
  })

  router.post('/workspaces/:workspaceId/documents', async (request, response) => {
    const identity = requireIdentity(request)
    const workspaceId = parseWorkspaceId(request.params.workspaceId)
    const document = await createYjsDocument(
      prisma,
      workspaceId,
      identity.subject,
      request.body,
    )
    response.status(201).json(document)
  })

  router.post('/workspaces/:workspaceId/documents/:documentId/sync', async (request, response) => {
    const identity = requireIdentity(request)
    const workspaceId = parseWorkspaceId(request.params.workspaceId)
    const result = await synchronizeYjsDocument(
      prisma,
      workspaceId,
      request.params.documentId,
      identity.subject,
      request.body,
    )
    response.status(200).json(result)
  })

  router.post('/workspaces/:workspaceId/documents/:documentId/updates', async (request, response) => {
    const identity = requireIdentity(request)
    const workspaceId = parseWorkspaceId(request.params.workspaceId)
    const result = await submitYjsUpdate(
      prisma,
      workspaceId,
      request.params.documentId,
      identity.subject,
      request.body,
    )
    if (result.event) {
      await dependencies.realtime?.publishYjsChanged(result.event)
    }
    response.status(200).json(result.receipt)
  })

  router.post('/workspaces/:workspaceId/operations', async (request, response) => {
    const identity = requireIdentity(request)
    const workspaceId = parseWorkspaceId(request.params.workspaceId)
    const parsed = OperationRequestSchema.safeParse(request.body)
    if (!parsed.success) {
      throw validationError(parsed.error)
    }

    const result = operationResponseSchema(
      await executeOperation(prisma, {
        workspaceId,
        actorId: identity.subject,
        request: parsed.data,
      }, dependencies.realtime),
    )
    response.status(result.status === 'conflict' ? 409 : 200).json(result)
  })

  router.get('/workspaces/:workspaceId/operations', async (request, response) => {
    const identity = requireIdentity(request)
    const workspaceId = parseWorkspaceId(request.params.workspaceId)
    const limit = parseLimit(request.query.limit)
    if (request.query.cursor !== undefined && typeof request.query.cursor !== 'string') {
      throw new ApiError(400, 'INVALID_OPERATION', 'The history cursor is invalid.')
    }
    const cursor = parseCursor(request.query.cursor)

    const page = await prisma.$transaction(async (transaction) => {
      await lockAuthorizedWorkspace(transaction, workspaceId, identity.subject, 'read', 'share')
      const cursorClause: Prisma.OperationWhereInput = cursor
        ? {
            OR: [
              { createdAt: { lt: cursor.createdAt } },
              { createdAt: cursor.createdAt, id: { lt: cursor.id } },
            ],
          }
        : {}

      const rows = await transaction.operation.findMany({
        where: { workspaceId, ...cursorClause },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
        select: {
          id: true,
          actorId: true,
          baseVersion: true,
          resultVersion: true,
          status: true,
          createdAt: true,
        },
      })

      const hasMore = rows.length > limit
      const operations = rows.slice(0, limit)
      const last = operations[operations.length - 1]

      return {
        operations: operations.map((operation) => ({
          operationId: operation.id,
          actorId: operation.actorId,
          baseVersion: toApiVersion(operation.baseVersion),
          resultVersion:
            operation.resultVersion === null ? null : toApiVersion(operation.resultVersion),
          status: operation.status === 'ACCEPTED' ? 'accepted' : 'conflict',
          createdAt: operation.createdAt.toISOString(),
        })),
        nextCursor: hasMore && last ? encodeCursor(last) : null,
      }
    })

    response.status(200).json(OperationHistoryResponseSchema.parse(page))
  })

  router.get('/workspaces/:workspaceId/operations/:operationId', async (request, response) => {
    const identity = requireIdentity(request)
    const workspaceId = parseWorkspaceId(request.params.workspaceId)
    const operationIdResult = OperationIdSchema.safeParse(request.params.operationId)
    if (!operationIdResult.success) {
      throw new ApiError(400, 'INVALID_OPERATION', 'The operation ID is invalid.')
    }

    const operation = await prisma.$transaction(async (transaction) => {
      await lockAuthorizedWorkspace(transaction, workspaceId, identity.subject, 'read', 'share')
      return transaction.operation.findFirst({
        where: {
          id: operationIdResult.data,
          workspaceId,
          actorId: identity.subject,
        },
      })
    })

    if (!operation) {
      throw new ApiError(404, 'WORKSPACE_NOT_FOUND', 'Operation receipt was not found.')
    }

    const result = operationResponseSchema(replayStoredOperation(operation))
    response.status(200).json(result)
  })

  router.delete('/workspaces/:workspaceId/members/:userId', async (request, response) => {
    const identity = requireIdentity(request)
    const workspaceId = parseWorkspaceId(request.params.workspaceId)
    const targetResult = UserSubjectSchema.safeParse(request.params.userId)
    if (!targetResult.success) {
      throw new ApiError(400, 'INVALID_OPERATION', 'The member subject is invalid.')
    }
    const targetSubject = targetResult.data

    await prisma.$transaction(async (transaction) => {
      await lockAuthorizedWorkspace(transaction, workspaceId, identity.subject, 'manage', 'update')
      const workspace = await transaction.workspace.findUnique({
        where: { id: workspaceId },
        select: { ownerId: true },
      })
      if (workspace?.ownerId === targetSubject) {
        throw new ApiError(
          409,
          'OWNER_MEMBERSHIP_REQUIRED',
          'The workspace owner membership cannot be revoked.',
        )
      }

      const targetRole = await lockMemberForRevocation(transaction, workspaceId, targetSubject)
      if (!targetRole) {
        throw new ApiError(404, 'WORKSPACE_NOT_FOUND', 'Workspace member was not found.')
      }

      await transaction.workspaceMember.delete({
        where: { workspaceId_userId: { workspaceId, userId: targetSubject } },
      })
    })
    await dependencies.realtime?.revokeWorkspaceMember(workspaceId, targetSubject)

    response.status(204).end()
  })

  router.post('/workspaces/:workspaceId/exports', async (request, response) => {
    const identity = requireIdentity(request)
    const workspaceId = parseWorkspaceId(request.params.workspaceId)
    const result = await requestWorkspaceExport(prisma, {
      workspaceId,
      requestedBy: identity.subject,
      body: request.body,
    })
    response.status(202).json(result)
  })

  router.get('/exports/:exportId', async (request, response) => {
    const identity = requireIdentity(request)
    const result = await readWorkspaceExportStatus(prisma, {
      exportId: parseExportId(request.params.exportId),
      requestedBy: identity.subject,
    })
    response.status(200).json(result)
  })

  router.get('/exports/:exportId/download', async (request, response, next) => {
    const identity = requireIdentity(request)
    const exportId = parseExportId(request.params.exportId)
    try {
      const { stream, contentLength, fileName } = await streamWorkspaceExport(prisma, artifactStore, {
        exportId,
        requestedBy: identity.subject,
      })
      response
        .status(200)
        .setHeader('Cache-Control', 'private, no-store')
        .setHeader('Content-Length', contentLength)
        .attachment(fileName)
        .type('application/json')
      await pipeline(stream, response)
    } catch (error) {
      if (error instanceof ArtifactNotFoundError) {
        next(new ApiError(404, 'EXPORT_NOT_FOUND', 'Export artifact was not found.'))
        return
      }
      next(error)
    }
  })

  return router
}
