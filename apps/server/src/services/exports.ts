import { randomUUID } from 'node:crypto'
import type { Readable } from 'node:stream'
import type { PrismaClient } from '@prisma/client'
import { z } from 'zod'
import { ApiError } from '../http/errors.js'
import { lockAuthorizedWorkspace } from './workspace-access.js'
import type { ExportArtifactStore } from './export-storage.js'

const ExportIdSchema = z.string().uuid()
const WorkspaceIdSchema = z.string().uuid()
const ExportRequestSchema = z
  .object({
    revisionVersion: z.number().int().positive().safe().optional(),
    format: z.literal('json').default('json'),
  })
  .strict()

const ExportStatusResponseSchema = z
  .object({
    exportId: ExportIdSchema,
    status: z.enum(['pending', 'completed', 'failed']),
    revisionVersion: z.number().int().positive().safe(),
    createdAt: z.string().datetime({ offset: true }),
    completedAt: z.string().datetime({ offset: true }).nullable(),
    expiresAt: z.string().datetime({ offset: true }).nullable(),
    downloadUrl: z.string().nullable(),
    errorCode: z.string().nullable(),
  })
  .strict()

export type ExportStatusResponse = z.infer<typeof ExportStatusResponseSchema>

export function parseExportRequest(value: unknown): z.infer<typeof ExportRequestSchema> {
  const parsed = ExportRequestSchema.safeParse(value)
  if (!parsed.success) {
    throw new ApiError(400, 'INVALID_OPERATION', 'The export request is invalid.')
  }
  return parsed.data
}

export async function requestWorkspaceExport(
  prisma: PrismaClient,
  input: {
    workspaceId: string
    requestedBy: string
    body: unknown
    maxAttempts?: number
  },
): Promise<{ exportId: string; revisionVersion: number; status: 'pending' }> {
  const workspaceId = WorkspaceIdSchema.parse(input.workspaceId)
  const request = parseExportRequest(input.body)
  const exportId = randomUUID()
  const outboxJobId = randomUUID()
  const maxAttempts = input.maxAttempts ?? configuredOutboxMaxAttempts()

  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100) {
    throw new Error('OUTBOX_MAX_ATTEMPTS must be between 1 and 100')
  }

  return prisma.$transaction(async (transaction) => {
    await lockAuthorizedWorkspace(
      transaction,
      workspaceId,
      input.requestedBy,
      'read',
      'update',
    )
    const workspace = await transaction.workspace.findUnique({
      where: { id: workspaceId },
      select: { version: true },
    })
    if (!workspace) {
      throw new ApiError(404, 'WORKSPACE_NOT_FOUND', 'Workspace was not found.')
    }

    const revisionVersion = request.revisionVersion ?? Number(workspace.version)
    if (!Number.isSafeInteger(revisionVersion) || revisionVersion < 1) {
      throw new ApiError(422, 'BASE_VERSION_EXPIRED', 'The requested revision is unavailable.')
    }
    const revision = await transaction.workspaceRevision.findUnique({
      where: {
        workspaceId_version: { workspaceId, version: BigInt(revisionVersion) },
      },
      select: { version: true },
    })
    if (!revision) {
      throw new ApiError(422, 'BASE_VERSION_EXPIRED', 'The requested revision is unavailable.')
    }

    await transaction.outboxJob.create({
      data: {
        id: outboxJobId,
        jobType: 'workspace_export',
        aggregateType: 'workspace_export',
        aggregateId: exportId,
        payload: {
          exportId,
          workspaceId,
          revisionVersion,
          format: request.format,
        },
        maxAttempts,
      },
    })
    await transaction.workspaceExport.create({
      data: {
        id: exportId,
        workspaceId,
        requestedBy: input.requestedBy,
        revisionVersion: BigInt(revisionVersion),
        format: request.format,
        outboxJobId,
      },
    })
    return { exportId, revisionVersion, status: 'pending' }
  })
}

export async function readWorkspaceExportStatus(
  prisma: PrismaClient,
  input: { exportId: string; requestedBy: string },
): Promise<ExportStatusResponse> {
  const exportId = ExportIdSchema.parse(input.exportId)
  const result = await prisma.$transaction(async (transaction) => {
    const row = await transaction.workspaceExport.findUnique({
      where: { id: exportId },
      select: { workspaceId: true },
    })
    if (!row) {
      throw new ApiError(404, 'EXPORT_NOT_FOUND', 'Export was not found.')
    }
    await lockAuthorizedWorkspace(
      transaction,
      row.workspaceId,
      input.requestedBy,
      'read',
      'share',
    )
    return transaction.workspaceExport.findFirst({
      where: { id: exportId, requestedBy: input.requestedBy },
      select: {
        id: true,
        status: true,
        revisionVersion: true,
        createdAt: true,
        completedAt: true,
        expiresAt: true,
        lastErrorCode: true,
      },
    })
  })
  if (!result) {
    throw new ApiError(404, 'EXPORT_NOT_FOUND', 'Export was not found.')
  }
  return ExportStatusResponseSchema.parse({
    exportId: result.id,
    status: result.status.toLowerCase(),
    revisionVersion: Number(result.revisionVersion),
    createdAt: result.createdAt.toISOString(),
    completedAt: result.completedAt?.toISOString() ?? null,
    expiresAt: result.expiresAt?.toISOString() ?? null,
    downloadUrl:
      result.status === 'COMPLETED' &&
      (!result.expiresAt || result.expiresAt.getTime() > Date.now())
        ? `/v1/exports/${result.id}/download`
        : null,
    errorCode: result.lastErrorCode,
  })
}

export async function getAuthorizedExportArtifact(
  prisma: PrismaClient,
  input: { exportId: string; requestedBy: string },
): Promise<{ artifactKey: string }> {
  const exportId = ExportIdSchema.parse(input.exportId)
  const metadata = await prisma.$transaction(async (transaction) => {
    const row = await transaction.workspaceExport.findUnique({
      where: { id: exportId },
      select: { workspaceId: true },
    })
    if (!row) {
      throw new ApiError(404, 'EXPORT_NOT_FOUND', 'Export was not found.')
    }
    await lockAuthorizedWorkspace(
      transaction,
      row.workspaceId,
      input.requestedBy,
      'read',
      'share',
    )
    return transaction.workspaceExport.findFirst({
      where: {
        id: exportId,
        requestedBy: input.requestedBy,
        status: 'COMPLETED',
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
      select: { artifactKey: true },
    })
  })
  if (!metadata?.artifactKey) {
    throw new ApiError(404, 'EXPORT_NOT_FOUND', 'Export is not available.')
  }
  return { artifactKey: metadata.artifactKey }
}

export async function streamWorkspaceExport(
  prisma: PrismaClient,
  storage: ExportArtifactStore,
  input: {
    exportId: string
    requestedBy: string
  },
): Promise<{ stream: Readable; contentLength: number; fileName: string }> {
  const { artifactKey } = await getAuthorizedExportArtifact(prisma, input)
  const artifact = await storage.open(artifactKey)
  return { ...artifact, fileName: `${input.exportId}.json` }
}

export function parseExportId(value: string): string {
  const parsed = ExportIdSchema.safeParse(value)
  if (!parsed.success) {
    throw new ApiError(400, 'INVALID_OPERATION', 'The export ID is invalid.')
  }
  return parsed.data
}

function configuredOutboxMaxAttempts(): number {
  const value = process.env.OUTBOX_MAX_ATTEMPTS
  if (value === undefined || value === '') {
    return 5
  }
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) {
    throw new Error('OUTBOX_MAX_ATTEMPTS must be between 1 and 100')
  }
  return parsed
}
