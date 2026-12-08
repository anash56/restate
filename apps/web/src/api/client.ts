import {
  DocumentIdSchema,
  JsonPointerSchema,
  JsonValueSchema,
  OperationIdSchema,
  PositiveVersionSchema,
  WorkspaceCreationSchema,
  WorkspaceIdSchema,
  WorkspaceMetadataSchema,
  WorkspaceMemberSchema,
  WorkspaceRenameSchema,
  WorkspaceStateSchema,
  WorkspaceRevisionPageSchema,
  WorkspaceRevisionSchema,
  YjsDocumentCreationSchema,
  YjsDocumentMetadataSchema,
  YjsStateVectorRequestSchema,
  YjsSyncResponseSchema,
  YjsUpdatePayloadSchema,
  YjsUpdateReceiptSchema,
  type JsonChange,
  type JsonObject,
  type JsonValue,
  type WorkspaceRevision,
  type WorkspaceRevisionPage,
  type YjsDocumentMetadata,
  type YjsSyncResponse,
  type YjsUpdateReceipt,
  UserSubjectSchema,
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

const WorkspaceExportCreatedSchema = z.object({
  exportId: z.string().uuid(),
  revisionVersion: PositiveVersionSchema,
  status: z.literal('pending'),
}).strict()

const WorkspaceExportStatusSchema = z.object({
  exportId: z.string().uuid(),
  status: z.enum(['pending', 'completed', 'failed']),
  revisionVersion: PositiveVersionSchema,
  createdAt: z.string().datetime({ offset: true }),
  completedAt: z.string().datetime({ offset: true }).nullable(),
  expiresAt: z.string().datetime({ offset: true }).nullable(),
  downloadUrl: z.string().nullable(),
  errorCode: z.string().nullable(),
}).strict()

export type WorkspaceExportStatus = z.infer<typeof WorkspaceExportStatusSchema>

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

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return btoa(binary)
}

export interface WorkspaceSyncApiClient {
  getWorkspaceState(workspaceId: string): Promise<CanonicalWorkspace>
  submitOperation(
    workspaceId: string,
    operation: { operationId: string; baseVersion: number; changes: JsonChange[] },
  ): Promise<RemoteOperationOutcome>
}

export interface WorkspaceRevisionPageOptions {
  limit?: number
  beforeVersion?: number
}

export interface WorkspaceApiClient extends WorkspaceSyncApiClient {
  listWorkspaceRevisions?(
    workspaceId: string,
    options?: WorkspaceRevisionPageOptions,
  ): Promise<WorkspaceRevisionPage>
  getWorkspaceRevision?(workspaceId: string, version: number): Promise<WorkspaceRevision>
    createWorkspaceExport(
    workspaceId: string,
    revisionVersion: number,
  ): Promise<{
    exportId: string
    revisionVersion: number
    status: 'pending'
  }>

  getWorkspaceExport(exportId: string): Promise<WorkspaceExportStatus>

  downloadWorkspaceExport(exportId: string): Promise<Blob>
  getIdentity(): Promise<{ userId: string }>
  listWorkspaces(): Promise<z.infer<typeof WorkspaceMetadataSchema>[]>
  renameWorkspace(workspaceId: string, name: string): Promise<{ id: string; name: string }>
  listWorkspaceMembers(workspaceId: string): Promise<z.infer<typeof WorkspaceMemberSchema>[]>
  removeWorkspaceMember(workspaceId: string, userId: string): Promise<void>
  createWorkspace(name: string, initialState?: JsonObject): Promise<{
    id: string
    name: string
    version: number
    state: JsonObject
    updatedAt: number
  }>
  listYjsDocuments(workspaceId: string): Promise<YjsDocumentMetadata[]>
  createYjsDocument(workspaceId: string, name: string): Promise<YjsDocumentMetadata>
  synchronizeYjsDocument(
    workspaceId: string,
    documentId: string,
    stateVector: string,
  ): Promise<YjsSyncResponse>
  submitYjsUpdate(
    workspaceId: string,
    documentId: string,
    clientUpdateId: string,
    update: Uint8Array,
  ): Promise<YjsUpdateReceipt>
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
  const fetchImplementation =
  options.fetchImplementation ?? globalThis.fetch.bind(globalThis)
  const timeoutMs = options.timeoutMs ?? 15_000
  const baseUrl = options.baseUrl.replace(/\/+$/, '')

  async function send(
    path: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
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
    async getIdentity() {
      const response = z.object({ userId: z.string().min(1) }).strict().parse(
        await send('/v1/auth/me', 'GET'),
      )
      return response
    },
    async listWorkspaces() {
      const response = z.object({
        workspaces: z.array(WorkspaceMetadataSchema),
      }).strict().parse(await send('/v1/workspaces', 'GET'))
      return response.workspaces
    },
    async renameWorkspace(workspaceId, name) {
      const id = WorkspaceIdSchema.parse(workspaceId)
      const body = WorkspaceRenameSchema.parse({ name })
      return z.object({ id: WorkspaceIdSchema, name: z.string().min(1) }).strict().parse(
        await send(`/v1/workspaces/${encodeURIComponent(id)}`, 'PATCH', body),
      )
    },
    async listWorkspaceMembers(workspaceId) {
      const id = WorkspaceIdSchema.parse(workspaceId)
      const response = z.object({ members: z.array(WorkspaceMemberSchema) }).strict().parse(
        await send(`/v1/workspaces/${encodeURIComponent(id)}/members`, 'GET'),
      )
      return response.members
    },
    async removeWorkspaceMember(workspaceId, userId) {
      const id = WorkspaceIdSchema.parse(workspaceId)
      const subject = UserSubjectSchema.parse(userId)
      await send(`/v1/workspaces/${encodeURIComponent(id)}/members/${encodeURIComponent(subject)}`, 'DELETE')
    },
    async createWorkspace(name, initialState = {}) {
      const body = WorkspaceCreationSchema.parse({ name, initialState })
      const response = z.object({
        id: WorkspaceIdSchema,
        name: z.string().min(1),
        role: z.literal('owner'),
        version: PositiveVersionSchema,
        updatedAt: z.string().datetime({ offset: true }),
        state: WorkspaceStateSchema,
      }).strict().parse(await send('/v1/workspaces', 'POST', body))
      return {
        id: response.id,
        name: response.name,
        version: response.version,
        state: response.state,
        updatedAt: Date.parse(response.updatedAt),
      }
    },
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
    async listWorkspaceRevisions(workspaceId, pageOptions = {}) {
      const id = WorkspaceIdSchema.parse(workspaceId)
      const limit = pageOptions.limit ?? 25
      const parsedLimit = z.number().int().min(1).max(100).parse(limit)
      const query = new URLSearchParams({ limit: String(parsedLimit) })
      if (pageOptions.beforeVersion !== undefined) {
        query.set('beforeVersion', String(PositiveVersionSchema.parse(pageOptions.beforeVersion)))
      }
      return WorkspaceRevisionPageSchema.parse(
        await send(`/v1/workspaces/${encodeURIComponent(id)}/revisions?${query.toString()}`, 'GET'),
      )
    },
    async getWorkspaceRevision(workspaceId, version) {
      const id = WorkspaceIdSchema.parse(workspaceId)
      const parsedVersion = PositiveVersionSchema.parse(version)
      return WorkspaceRevisionSchema.parse(
        await send(`/v1/workspaces/${encodeURIComponent(id)}/revisions/${parsedVersion}`, 'GET'),
      )
    },

    async createWorkspaceExport(workspaceId, revisionVersion) {
      const id = WorkspaceIdSchema.parse(workspaceId)

      const body = {
        revisionVersion: PositiveVersionSchema.parse(revisionVersion),
        format: 'json' as const,
      }

      return WorkspaceExportCreatedSchema.parse(
        await send(
          `/v1/workspaces/${encodeURIComponent(id)}/exports`,
          'POST',
          body,
        ),
      )
    },

    async getWorkspaceExport(exportId) {
      const id = z.string().uuid().parse(exportId)

      return WorkspaceExportStatusSchema.parse(
        await send(`/v1/exports/${encodeURIComponent(id)}`, 'GET'),
      )
    },

    async downloadWorkspaceExport(exportId) {
      const id = z.string().uuid().parse(exportId)
      const token = await options.getAccessToken()

      if (!token) {
        throw new WorkspaceApiError(
          401,
          'UNAUTHENTICATED',
          'Authentication is required.',
          false,
        )
      }

      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), timeoutMs)

      let response: Response

      try {
        response = await fetchImplementation(
          `${baseUrl}/v1/exports/${encodeURIComponent(id)}/download`,
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${token}`,
            },
            signal: controller.signal,
          },
        )
      } catch (error) {
        throw new WorkspaceApiTransportError(
          'Workspace export download failed before a complete response.',
          { cause: error },
        )
      } finally {
        clearTimeout(timeout)
      }

      if (!response.ok) {
        const data = await response.json().catch(() => undefined)
        const envelope = ApiErrorEnvelopeSchema.safeParse(data)

        throw new WorkspaceApiError(
          response.status,
          envelope.success ? envelope.data.code : 'INVALID_API_RESPONSE',
          envelope.success
            ? envelope.data.message
            : 'Workspace API returned an invalid error.',
          response.status === 408 ||
            response.status === 429 ||
            response.status >= 500,
        )
      }

      return response.blob()
    },

    async listYjsDocuments(workspaceId) {
      const id = WorkspaceIdSchema.parse(workspaceId)
      const response = z.object({
        documents: z.array(YjsDocumentMetadataSchema),
      }).strict().parse(
        await send(`/v1/workspaces/${encodeURIComponent(id)}/documents`, 'GET'),
      )
      return response.documents
    },
    async createYjsDocument(workspaceId, name) {
      const id = WorkspaceIdSchema.parse(workspaceId)
      const body = YjsDocumentCreationSchema.parse({ name })
      return YjsDocumentMetadataSchema.parse(
        await send(`/v1/workspaces/${encodeURIComponent(id)}/documents`, 'POST', body),
      )
    },
    async synchronizeYjsDocument(workspaceId, documentId, stateVector) {
      const id = WorkspaceIdSchema.parse(workspaceId)
      const parsedDocumentId = DocumentIdSchema.parse(documentId)
      const body = YjsStateVectorRequestSchema.parse({
        documentId: parsedDocumentId,
        stateVector,
      })
      return YjsSyncResponseSchema.parse(
        await send(
          `/v1/workspaces/${encodeURIComponent(id)}/documents/${encodeURIComponent(parsedDocumentId)}/sync`,
          'POST',
          body,
        ),
      )
    },
    async submitYjsUpdate(workspaceId, documentId, clientUpdateId, update) {
      const id = WorkspaceIdSchema.parse(workspaceId)
      const body = YjsUpdatePayloadSchema.parse({
        documentId: DocumentIdSchema.parse(documentId),
        clientUpdateId: OperationIdSchema.parse(clientUpdateId),
        update: bytesToBase64(update),
      })
      return YjsUpdateReceiptSchema.parse(
        await send(
          `/v1/workspaces/${encodeURIComponent(id)}/documents/${encodeURIComponent(body.documentId)}/updates`,
          'POST',
          body,
        ),
      )
    },
  }
}
