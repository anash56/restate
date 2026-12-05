import { createHash } from 'node:crypto'
import { Prisma, type PrismaClient } from '@prisma/client'
import {
  JsonPointerSchema,
  JsonValueSchema,
  OperationReceiptSchema,
  WorkspaceStateSchema,
  canonicalJsonStringify,
  hashCanonicalOperationRequest,
  type JsonObject,
  type JsonValue,
  type OperationRequest,
} from '@restate/contracts'
import { z } from 'zod'
import {
  InvalidChangeError,
  InvalidWorkspaceStateError,
  mergeWorkspaceChanges,
} from '../domain/merge.js'
import { ApiError } from '../http/errors.js'
import { lockAuthorizedWorkspace } from './workspace-access.js'
import type { WorkspaceRealtimeService } from '../realtime/workspace-events.js'

const StoredAcceptedDataSchema = z.object({ resultState: WorkspaceStateSchema }).strict()

const StoredConflictDataSchema = z
  .object({
    baseVersion: z.number().int().safe().positive(),
    currentVersion: z.number().int().safe().positive(),
    conflictingPaths: z.array(JsonPointerSchema).min(1),
    baseValues: z.record(z.string(), JsonValueSchema),
    currentValues: z.record(z.string(), JsonValueSchema),
    proposedValues: z.record(z.string(), JsonValueSchema),
  })
  .strict()

export type AcceptedOperationResponse = {
  operationId: string
  status: 'accepted'
  resultVersion: number
  resultState: JsonObject
  replayed: boolean
}

export type ConflictOperationResponse = {
  code: 'STATE_CONFLICT'
  operationId: string
  status: 'conflict'
  baseVersion: number
  currentVersion: number
  conflictingPaths: string[]
  baseValues: Record<string, JsonValue>
  currentValues: Record<string, JsonValue>
  proposedValues: Record<string, JsonValue>
  replayed: boolean
}

export type OperationResponse = AcceptedOperationResponse | ConflictOperationResponse

interface OperationInput {
  workspaceId: string
  actorId: string
  request: OperationRequest
}

function toApiVersion(version: bigint): number {
  const result = Number(version)
  if (!Number.isSafeInteger(result) || result < 1) {
    throw new Error('Stored workspace version is outside the safe integer range')
  }
  return result
}

function checksumState(state: JsonObject): string {
  return createHash('sha256')
    .update(canonicalJsonStringify(state), 'utf8')
    .digest('hex')
}

function readStoredOutcome(
  operation: {
    id: string
    status: 'ACCEPTED' | 'CONFLICT'
    resultVersion: bigint | null
    responseData: Prisma.JsonValue
  },
  replayed: boolean,
): OperationResponse {
  if (operation.status === 'ACCEPTED') {
    if (operation.resultVersion === null) {
      throw new Error('Accepted operation receipt has no result version')
    }

    const data = StoredAcceptedDataSchema.parse(operation.responseData)
    const resultVersion = toApiVersion(operation.resultVersion)
    OperationReceiptSchema.parse({
      operationId: operation.id,
      status: 'accepted',
      resultVersion,
      responseData: operation.responseData,
      replayed,
    })
    return {
      operationId: operation.id,
      status: 'accepted',
      resultVersion,
      resultState: data.resultState,
      replayed,
    }
  }

  if (operation.resultVersion !== null) {
    throw new Error('Conflict operation receipt unexpectedly has a result version')
  }

  const data = StoredConflictDataSchema.parse(operation.responseData)
  OperationReceiptSchema.parse({
    operationId: operation.id,
    status: 'conflict',
    resultVersion: null,
    responseData: operation.responseData,
    replayed,
  })
  return {
    code: 'STATE_CONFLICT',
    operationId: operation.id,
    status: 'conflict',
    ...data,
    replayed,
  }
}

export function replayStoredOperation(operation: {
  id: string
  status: 'ACCEPTED' | 'CONFLICT'
  resultVersion: bigint | null
  responseData: Prisma.JsonValue
}): OperationResponse {
  return readStoredOutcome(operation, true)
}

function ensureSameRequest(
  existing: {
    workspaceId: string
    actorId: string
    scope: string
    requestHash: string
    id: string
    status: 'ACCEPTED' | 'CONFLICT'
    resultVersion: bigint | null
    responseData: Prisma.JsonValue
  },
  input: OperationInput,
  requestHash: string,
): OperationResponse {
  if (
    existing.workspaceId !== input.workspaceId ||
    existing.actorId !== input.actorId ||
    existing.scope !== 'workspace_json' ||
    existing.requestHash !== requestHash
  ) {
    throw new ApiError(
      409,
      'IDEMPOTENCY_KEY_REUSE',
      'The operation ID has already been used for a different request.',
    )
  }

  return readStoredOutcome(existing, true)
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'
}

export async function executeOperation(
  prisma: PrismaClient,
  input: OperationInput,
  realtime?: Pick<WorkspaceRealtimeService, 'publishWorkspaceChanged'>,
): Promise<OperationResponse> {
  const requestHash = await hashCanonicalOperationRequest({
    operationId: input.request.operationId,
    workspaceId: input.workspaceId,
    scope: 'workspace_json',
    actorSubject: input.actorId,
    baseVersion: input.request.baseVersion,
    changes: input.request.changes,
  })

  try {
    const result = await prisma.$transaction(async (transaction) => {
      await lockAuthorizedWorkspace(
        transaction,
        input.workspaceId,
        input.actorId,
        'edit',
        'update',
      )

      const existing = await transaction.operation.findUnique({
        where: { id: input.request.operationId },
      })
      if (existing) {
        return ensureSameRequest(existing, input, requestHash)
      }

      const workspace = await transaction.workspace.findUnique({
        where: { id: input.workspaceId },
        select: { state: true, version: true },
      })
      if (!workspace) {
        throw new ApiError(404, 'WORKSPACE_NOT_FOUND', 'Workspace was not found.')
      }

      const currentVersion = toApiVersion(workspace.version)
      if (input.request.baseVersion > currentVersion) {
        throw new ApiError(
          422,
          'BASE_VERSION_EXPIRED',
          'The operation base revision is unavailable.',
        )
      }

      const baseRevision = await transaction.workspaceRevision.findUnique({
        where: {
          workspaceId_version: {
            workspaceId: input.workspaceId,
            version: BigInt(input.request.baseVersion),
          },
        },
        select: { state: true },
      })
      if (!baseRevision) {
        throw new ApiError(
          422,
          'BASE_VERSION_EXPIRED',
          'The operation base revision is unavailable.',
        )
      }

      const baseState = WorkspaceStateSchema.parse(baseRevision.state)
      const currentState = WorkspaceStateSchema.parse(workspace.state)
      let merge: ReturnType<typeof mergeWorkspaceChanges>
      try {
        merge = mergeWorkspaceChanges(baseState, currentState, input.request.changes)
      } catch (error) {
        if (error instanceof InvalidChangeError) {
          throw new ApiError(400, 'INVALID_OPERATION', 'The operation contains an invalid change.')
        }
        if (error instanceof InvalidWorkspaceStateError) {
          throw new ApiError(
            413,
            'STATE_TOO_LARGE',
            'The resulting workspace state exceeds the allowed limits.',
          )
        }
        throw error
      }

      if (merge.kind === 'conflict') {
        const conflictData = StoredConflictDataSchema.parse({
          baseVersion: input.request.baseVersion,
          currentVersion,
          ...merge.conflict,
        })
        const operation = await transaction.operation.create({
          data: {
            id: input.request.operationId,
            workspaceId: input.workspaceId,
            actorId: input.actorId,
            scope: 'workspace_json',
            baseVersion: BigInt(input.request.baseVersion),
            requestHash,
            status: 'CONFLICT',
            resultVersion: null,
            responseData: conflictData,
          },
        })
        await transaction.conflict.create({
          data: {
            operationId: operation.id,
            baseVersion: BigInt(conflictData.baseVersion),
            currentVersion: BigInt(conflictData.currentVersion),
            conflictingPaths: conflictData.conflictingPaths,
            baseValues: conflictData.baseValues,
            currentValues: conflictData.currentValues,
            proposedValues: conflictData.proposedValues,
          },
        })

        return readStoredOutcome(operation, false)
      }

      const resultVersion = currentVersion + 1
      if (!Number.isSafeInteger(resultVersion)) {
        throw new Error('Workspace version exceeded the safe integer range')
      }

      const responseData: Prisma.InputJsonObject = { resultState: merge.state }
      const checksum = checksumState(merge.state)

      await transaction.workspaceRevision.create({
        data: {
          workspaceId: input.workspaceId,
          version: BigInt(resultVersion),
          actorId: input.actorId,
          state: merge.state,
          checksum,
        },
      })
      await transaction.workspace.update({
        where: { id: input.workspaceId },
        data: { state: merge.state, version: BigInt(resultVersion) },
      })
      const operation = await transaction.operation.create({
        data: {
          id: input.request.operationId,
          workspaceId: input.workspaceId,
          actorId: input.actorId,
          scope: 'workspace_json',
          baseVersion: BigInt(input.request.baseVersion),
          requestHash,
          status: 'ACCEPTED',
          resultVersion: BigInt(resultVersion),
          responseData,
        },
      })

      return readStoredOutcome(operation, false)
    })
    if (result.status === 'accepted' && !result.replayed && realtime) {
      try {
        await realtime.publishWorkspaceChanged({
          eventType: 'workspace:changed',
          workspaceId: input.workspaceId,
          version: result.resultVersion,
          operationId: result.operationId,
        })
      } catch (error) {
        console.error('Could not publish committed workspace change hint', {
          workspaceId: input.workspaceId,
          operationId: result.operationId,
          name: error instanceof Error ? error.name : 'UnknownError',
        })
      }
    }
    return result
  } catch (error) {
    if (!isUniqueConstraintError(error)) {
      throw error
    }

    return prisma.$transaction(async (transaction) => {
      await lockAuthorizedWorkspace(
        transaction,
        input.workspaceId,
        input.actorId,
        'edit',
        'update',
      )
      const winner = await transaction.operation.findUnique({
        where: { id: input.request.operationId },
      })
      if (!winner) {
        throw error
      }
      return ensureSameRequest(winner, input, requestHash)
    })
  }
}
