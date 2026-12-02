import Dexie, { type Table } from 'dexie'
import {
  DocumentIdSchema,
  LocalOperationIntentSchema,
  OperationIdSchema,
  WorkspaceCreationSchema,
  WorkspaceIdSchema,
  YjsUpdateBytesSchema,
  type JsonChange,
  type JsonObject,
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
  deliveryStatus: 'queued' | 'sending' | 'uncertain' | 'acknowledged'
  attemptCount: number
  createdAt: number
  nextAttemptAt: number | null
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

export class ReStateDatabase extends Dexie {
  workspaces!: Table<WorkspaceCacheRecord, string>
  operationOutbox!: Table<OperationOutboxRecord, string>
  yjsUpdates!: Table<YjsUpdateRecord, [string, string]>
  yjsDocumentCursors!: Table<YjsDocumentCursor, string>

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
