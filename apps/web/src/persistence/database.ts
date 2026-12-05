import Dexie, { type Table } from 'dexie'
import {
  DocumentIdSchema,
  LIMITS,
  JsonChangeSchema,
  LocalOperationIntentSchema,
  OperationIdSchema,
  WorkspaceCreationSchema,
  WorkspaceIdSchema,
  WorkspaceStateSchema,
  YjsDocumentMetadataSchema,
  YjsUpdateBytesSchema,
  parseJsonPointer,
  validateJsonPointerAgainstValue,
  canonicalJsonStringify,
  type JsonChange,
  type JsonObject,
  type JsonValue,
  type YjsDocumentMetadata,
} from '@restate/contracts'

export interface WorkspaceCacheRecord {
  id: string
  name: string
  state: JsonObject
  serverVersion: number
  updatedAt: number
  nextOperationSequence: number
}

export interface OperationOutboxRecord {
  operationId: string
  workspaceId: string
  sequence: number
  baseVersion: number
  baseState: JsonObject
  changes: JsonChange[]
  deliveryStatus:
    | 'queued'
    | 'sending'
    | 'uncertain'
    | 'accepted'
    | 'acknowledged'
    | 'conflict'
    | 'failed'
  attemptCount: number
  createdAt: number
  nextAttemptAt: number | null
  lastErrorCode?: string | null
  resolvesConflictOperationId?: string | null
  acceptedResultVersion?: number | null
  acceptedResultState?: JsonObject | null
}

export interface SyncConflictRecord {
  operationId: string
  workspaceId: string
  baseVersion: number
  baseState: JsonObject
  serverVersion: number
  serverState: JsonObject | null
  localState: JsonObject
  conflictingPaths: string[]
  baseValues: Record<string, JsonValue>
  currentValues: Record<string, JsonValue>
  proposedValues: Record<string, JsonValue>
  createdAt: number
  resolvedByOperationId: string | null
  resolvedAt: number | null
}

export interface WorkspaceSyncLease {
  workspaceId: string
  ownerId: string
  expiresAt: number
}

export interface YjsUpdateRecord {
  documentId: string
  clientUpdateId: string
  localSequence: number
  updateBytes: Uint8Array
  deliveryStatus: 'queued' | 'acknowledged'
  attemptCount: number
  serverSequence: number | null
  createdAt: number
}

interface YjsDocumentCursor {
  documentId: string
  nextLocalSequence: number
}

export interface YjsDocumentSnapshotRecord {
  documentId: string
  stateBytes: Uint8Array
  serverSequence: number
  updatedAt: number
}

export interface WorkspaceOperationInput {
  operationId: string
  workspaceId: string
  baseVersion: number
  baseState: JsonObject
  changes: JsonChange[]
  createdAt?: number
}

export interface CachedWorkspaceInput {
  id: string
  name: string
  state: JsonObject
  serverVersion: number
  updatedAt: number
}

export interface LocalEditResult {
  operation: OperationOutboxRecord
  state: JsonObject
  durable: true
}

export function applyWorkspaceChanges(
  base: JsonObject,
  changes: readonly JsonChange[],
): JsonObject {
  const state = WorkspaceStateSchema.parse(JSON.parse(JSON.stringify(base)))
  const normalizedChanges = changes.map((change) =>
    JsonChangeSchema.parse(JSON.parse(JSON.stringify(change))),
  )

  for (const change of normalizedChanges) {
    const segments = validateAndGetSegments(change.path, state, change.op === 'set')
    let parent: JsonValue = state

    for (const segment of segments.slice(0, -1)) {
      if (Array.isArray(parent)) {
        const index = Number(segment)
        const child: JsonValue | undefined = parent[index]
        if (child === undefined) {
          throw new TypeError('JSON Pointer does not exist in the local state')
        }
        parent = child
      } else if (parent !== null && typeof parent === 'object') {
        const child: JsonValue | undefined = parent[segment]
        if (child === undefined) {
          throw new TypeError('JSON Pointer does not exist in the local state')
        }
        parent = child
      } else {
        throw new TypeError('JSON Pointer traverses a non-container local value')
      }
    }

    const finalSegment = segments[segments.length - 1]
    if (finalSegment === undefined) {
      throw new TypeError('Root replacement is not supported')
    }

    if (Array.isArray(parent)) {
      const index = Number(finalSegment)
      if (change.op === 'set') {
        if (index > parent.length) {
          throw new TypeError('Array index is outside the local state bounds')
        }
        if (index === parent.length) {
          parent.push(change.value)
        } else {
          parent[index] = change.value
        }
      } else {
        parent.splice(index, 1)
      }
    } else if (parent !== null && typeof parent === 'object') {
      if (change.op === 'set') {
        Object.defineProperty(parent, finalSegment, {
          value: change.value,
          enumerable: true,
          configurable: true,
          writable: true,
        })
      } else {
        delete parent[finalSegment]
      }
    } else {
      throw new TypeError('JSON Pointer traverses a non-container local value')
    }
  }

  return WorkspaceStateSchema.parse(state)
}

function validateAndGetSegments(
  path: string,
  state: JsonObject,
  allowMissingFinal: boolean,
): string[] {
  validateJsonPointerAgainstValue(path, state, allowMissingFinal)
  return parseJsonPointer(path)
}

export class ReStateDatabase extends Dexie {
  workspaces!: Table<WorkspaceCacheRecord, string>
  operationOutbox!: Table<OperationOutboxRecord, string>
  yjsUpdates!: Table<YjsUpdateRecord, [string, string]>
  yjsDocumentCursors!: Table<YjsDocumentCursor, string>
  yjsDocuments!: Table<YjsDocumentMetadata, string>
  yjsDocumentSnapshots!: Table<YjsDocumentSnapshotRecord, string>
  syncConflicts!: Table<SyncConflictRecord, string>
  syncLeases!: Table<WorkspaceSyncLease, string>

  constructor(name = 'restate-local') {
    super(name)

    this.version(1).stores({
      workspaces: '&id, updatedAt',
      operationOutbox:
        '&operationId, workspaceId, [workspaceId+sequence], [workspaceId+deliveryStatus], createdAt, deliveryStatus',
      yjsUpdates:
        '&[documentId+clientUpdateId], documentId, [documentId+localSequence], [documentId+createdAt], deliveryStatus',
      yjsDocumentCursors: '&documentId',
    })
    this.version(2).stores({
      workspaces: '&id, updatedAt',
      operationOutbox:
        '&operationId, workspaceId, [workspaceId+sequence], [workspaceId+deliveryStatus], createdAt, deliveryStatus',
      yjsUpdates:
        '&[documentId+clientUpdateId], documentId, [documentId+localSequence], [documentId+createdAt], deliveryStatus',
      yjsDocumentCursors: '&documentId',
      syncConflicts: '&operationId, workspaceId, createdAt, resolvedAt',
      syncLeases: '&workspaceId, expiresAt',
    })
    this.version(3).stores({
      workspaces: '&id, updatedAt',
      operationOutbox:
        '&operationId, workspaceId, [workspaceId+sequence], [workspaceId+deliveryStatus], createdAt, deliveryStatus',
      yjsUpdates:
        '&[documentId+clientUpdateId], documentId, [documentId+localSequence], [documentId+createdAt], deliveryStatus',
      yjsDocumentCursors: '&documentId',
      yjsDocuments: '&id, workspaceId, name',
      yjsDocumentSnapshots: '&documentId, serverSequence, updatedAt',
      syncConflicts: '&operationId, workspaceId, createdAt, resolvedAt',
      syncLeases: '&workspaceId, expiresAt',
    })
  }
}

export const localDatabase = new ReStateDatabase()

export async function cacheWorkspace(
  database: ReStateDatabase,
  workspace: CachedWorkspaceInput,
): Promise<void> {
  const parsedId = WorkspaceIdSchema.parse(workspace.id)
  const parsedWorkspace = WorkspaceCreationSchema.parse({
    name: workspace.name,
    initialState: workspace.state,
  })

  if (!Number.isSafeInteger(workspace.serverVersion) || workspace.serverVersion < 1) {
    throw new TypeError('Workspace server version must be a positive safe integer')
  }

  if (!Number.isSafeInteger(workspace.updatedAt) || workspace.updatedAt < 0) {
    throw new TypeError('Workspace update timestamp must be a non-negative safe integer')
  }

  await database.transaction('rw', database.workspaces, async () => {
    const current = await database.workspaces.get(parsedId)
    await database.workspaces.put({
      ...workspace,
      id: parsedId,
      name: parsedWorkspace.name,
      state: parsedWorkspace.initialState,
      nextOperationSequence: current?.nextOperationSequence ?? 0,
    })
  })
}

export async function getCachedWorkspace(
  database: ReStateDatabase,
  workspaceId: string,
): Promise<WorkspaceCacheRecord | undefined> {
  return database.workspaces.get(WorkspaceIdSchema.parse(workspaceId))
}

export async function persistWorkspaceAndOperation(
  database: ReStateDatabase,
  workspace: CachedWorkspaceInput,
  operation: WorkspaceOperationInput,
): Promise<OperationOutboxRecord> {
  if (workspace.id !== operation.workspaceId) {
    throw new TypeError('Operation and cached workspace IDs must match')
  }

  const createdAt = operation.createdAt ?? Date.now()
  const parsedIntent = LocalOperationIntentSchema.parse({
    ...operation,
    deliveryStatus: 'queued',
    attemptCount: 0,
    createdAt,
    nextAttemptAt: null,
  })
  const parsedWorkspace = {
    ...workspace,
    id: WorkspaceIdSchema.parse(workspace.id),
    ...WorkspaceCreationSchema.parse({ name: workspace.name, initialState: workspace.state }),
  }

  if (
    !Number.isSafeInteger(parsedWorkspace.serverVersion) ||
    parsedWorkspace.serverVersion < 1 ||
    !Number.isSafeInteger(parsedWorkspace.updatedAt) ||
    parsedWorkspace.updatedAt < 0
  ) {
    throw new TypeError('Cached workspace version or timestamp is invalid')
  }

  return database.transaction(
    'rw',
    database.workspaces,
    database.operationOutbox,
    async () => {
      const current = await database.workspaces.get(parsedWorkspace.id)
      const sequence = (current?.nextOperationSequence ?? 0) + 1

      if (!Number.isSafeInteger(sequence)) {
        throw new RangeError('Workspace operation sequence exceeded the safe integer range')
      }

      const outboxRecord: OperationOutboxRecord = {
        operationId: parsedIntent.operationId,
        workspaceId: parsedIntent.workspaceId,
        sequence,
        baseVersion: parsedIntent.baseVersion,
        baseState: parsedIntent.baseState,
        changes: parsedIntent.changes,
        deliveryStatus: parsedIntent.deliveryStatus,
        attemptCount: parsedIntent.attemptCount,
        createdAt: parsedIntent.createdAt,
        nextAttemptAt: parsedIntent.nextAttemptAt,
      }

      await database.workspaces.put({
        ...parsedWorkspace,
        nextOperationSequence: sequence,
      })
      await database.operationOutbox.add(outboxRecord)

      return outboxRecord
    },
  )
}

export async function captureWorkspaceEdit(
  database: ReStateDatabase,
  workspaceId: string,
  changes: JsonChange[],
  operationId: string = globalThis.crypto.randomUUID(),
  createdAt = Date.now(),
): Promise<LocalEditResult> {
  const parsedWorkspaceId = WorkspaceIdSchema.parse(workspaceId)
  const parsedOperationId = OperationIdSchema.parse(operationId)
  const parsedChanges = changes.map((change) =>
    JsonChangeSchema.parse(JSON.parse(JSON.stringify(change))),
  )
  if (!Number.isSafeInteger(createdAt) || createdAt < 0) {
    throw new TypeError('Operation timestamp must be a non-negative safe integer')
  }

  return database.transaction(
    'rw',
    database.workspaces,
    database.operationOutbox,
    async () => {
      const workspace = await database.workspaces.get(parsedWorkspaceId)
      if (!workspace) {
        throw new Error('Workspace is not cached locally')
      }

      const existing = await database.operationOutbox.get(parsedOperationId)
      if (existing) {
        const sameRequest =
          existing.workspaceId === parsedWorkspaceId &&
          canonicalJsonStringify(JSON.parse(JSON.stringify(existing.changes))) ===
            canonicalJsonStringify(parsedChanges)
        if (!sameRequest) {
          throw new Error('Operation ID is already used by a different local intent')
        }
        return { operation: existing, state: workspace.state, durable: true }
      }

      const parsedIntent = LocalOperationIntentSchema.parse({
        operationId: parsedOperationId,
        workspaceId: parsedWorkspaceId,
        baseVersion: workspace.serverVersion,
        baseState: WorkspaceStateSchema.parse(JSON.parse(JSON.stringify(workspace.state))),
        changes: parsedChanges,
        deliveryStatus: 'queued',
        attemptCount: 0,
        createdAt,
        nextAttemptAt: null,
      })
      const state = WorkspaceStateSchema.parse(applyWorkspaceChanges(workspace.state, parsedChanges))
      const sequence = workspace.nextOperationSequence + 1
      if (!Number.isSafeInteger(sequence)) {
        throw new RangeError('Workspace operation sequence exceeded the safe integer range')
      }

      const operation: OperationOutboxRecord = {
        operationId: parsedIntent.operationId,
        workspaceId: parsedIntent.workspaceId,
        sequence,
        baseVersion: parsedIntent.baseVersion,
        baseState: parsedIntent.baseState,
        changes: parsedIntent.changes,
        deliveryStatus: 'queued',
        attemptCount: 0,
        createdAt,
        nextAttemptAt: null,
        resolvesConflictOperationId: null,
      }
      await database.workspaces.put({
        ...workspace,
        state,
        updatedAt: createdAt,
        nextOperationSequence: sequence,
      })
      await database.operationOutbox.add(operation)
      return { operation, state, durable: true }
    },
  )
}

export async function listWorkspaceOperations(
  database: ReStateDatabase,
  workspaceId: string,
): Promise<OperationOutboxRecord[]> {
  const id = WorkspaceIdSchema.parse(workspaceId)

  return database.operationOutbox
    .where('[workspaceId+sequence]')
    .between([id, Dexie.minKey], [id, Dexie.maxKey])
    .toArray()
}

export async function updateOperationDelivery(
  database: ReStateDatabase,
  operationId: string,
  update: Pick<OperationOutboxRecord, 'deliveryStatus' | 'attemptCount' | 'nextAttemptAt'>,
): Promise<void> {
  const id = OperationIdSchema.parse(operationId)

  await database.transaction('rw', database.operationOutbox, async () => {
    const existing = await database.operationOutbox.get(id)

    if (!existing) {
      throw new Error('Local operation intent was not found')
    }

    const attemptCount = update.attemptCount
    const nextAttemptAt = update.nextAttemptAt

    if (!Number.isSafeInteger(attemptCount) || attemptCount < 0) {
      throw new TypeError('Operation attempt count must be a non-negative safe integer')
    }

    if (
      nextAttemptAt !== null &&
      (!Number.isSafeInteger(nextAttemptAt) || nextAttemptAt < 0)
    ) {
      throw new TypeError('Next operation attempt must be a non-negative safe timestamp')
    }

    await database.operationOutbox.put({
      ...existing,
      ...update,
    })
  })
}

export async function persistYjsUpdate(
  database: ReStateDatabase,
  documentId: string,
  clientUpdateId: string,
  updateBytes: Uint8Array,
  createdAt = Date.now(),
): Promise<YjsUpdateRecord> {
  const validatedDocumentId = DocumentIdSchema.parse(documentId)
  const validatedBytes = YjsUpdateBytesSchema.parse(updateBytes)

  if (!Number.isSafeInteger(createdAt) || createdAt < 0) {
    throw new TypeError('Yjs update timestamp must be a non-negative safe integer')
  }

  const validatedClientUpdateId = OperationIdSchema.parse(clientUpdateId)

  return database.transaction(
    'rw',
    database.yjsDocumentCursors,
    database.yjsUpdates,
    async () => {
      const cursor = await database.yjsDocumentCursors.get(validatedDocumentId)
      const localSequence = (cursor?.nextLocalSequence ?? 0) + 1

      if (localSequence > Number.MAX_SAFE_INTEGER) {
        throw new RangeError('Yjs local sequence exceeded the safe integer range')
      }

      const record: YjsUpdateRecord = {
        documentId: validatedDocumentId,
        clientUpdateId: validatedClientUpdateId,
        localSequence,
        updateBytes: validatedBytes,
        deliveryStatus: 'queued',
        attemptCount: 0,
        serverSequence: null,
        createdAt,
      }

      await database.yjsDocumentCursors.put({
        documentId: validatedDocumentId,
        nextLocalSequence: localSequence,
      })
      await database.yjsUpdates.add(record)

      return record
    },
  )
}

export async function acknowledgeYjsUpdate(
  database: ReStateDatabase,
  documentId: string,
  clientUpdateId: string,
  serverSequence: number,
): Promise<void> {
  const validatedDocumentId = DocumentIdSchema.parse(documentId)
  const validatedClientUpdateId = OperationIdSchema.parse(clientUpdateId)

  if (!Number.isSafeInteger(serverSequence) || serverSequence < 1) {
    throw new TypeError('Server Yjs sequence must be a positive safe integer')
  }

  await database.transaction('rw', database.yjsUpdates, async () => {
    const key: [string, string] = [validatedDocumentId, validatedClientUpdateId]
    const update = await database.yjsUpdates.get(key)

    if (!update) {
      throw new Error('Local Yjs update was not found')
    }

    await database.yjsUpdates.put({
      ...update,
      deliveryStatus: 'acknowledged',
      serverSequence,
    })
  })
}

export async function listYjsUpdates(
  database: ReStateDatabase,
  documentId: string,
): Promise<YjsUpdateRecord[]> {
  const id = DocumentIdSchema.parse(documentId)

  return database.yjsUpdates
    .where('[documentId+localSequence]')
    .between([id, Dexie.minKey], [id, Dexie.maxKey])
    .toArray()
}

export async function cacheYjsDocuments(
  database: ReStateDatabase,
  documents: readonly YjsDocumentMetadata[],
): Promise<void> {
  const parsed = documents.map((document) => YjsDocumentMetadataSchema.parse(document))
  if (parsed.length > 0) {
    await database.yjsDocuments.bulkPut(parsed)
  }
}

export async function listCachedYjsDocuments(
  database: ReStateDatabase,
  workspaceId: string,
): Promise<YjsDocumentMetadata[]> {
  const id = WorkspaceIdSchema.parse(workspaceId)
  return database.yjsDocuments.where('workspaceId').equals(id).sortBy('name')
}

export async function getYjsDocumentSnapshot(
  database: ReStateDatabase,
  documentId: string,
): Promise<YjsDocumentSnapshotRecord | undefined> {
  const id = DocumentIdSchema.parse(documentId)
  return database.yjsDocumentSnapshots.get(id)
}

export async function persistYjsSnapshotAndPruneAcknowledged(
  database: ReStateDatabase,
  documentId: string,
  stateBytes: Uint8Array,
  serverSequence: number,
  updatedAt = Date.now(),
): Promise<void> {
  const id = DocumentIdSchema.parse(documentId)
  if (
    !(stateBytes instanceof Uint8Array) ||
    stateBytes.byteLength > LIMITS.maxYjsSyncResponseBytes
  ) {
    throw new TypeError('Local Yjs snapshot exceeds the synchronization size limit')
  }
  if (!Number.isSafeInteger(serverSequence) || serverSequence < 0) {
    throw new TypeError('Server Yjs sequence must be a non-negative safe integer')
  }
  if (!Number.isSafeInteger(updatedAt) || updatedAt < 0) {
    throw new TypeError('Yjs snapshot timestamp must be a non-negative safe integer')
  }

  await database.transaction('rw', database.yjsDocumentSnapshots, database.yjsUpdates, async () => {
    await database.yjsDocumentSnapshots.put({
      documentId: id,
      stateBytes: new Uint8Array(stateBytes),
      serverSequence,
      updatedAt,
    })
    const records = await listYjsUpdates(database, id)
    const acknowledgedKeys = records
      .filter(
        (record) =>
          record.deliveryStatus === 'acknowledged' &&
          record.serverSequence !== null &&
          record.serverSequence <= serverSequence,
      )
      .map((record) => [id, record.clientUpdateId] as [string, string])
    if (acknowledgedKeys.length > 0) {
      await database.yjsUpdates.bulkDelete(acknowledgedKeys)
    }
  })
}
