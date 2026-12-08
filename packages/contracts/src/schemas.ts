import { z } from 'zod'
import { LIMITS } from './limits.js'
import { JsonPointerError, parseJsonPointer } from './json-pointer.js'

export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue }
export type JsonObject = { [key: string]: JsonValue }

function isJsonValue(value: unknown): value is JsonValue {
  const active = new WeakSet<object>()

  function visit(candidate: unknown, depth: number): boolean {
    if (depth > LIMITS.maxJsonDepth) {
      return false
    }

    if (
      candidate === null ||
      typeof candidate === 'string' ||
      typeof candidate === 'boolean'
    ) {
      return true
    }

    if (typeof candidate === 'number') {
      return Number.isFinite(candidate) && Math.abs(candidate) <= Number.MAX_SAFE_INTEGER
    }

    if (Array.isArray(candidate)) {
      if (active.has(candidate)) {
        return false
      }

      active.add(candidate)
      const valid = candidate.every((item) => visit(item, depth + 1))
      active.delete(candidate)
      return valid
    }

    if (typeof candidate !== 'object') {
      return false
    }

    const prototype = Object.getPrototypeOf(candidate)

    if (prototype !== Object.prototype && prototype !== null) {
      return false
    }

    if (active.has(candidate)) {
      return false
    }

    active.add(candidate)

    const valid = Reflect.ownKeys(candidate).every((key) => {
      if (typeof key !== 'string') {
        return false
      }

      const descriptor = Object.getOwnPropertyDescriptor(candidate, key)
      return (
        descriptor !== undefined &&
        'value' in descriptor &&
        visit(descriptor.value, depth + 1)
      )
    })

    active.delete(candidate)
    return valid
  }

  return visit(value, 0)
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && isJsonValue(value)
}

function jsonByteLength(value: JsonValue): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength
}

export const JsonValueSchema = z.custom<JsonValue>(
  isJsonValue,
  'Value must be finite, bounded JSON data',
)

export const WorkspaceStateSchema = z
  .custom<JsonObject>(isJsonObject, 'Workspace state must be a JSON object containing bounded JSON data')
  .superRefine((value, context) => {
    if (jsonByteLength(value) > LIMITS.workspaceJsonBytes) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Workspace state exceeds the maximum serialized size',
      })
    }
  })

export const WorkspaceIdSchema = z.string().uuid()
export const OperationIdSchema = z.string().uuid()
export const DocumentIdSchema = z.string().uuid()
export const UserSubjectSchema = z.string().min(1).max(LIMITS.oidcSubjectLength)
export const PositiveVersionSchema = z.number().int().safe().positive()
export const TimestampSchema = z.string().datetime({ offset: true })

export const WorkspaceRoleSchema = z.enum(['owner', 'editor', 'viewer'])
export const OperationStatusSchema = z.enum(['accepted', 'conflict'])
export const OperationScopeSchema = z.literal('workspace_json')
export const ConflictResolutionStatusSchema = z.enum(['unresolved', 'resolved'])

export const JsonPointerSchema = z.string().max(LIMITS.maxJsonPointerLength).superRefine(
  (pointer, context) => {
    try {
      parseJsonPointer(pointer)
    } catch (error) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          error instanceof JsonPointerError ? error.message : 'Invalid JSON Pointer',
      })
    }
  },
)

const NonRootJsonPointerSchema = JsonPointerSchema.refine(
  (pointer) => pointer !== '',
  'Root replacement is not supported',
)

export const JsonChangeSchema = z.discriminatedUnion('op', [
  z
    .object({
      op: z.literal('set'),
      path: NonRootJsonPointerSchema,
      value: JsonValueSchema,
    })
    .strict(),
  z
    .object({
      op: z.literal('remove'),
      path: NonRootJsonPointerSchema,
    })
    .strict(),
])

export const WorkspaceCreationSchema = z
  .object({
    name: z.string().trim().min(1).max(LIMITS.workspaceNameLength),
    initialState: WorkspaceStateSchema,
  })
  .strict()

export const WorkspaceRenameSchema = z
  .object({
    name: z.string().trim().min(1).max(LIMITS.workspaceNameLength),
  })
  .strict()

export const WorkspaceMemberSchema = z
  .object({
    userId: UserSubjectSchema,
    role: WorkspaceRoleSchema,
    createdAt: TimestampSchema,
  })
  .strict()

export const WorkspaceMetadataSchema = z
  .object({
    id: WorkspaceIdSchema,
    name: z.string().min(1).max(LIMITS.workspaceNameLength),
    role: WorkspaceRoleSchema,
    version: PositiveVersionSchema,
    updatedAt: TimestampSchema,
  })
  .strict()

export const WorkspaceRevisionSchema = z
  .object({
    id: z.string().uuid(),
    workspaceId: WorkspaceIdSchema,
    version: PositiveVersionSchema,
    actorId: UserSubjectSchema,
    state: WorkspaceStateSchema,
    checksum: z.string().length(LIMITS.hashLength).regex(/^[a-f0-9]+$/),
    createdAt: TimestampSchema,
  })
  .strict()

export const WorkspaceRevisionSummarySchema = WorkspaceRevisionSchema.omit({ state: true }).strict()

export const WorkspaceRevisionPageSchema = z
  .object({
    revisions: z.array(WorkspaceRevisionSummarySchema).max(100),
    nextBeforeVersion: PositiveVersionSchema.nullable(),
  })
  .strict()

export const OperationRequestSchema = z
  .object({
    operationId: OperationIdSchema,
    baseVersion: PositiveVersionSchema,
    changes: z.array(JsonChangeSchema).min(1).max(LIMITS.maxOperationChanges),
  })
  .strict()
  .superRefine((request, context) => {
    if (new TextEncoder().encode(JSON.stringify(request)).byteLength > LIMITS.workspaceJsonBytes) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['changes'],
        message: 'Operation request exceeds the maximum serialized size',
      })
    }
  })

export const LocalOperationIntentSchema = z
  .object({
    operationId: OperationIdSchema,
    workspaceId: WorkspaceIdSchema,
    baseVersion: PositiveVersionSchema,
    baseState: WorkspaceStateSchema,
    changes: z.array(JsonChangeSchema).min(1).max(LIMITS.maxOperationChanges),
    deliveryStatus: z.enum([
      'queued',
      'sending',
      'uncertain',
      'accepted',
      'acknowledged',
      'conflict',
      'failed',
    ]),
    attemptCount: z.number().int().safe().nonnegative(),
    createdAt: z.number().int().safe().nonnegative(),
    nextAttemptAt: z.number().int().safe().nonnegative().nullable(),
  })
  .strict()
  .superRefine((intent, context) => {
    const request = {
      operationId: intent.operationId,
      baseVersion: intent.baseVersion,
      changes: intent.changes,
    }

    if (new TextEncoder().encode(JSON.stringify(request)).byteLength > LIMITS.workspaceJsonBytes) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['changes'],
        message: 'Operation request exceeds the maximum serialized size',
      })
    }
  })

export const OperationReceiptSchema = z
  .object({
    operationId: OperationIdSchema,
    status: OperationStatusSchema,
    resultVersion: PositiveVersionSchema.nullable(),
    responseData: JsonValueSchema,
    replayed: z.boolean(),
  })
  .strict()
  .superRefine((receipt, context) => {
    if (receipt.status === 'accepted' && receipt.resultVersion === null) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['resultVersion'],
        message: 'Accepted receipts require a result version',
      })
    }

    if (receipt.status === 'conflict' && receipt.resultVersion !== null) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['resultVersion'],
        message: 'Conflict receipts cannot have a result version',
      })
    }
  })

const JsonPointerValuesSchema = z.record(z.string(), JsonValueSchema)

export const ConflictRepresentationSchema = z
  .object({
    id: z.string().uuid(),
    operationId: OperationIdSchema,
    baseVersion: PositiveVersionSchema,
    currentVersion: PositiveVersionSchema,
    conflictingPaths: z.array(NonRootJsonPointerSchema).min(1),
    baseValues: JsonPointerValuesSchema,
    currentValues: JsonPointerValuesSchema,
    proposedValues: JsonPointerValuesSchema,
    resolutionStatus: ConflictResolutionStatusSchema,
    createdAt: TimestampSchema,
    resolvedAt: TimestampSchema.nullable(),
  })
  .strict()
  .refine((conflict) => conflict.currentVersion > conflict.baseVersion, {
    path: ['currentVersion'],
    message: 'A stale-state conflict must refer to a newer current version',
  })

export const OidcIdentitySchema = z
  .object({
    subject: UserSubjectSchema,
    issuer: z.string().url(),
    audience: z.union([
      z.string().min(1),
      z.array(z.string().min(1)).min(1),
    ]),
    issuedAt: z.number().int().safe().nonnegative(),
    expiresAt: z.number().int().safe().positive(),
  })
  .strict()
  .refine((identity) => identity.expiresAt > identity.issuedAt, {
    path: ['expiresAt'],
    message: 'Identity expiry must be after its issue time',
  })

export const YjsDocumentMetadataSchema = z
  .object({
    id: DocumentIdSchema,
    workspaceId: WorkspaceIdSchema,
    name: z.string().min(1).max(LIMITS.yjsDocumentNameLength),
    latestSequence: z.number().int().safe().nonnegative(),
    latestSnapshotSequence: z.number().int().safe().nonnegative(),
  })
  .strict()
  .refine((document) => document.latestSnapshotSequence <= document.latestSequence, {
    path: ['latestSnapshotSequence'],
    message: 'Snapshot sequence cannot exceed the latest document sequence',
  })

export const YjsDocumentCreationSchema = z
  .object({
    name: z.string().trim().min(1).max(LIMITS.yjsDocumentNameLength),
  })
  .strict()

function base64ByteSchema(maxBytes: number, label: string, allowEmpty = false) {
  return z.string().superRefine((encoded, context) => {
    const validBase64 =
      /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)

    if ((!allowEmpty && encoded.length === 0) || !validBase64) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${label} must be canonical base64`,
      })
      return
    }

    if (encoded.length > Math.ceil(maxBytes / 3) * 4) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${label} exceeds the maximum size`,
      })
      return
    }

    if (atob(encoded).length > maxBytes) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${label} exceeds the maximum size`,
      })
    }
  })
}

const Base64UpdateSchema = base64ByteSchema(LIMITS.maxYjsUpdateBytes, 'Yjs update')
export const YjsStateVectorSchema = base64ByteSchema(
  LIMITS.maxYjsStateVectorBytes,
  'Yjs state vector',
  true,
)

export const YjsUpdatePayloadSchema = z
  .object({
    documentId: DocumentIdSchema,
    clientUpdateId: z.string().uuid(),
    update: Base64UpdateSchema,
  })
  .strict()

export const YjsStateVectorRequestSchema = z
  .object({
    documentId: DocumentIdSchema,
    stateVector: YjsStateVectorSchema,
  })
  .strict()

export const YjsSyncResponseSchema = z
  .object({
    documentId: DocumentIdSchema,
    sequence: z.number().int().safe().nonnegative(),
    stateVector: YjsStateVectorSchema,
    update: base64ByteSchema(LIMITS.maxYjsSyncResponseBytes, 'Yjs sync update', true),
  })
  .strict()

export const YjsUpdateBytesSchema = z.custom<Uint8Array>(
  (value) => value instanceof Uint8Array && value.byteLength > 0 && value.byteLength <= LIMITS.maxYjsUpdateBytes,
  'Yjs update bytes are empty or exceed the maximum size',
)

export const WorkspaceExportArtifactSchema = z.custom<Uint8Array>(
  (value) => value instanceof Uint8Array && value.byteLength > 0 && value.byteLength <= LIMITS.maxExportBytes,
  'Export artifact bytes are empty or exceed the maximum size',
)

export const OutboxJobErrorSchema = z
  .object({
    code: z.string().min(1).max(64),
    message: z.string().min(1).max(LIMITS.maxOutboxErrorLength),
  })
  .strict()

export const YjsUpdateReceiptSchema = z
  .object({
    documentId: DocumentIdSchema,
    clientUpdateId: z.string().uuid(),
    sequence: PositiveVersionSchema,
    replayed: z.boolean(),
  })
  .strict()

export const ValidationErrorSchema = z
  .object({
    code: z.string().min(1).max(64),
    message: z.string().min(1).max(512),
    path: z.array(z.union([z.string(), z.number().int().nonnegative()])),
  })
  .strict()

export type WorkspaceCreation = z.infer<typeof WorkspaceCreationSchema>
export type WorkspaceMetadata = z.infer<typeof WorkspaceMetadataSchema>
export type WorkspaceRevision = z.infer<typeof WorkspaceRevisionSchema>
export type WorkspaceRevisionSummary = z.infer<typeof WorkspaceRevisionSummarySchema>
export type WorkspaceRevisionPage = z.infer<typeof WorkspaceRevisionPageSchema>
export type JsonChange = z.infer<typeof JsonChangeSchema>
export type OperationRequest = z.infer<typeof OperationRequestSchema>
export type LocalOperationIntent = z.infer<typeof LocalOperationIntentSchema>
export type OperationReceipt = z.infer<typeof OperationReceiptSchema>
export type ConflictRepresentation = z.infer<typeof ConflictRepresentationSchema>
export type OidcIdentity = z.infer<typeof OidcIdentitySchema>
export type YjsDocumentMetadata = z.infer<typeof YjsDocumentMetadataSchema>
export type YjsDocumentCreation = z.infer<typeof YjsDocumentCreationSchema>
export type YjsUpdatePayload = z.infer<typeof YjsUpdatePayloadSchema>
export type YjsStateVectorRequest = z.infer<typeof YjsStateVectorRequestSchema>
export type YjsSyncResponse = z.infer<typeof YjsSyncResponseSchema>
export type YjsUpdateReceipt = z.infer<typeof YjsUpdateReceiptSchema>
export type ValidationError = z.infer<typeof ValidationErrorSchema>
