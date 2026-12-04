import {
  JsonPointerSchema,
  JsonValueSchema,
  OperationIdSchema,
  PositiveVersionSchema,
  WorkspaceIdSchema,
  WorkspaceStateSchema,
  type JsonChange,
  type JsonObject,
  type JsonValue,
} from '@restate/contracts'
import { z } from 'zod'

const CanonicalWorkspaceSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    version: PositiveVersionSchema,
    state: WorkspaceStateSchema,
    updatedAt: z.string().datetime({ offset: true }),
  })
  .strict()

const AcceptedOperationSchema = z
  .object({
    operationId: OperationIdSchema,
    status: z.literal('accepted'),
    resultVersion: PositiveVersionSchema,
    resultState: WorkspaceStateSchema,
    replayed: z.boolean(),
  })
  .strict()

const ConflictOperationSchema = z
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

const ApiErrorEnvelopeSchema = z
  .object({
    code: z.string(),
    message: z.string(),
    requestId: z.string().optional(),
  })
  .passthrough()

export interface CanonicalWorkspace {
  workspaceId: string
  version: number
  state: JsonObject
  updatedAt: number
}

export type RemoteOperationOutcome =
  | {
      status: 'accepted'
      operationId: string
      resultVersion: number
      resultState: JsonObject
      replayed: boolean
    }
  | {
      status: 'conflict'
      operationId: string
      baseVersion: number
      currentVersion: number
      conflictingPaths: string[]
      baseValues: Record<string, JsonValue>
      currentValues: Record<string, JsonValue>
      proposedValues: Record<string, JsonValue>
      replayed: boolean
    }

export class WorkspaceApiError extends Error {
  readonly status: number
  readonly code: string
  readonly retryable: boolean

  constructor(
    status: number,
    code: string,
    message: string,
    retryable: boolean,
  ) {
    super(message)
    this.name = 'WorkspaceApiError'
    this.status = status
    this.code = code
    this.retryable = retryable
  }
}

export class WorkspaceApiTransportError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'WorkspaceApiTransportError'
  }
}

export interface WorkspaceApiClient {
  getWorkspaceState(workspaceId: string): Promise<CanonicalWorkspace>
  submitOperation(
    workspaceId: string,
    operation: { operationId: string; baseVersion: number; changes: JsonChange[] },
  ): Promise<RemoteOperationOutcome>
}

export interface FetchWorkspaceApiOptions {
  baseUrl: string
  getAccessToken: () => Promise<string | null>
  fetchImplementation?: typeof fetch
  timeoutMs?: number
}

export function createWorkspaceApiClient(
  options: FetchWorkspaceApiOptions,
): WorkspaceApiClient {
  const fetchImplementation = options.fetchImplementation ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 15_000
  const baseUrl = options.baseUrl.replace(/\/+$/, '')

  async function send(
    path: string,
    method: 'GET' | 'POST',
    body?: unknown,
    allowConflict = false,
  ): Promise<unknown> {
    const token = await options.getAccessToken()
    if (!token) {
      throw new WorkspaceApiError(401, 'UNAUTHENTICATED', 'Authentication is required.', false)
    }

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), timeoutMs)
    let response: Response
    let data: unknown
    try {
      response = await fetchImplementation(`${baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      })
      data = await response
        .json()
        .then((responseData: unknown) => JSON.parse(JSON.stringify(responseData)) as unknown)
        .catch(() => undefined)
    } catch (error) {
      throw new WorkspaceApiTransportError(
        'Workspace API request failed before a complete response.',
        { cause: error },
      )
    } finally {
      clearTimeout(timeout)
    }

    if (!response.ok) {
      const envelope = ApiErrorEnvelopeSchema.safeParse(data)
      if (
        allowConflict &&
        response.status === 409 &&
        ConflictOperationSchema.safeParse(data).success
      ) {
        return data
      }
      const code = envelope.success ? envelope.data.code : 'INVALID_API_RESPONSE'
      const message = envelope.success ? envelope.data.message : 'Workspace API returned an invalid error.'
      throw new WorkspaceApiError(
        response.status,
        code,
        message,
        response.status === 408 || response.status === 429 || response.status >= 500,
      )
    }
    return data
  }

  return {
    async getWorkspaceState(workspaceId) {
      const id = WorkspaceIdSchema.parse(workspaceId)
      const response = CanonicalWorkspaceSchema.parse(
        await send(`/v1/workspaces/${encodeURIComponent(id)}/state`, 'GET'),
      )
      return {
        workspaceId: response.workspaceId,
        version: response.version,
        state: response.state,
        updatedAt: Date.parse(response.updatedAt),
      }
    },
    async submitOperation(workspaceId, operation) {
      const id = WorkspaceIdSchema.parse(workspaceId)
      const body = {
        operationId: OperationIdSchema.parse(operation.operationId),
        baseVersion: PositiveVersionSchema.parse(operation.baseVersion),
        changes: operation.changes,
      }
      const response = await send(
        `/v1/workspaces/${encodeURIComponent(id)}/operations`,
        'POST',
        body,
        true,
      )
      const accepted = AcceptedOperationSchema.safeParse(response)
      if (accepted.success) {
        return accepted.data
      }
      const conflict = ConflictOperationSchema.safeParse(response)
      if (conflict.success) {
        return conflict.data
      }
      throw new WorkspaceApiError(
        502,
        'INVALID_API_RESPONSE',
        'Workspace API returned an invalid operation outcome.',
        true,
      )
    },
  }
}
