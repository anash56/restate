import { LIMITS } from './limits.js'
import { z } from 'zod'
import {
  JsonValueSchema,
  JsonChangeSchema,
  OperationIdSchema,
  OperationScopeSchema,
  OperationRequestSchema,
  PositiveVersionSchema,
  UserSubjectSchema,
  WorkspaceIdSchema,
  type JsonValue,
} from './schemas.js'

const CanonicalOperationEnvelopeSchema = z
  .object({
    operationId: OperationIdSchema,
    workspaceId: WorkspaceIdSchema,
    scope: OperationScopeSchema,
    actorSubject: UserSubjectSchema,
    baseVersion: PositiveVersionSchema,
    changes: z.array(JsonChangeSchema).min(1).max(LIMITS.maxOperationChanges),
  })
  .strict()
  .superRefine((request, context) => {
    if (new TextEncoder().encode(JSON.stringify(request)).byteLength > LIMITS.workspaceJsonBytes) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['changes'],
        message: 'Canonical operation envelope exceeds the maximum serialized size',
      })
    }
  })

export type CanonicalOperationEnvelope = z.infer<typeof CanonicalOperationEnvelopeSchema>

function canonicalize(value: unknown, active = new WeakSet<object>()): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) {
      throw new TypeError('Canonical JSON numbers must be finite and within the safe range')
    }

    return Object.is(value, -0) ? 0 : value
  }

  if (Array.isArray(value)) {
    if (active.has(value)) {
      throw new TypeError('Canonical JSON cannot contain circular references')
    }

    active.add(value)
    const result = Array.from(value, (item) => canonicalize(item, active))
    active.delete(value)
    return result
  }

  if (typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value)

    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('Canonical JSON must contain only plain objects')
    }

    if (active.has(value)) {
      throw new TypeError('Canonical JSON cannot contain circular references')
    }

    if (Reflect.ownKeys(value).some((key) => typeof key !== 'string')) {
      throw new TypeError('Canonical JSON objects cannot contain symbol keys')
    }

    active.add(value)
    const output: Record<string, JsonValue> = {}

    for (const key of Object.keys(value).sort()) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)

      if (descriptor === undefined || !('value' in descriptor)) {
        throw new TypeError('Canonical JSON objects cannot contain accessors')
      }

      if (descriptor.value === undefined) {
        continue
      }

      Object.defineProperty(output, key, {
        value: canonicalize(descriptor.value, active),
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }

    active.delete(value)
    return output
  }

  throw new TypeError('Value is not representable as canonical JSON')
}

export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalize(value))
}

export async function hashCanonicalOperationRequest(
  envelope: CanonicalOperationEnvelope,
): Promise<string> {
  const normalized = CanonicalOperationEnvelopeSchema.parse(envelope)
  const request = OperationRequestSchema.parse({
    operationId: normalized.operationId,
    baseVersion: normalized.baseVersion,
    changes: normalized.changes,
  })
  const json = canonicalJsonStringify({
    operationId: request.operationId,
    workspaceId: normalized.workspaceId,
    scope: normalized.scope,
    actorSubject: normalized.actorSubject,
    baseVersion: request.baseVersion,
    changes: request.changes,
  })
  const bytes = new TextEncoder().encode(json)
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes)

  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function validateCanonicalJson(value: unknown): JsonValue {
  return JsonValueSchema.parse(value)
}
