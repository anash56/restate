import {
  ConflictRepresentationSchema,
  JsonPointerSchema,
  LIMITS,
  LocalOperationIntentSchema,
  OperationReceiptSchema,
  OutboxJobErrorSchema,
  OidcIdentitySchema,
  OperationRequestSchema,
  WorkspaceCreationSchema,
  WorkspaceExportArtifactSchema,
  WorkspaceStateSchema,
  YjsStateVectorSchema,
  YjsUpdateBytesSchema,
  YjsUpdatePayloadSchema,
} from './index.js'
import {
  canonicalJsonStringify,
  hashCanonicalOperationRequest,
  type CanonicalOperationEnvelope,
} from './canonical-hash.js'
import {
  formatJsonPointer,
  parseArrayIndex,
  parseJsonPointer,
  validateJsonPointerAgainstValue,
} from './json-pointer.js'

const operationId = 'c0a80123-4567-489a-8abc-0123456789ab'
const workspaceId = 'aa0d2f3e-139e-4e8c-bb43-856e6f38d1f6'

function envelope(
  changes: CanonicalOperationEnvelope['changes'] = [
    { op: 'set', path: '/draft/title', value: 'Plan' },
  ],
): CanonicalOperationEnvelope {
  return {
    operationId,
    workspaceId,
    scope: 'workspace_json',
    actorSubject: 'user-123',
    baseVersion: 12,
    changes,
  }
}

describe('shared Zod contracts', () => {
  test('accepts a valid operation and rejects malformed payloads', () => {
    expect(
      OperationRequestSchema.safeParse({
        operationId,
        baseVersion: 12,
        changes: [{ op: 'set', path: '/draft/title', value: 'Plan' }],
      }).success,
    ).toBe(true)

    expect(
      OperationRequestSchema.safeParse({
        operationId,
        baseVersion: 0,
        changes: [{ op: 'replace', path: '/draft/title', value: 'Plan' }],
      }).success,
    ).toBe(false)
    expect(JsonPointerSchema.safeParse('/bad~2escape').success).toBe(false)
    expect(JsonPointerSchema.safeParse('not-a-pointer').success).toBe(false)
    expect(
      JsonPointerSchema.safeParse(`/${'x'.repeat(LIMITS.maxJsonPointerLength)}`).success,
    ).toBe(false)
    expect(
      OperationRequestSchema.safeParse({
        operationId,
        baseVersion: 1,
        changes: [{ op: 'remove', path: '' }],
      }).success,
    ).toBe(false)
  })

  test('rejects oversized state, excessive nesting, and excess changes', () => {
    expect(
      WorkspaceCreationSchema.safeParse({
        name: 'Large',
        initialState: { text: 'x'.repeat(LIMITS.workspaceJsonBytes) },
      }).success,
    ).toBe(false)

    let nested: unknown = {}
    for (let depth = 0; depth <= LIMITS.maxJsonDepth; depth += 1) {
      nested = { child: nested }
    }
    expect(WorkspaceStateSchema.safeParse(nested).success).toBe(false)

    expect(
      OperationRequestSchema.safeParse({
        operationId,
        baseVersion: 1,
        changes: Array.from({ length: LIMITS.maxOperationChanges + 1 }, (_, index) => ({
          op: 'remove',
          path: `/field-${index}`,
        })),
      }).success,
    ).toBe(false)
  })

  test('rejects local operation intents larger than the request limit', () => {
    expect(
      LocalOperationIntentSchema.safeParse({
        operationId,
        workspaceId,
        baseVersion: 1,
        baseState: { title: 'Plan' },
        changes: [
          { op: 'set', path: '/payload', value: 'x'.repeat(LIMITS.workspaceJsonBytes) },
        ],
        deliveryStatus: 'queued',
        attemptCount: 0,
        createdAt: 0,
        nextAttemptAt: null,
      }).success,
    ).toBe(false)
  })

  test('validates OIDC identity and Yjs update size and shape', () => {
    expect(
      OidcIdentitySchema.safeParse({
        subject: 'verified-subject',
        issuer: 'https://identity.example.test/',
        audience: ['restate-api'],
        issuedAt: 100,
        expiresAt: 200,
      }).success,
    ).toBe(true)
    expect(
      OidcIdentitySchema.safeParse({
        subject: '',
        issuer: 'not-a-url',
        audience: [],
        issuedAt: 200,
        expiresAt: 100,
      }).success,
    ).toBe(false)

    expect(
      YjsUpdatePayloadSchema.safeParse({
        documentId: workspaceId,
        clientUpdateId: operationId,
        update: btoa('update bytes'),
      }).success,
    ).toBe(true)
    expect(
      YjsUpdateBytesSchema.safeParse(new Uint8Array(LIMITS.maxYjsUpdateBytes + 1)).success,
    ).toBe(false)
    expect(
      YjsUpdatePayloadSchema.safeParse({
        documentId: workspaceId,
        clientUpdateId: operationId,
        update: 'not base64',
      }).success,
    ).toBe(false)
    expect(YjsStateVectorSchema.safeParse('').success).toBe(true)
    expect(
      YjsStateVectorSchema.safeParse(
        btoa('x'.repeat(LIMITS.maxYjsStateVectorBytes + 1)),
      ).success,
    ).toBe(false)
    expect(
      WorkspaceExportArtifactSchema.safeParse(new Uint8Array(LIMITS.maxExportBytes + 1))
        .success,
    ).toBe(false)
  })

  test('validates conflict representations', () => {
    expect(
      ConflictRepresentationSchema.safeParse({
        id: operationId,
        operationId,
        baseVersion: 1,
        currentVersion: 2,
        conflictingPaths: ['/draft/title'],
        baseValues: { '/draft/title': 'Plan' },
        currentValues: { '/draft/title': 'Roadmap' },
        proposedValues: { '/draft/title': 'Quarterly plan' },
        resolutionStatus: 'unresolved',
        createdAt: new Date().toISOString(),
        resolvedAt: null,
      }).success,
    ).toBe(true)
  })

  test('keeps receipt outcomes and bounded worker errors consistent', () => {
    expect(
      OperationReceiptSchema.safeParse({
        operationId,
        status: 'accepted',
        resultVersion: 2,
        responseData: { result: true },
        replayed: false,
      }).success,
    ).toBe(true)
    expect(
      OperationReceiptSchema.safeParse({
        operationId,
        status: 'accepted',
        resultVersion: null,
        responseData: { result: true },
        replayed: false,
      }).success,
    ).toBe(false)
    expect(
      OutboxJobErrorSchema.safeParse({
        code: 'EXPORT_FAILED',
        message: 'x'.repeat(LIMITS.maxOutboxErrorLength + 1),
      }).success,
    ).toBe(false)
  })
})

describe('JSON Pointer utilities', () => {
  test('parses root, nested, and escaped pointer segments', () => {
    expect(parseJsonPointer('')).toEqual([])
    expect(parseJsonPointer('/draft/a~1b/~0key')).toEqual(['draft', 'a/b', '~key'])
    expect(formatJsonPointer(['draft', 'a/b', '~key'])).toBe('/draft/a~1b/~0key')
  })

  test('rejects malformed pointers and invalid array indexes', () => {
    expect(() => parseJsonPointer('/bad~2escape')).toThrow()
    expect(() => parseJsonPointer('missing-leading-slash')).toThrow()
    expect(() => parseArrayIndex('01')).toThrow()
    expect(() => parseArrayIndex('-1')).toThrow()
    expect(() => parseArrayIndex('9007199254740992')).toThrow()
    expect(parseArrayIndex('0')).toBe(0)
    expect(parseArrayIndex('12')).toBe(12)
  })

  test('checks indexes against actual arrays without rejecting numeric object keys', () => {
    const value = { items: [{ id: 'a' }, { id: 'b' }], '01': 'object-key' }

    expect(() => validateJsonPointerAgainstValue('/items/1/id', value)).not.toThrow()
    expect(() => validateJsonPointerAgainstValue('/items/2', value)).toThrow()
    expect(() => validateJsonPointerAgainstValue('/items/01', value)).toThrow()
    expect(() => validateJsonPointerAgainstValue('/01', value)).not.toThrow()
    expect(() => validateJsonPointerAgainstValue('/new-field', value, true)).not.toThrow()
  })

  test('does not allow insertion beneath a scalar or null parent', () => {
    expect(() =>
      validateJsonPointerAgainstValue('/title/child', { title: 'Plan' }, true),
    ).toThrow()
    expect(() =>
      validateJsonPointerAgainstValue('/title/child', { title: null }, true),
    ).toThrow()
  })
})

describe('canonical operation request hashing', () => {
  test('sorts nested object keys but preserves array order', async () => {
    const first = envelope([
      { op: 'set', path: '/draft', value: { title: 'Plan', details: { b: 2, a: 1 } } },
      { op: 'remove', path: '/obsolete' },
    ])
    const sameSemantics = envelope([
      { op: 'set', path: '/draft', value: { details: { a: 1, b: 2 }, title: 'Plan' } },
      { op: 'remove', path: '/obsolete' },
    ])
    const reordered = envelope([...first.changes].reverse())

    await expect(hashCanonicalOperationRequest(first)).resolves.toBe(
      await hashCanonicalOperationRequest(sameSemantics),
    )
    await expect(hashCanonicalOperationRequest(first)).resolves.not.toBe(
      await hashCanonicalOperationRequest(reordered),
    )
  })

  test('hashes operation identity and actor and preserves null versus omission', async () => {
    const original = envelope([{ op: 'set', path: '/value', value: null }])
    const otherActor = { ...original, actorSubject: 'another-user' }
    const otherOperation = {
      ...original,
      operationId: '4c4a4b9d-1034-4314-9eed-88670295b81e',
    }

    await expect(hashCanonicalOperationRequest(original)).resolves.not.toBe(
      await hashCanonicalOperationRequest(otherActor),
    )
    await expect(hashCanonicalOperationRequest(original)).resolves.not.toBe(
      await hashCanonicalOperationRequest(otherOperation),
    )
    expect(canonicalJsonStringify({ omitted: undefined })).toBe('{}')
    expect(canonicalJsonStringify({ value: null })).toBe('{"value":null}')
    expect(canonicalJsonStringify(JSON.parse('{"__proto__":{"safe":true}}'))).toBe(
      '{"__proto__":{"safe":true}}',
    )
  })

  test('preserves array ordering inside JSON values', async () => {
    const first = envelope([{ op: 'set', path: '/items', value: [1, 2, 3] }])
    const reordered = envelope([{ op: 'set', path: '/items', value: [3, 2, 1] }])

    await expect(hashCanonicalOperationRequest(first)).resolves.not.toBe(
      await hashCanonicalOperationRequest(reordered),
    )
  })

  test('normalizes negative zero and rejects invalid numeric values', () => {
    expect(canonicalJsonStringify({ value: -0 })).toBe('{"value":0}')
    expect(() => canonicalJsonStringify({ value: Number.NaN })).toThrow()
    expect(() => canonicalJsonStringify({ value: Number.POSITIVE_INFINITY })).toThrow()
    expect(() => canonicalJsonStringify({ value: Number.MAX_SAFE_INTEGER + 1 })).toThrow()
  })
})
