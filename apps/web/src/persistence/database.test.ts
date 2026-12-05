import { randomUUID } from 'node:crypto'
import {
  cacheWorkspace,
  captureWorkspaceEdit,
  getCachedWorkspace,
  listWorkspaceOperations,
  listYjsUpdates,
  persistWorkspaceAndOperation,
  persistYjsUpdate,
  persistYjsSnapshotAndPruneAcknowledged,
  getYjsDocumentSnapshot,
  ReStateDatabase,
  updateOperationDelivery,
  acknowledgeYjsUpdate,
  type CachedWorkspaceInput,
  type WorkspaceOperationInput,
} from './database.js'
import { LIMITS } from '@restate/contracts'

function workspace(id = randomUUID(), state: CachedWorkspaceInput['state'] = { title: 'Before' }) {
  return {
    id,
    name: 'Planning',
    state,
    serverVersion: 1,
    updatedAt: 100,
  }
}

function operation(workspaceId: string, operationId = randomUUID()): WorkspaceOperationInput {
  return {
    operationId,
    workspaceId,
    baseVersion: 1,
    baseState: { title: 'Before' },
    changes: [{ op: 'set', path: '/title', value: 'After' }],
    createdAt: 200,
  }
}

describe('Dexie persistence repositories', () => {
  let databaseName: string
  let database: ReStateDatabase

  beforeEach(() => {
    databaseName = `restate-test-${randomUUID()}`
    database = new ReStateDatabase(databaseName)
  })

  afterEach(async () => {
    database.close()
    await database.delete()
  })

  test('stores and reloads a cached workspace', async () => {
    const entry = workspace()
    await cacheWorkspace(database, entry)
    database.close()

    database = new ReStateDatabase(databaseName)
    await expect(getCachedWorkspace(database, entry.id)).resolves.toMatchObject({
      id: entry.id,
      serverVersion: 1,
      state: { title: 'Before' },
    })
  })

  test('preserves local operation order across reloads', async () => {
    const entry = workspace()
    await cacheWorkspace(database, entry)
    const first = await persistWorkspaceAndOperation(
      database,
      { ...entry, state: { title: 'First' }, updatedAt: 201 },
      operation(entry.id),
    )
    await persistWorkspaceAndOperation(
      database,
      { ...entry, state: { title: 'Second' }, updatedAt: 202 },
      operation(entry.id),
    )
    await updateOperationDelivery(database, first.operationId, {
      deliveryStatus: 'uncertain',
      attemptCount: 1,
      nextAttemptAt: 500,
    })
    database.close()

    database = new ReStateDatabase(databaseName)
    const records = await listWorkspaceOperations(database, entry.id)
    expect(records.map((record) => record.sequence)).toEqual([1, 2])
    expect(records[0]).toMatchObject({
      deliveryStatus: 'uncertain',
      attemptCount: 1,
      nextAttemptAt: 500,
    })
    expect((await getCachedWorkspace(database, entry.id))?.nextOperationSequence).toBe(2)
  })

  test('persists and reloads Yjs bytes with a stable local sequence', async () => {
    const documentId = randomUUID()
    const first = await persistYjsUpdate(
      database,
      documentId,
      randomUUID(),
      new Uint8Array([0, 1, 255]),
      300,
    )
    await acknowledgeYjsUpdate(database, documentId, first.clientUpdateId, 14)
    await persistYjsUpdate(database, documentId, randomUUID(), new Uint8Array([2, 3]), 301)
    database.close()

    database = new ReStateDatabase(databaseName)
    const records = await listYjsUpdates(database, documentId)
    expect(records.map((record) => record.localSequence)).toEqual([1, 2])
    expect(Array.from(records[0]?.updateBytes ?? [])).toEqual([0, 1, 255])
    expect(records[0]).toMatchObject({
      deliveryStatus: 'acknowledged',
      serverSequence: 14,
    })
  })

  test('atomically stores a reconciled Yjs snapshot and prunes only acknowledged updates', async () => {
    const documentId = randomUUID()
    const acknowledged = await persistYjsUpdate(
      database,
      documentId,
      randomUUID(),
      new Uint8Array([1, 2]),
      300,
    )
    const pending = await persistYjsUpdate(
      database,
      documentId,
      randomUUID(),
      new Uint8Array([3, 4]),
      301,
    )
    await acknowledgeYjsUpdate(database, documentId, acknowledged.clientUpdateId, 4)
    await persistYjsSnapshotAndPruneAcknowledged(
      database,
      documentId,
      new Uint8Array([5, 6, 7]),
      4,
      302,
    )
    database.close()

    database = new ReStateDatabase(databaseName)
    const snapshot = await getYjsDocumentSnapshot(database, documentId)
    expect(snapshot).toMatchObject({ serverSequence: 4, updatedAt: 302 })
    expect(Array.from(snapshot?.stateBytes ?? [])).toEqual([5, 6, 7])
    await expect(listYjsUpdates(database, documentId)).resolves.toMatchObject([
      { clientUpdateId: pending.clientUpdateId, deliveryStatus: 'queued' },
    ])
  })

  test('rolls back cached state and outbox when persistence fails', async () => {
    const entry = workspace()
    await cacheWorkspace(database, entry)
    const quotaFailure = () => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError')
    }
    database.operationOutbox.hook('creating').subscribe(quotaFailure)

    try {
      await expect(
        persistWorkspaceAndOperation(
          database,
          { ...entry, state: { title: 'Must not persist' }, updatedAt: 400 },
          operation(entry.id),
        ),
      ).rejects.toThrow('Quota exceeded')
    } finally {
      database.operationOutbox.hook('creating').unsubscribe(quotaFailure)
    }

    await expect(getCachedWorkspace(database, entry.id)).resolves.toMatchObject({
      state: { title: 'Before' },
      nextOperationSequence: 0,
    })
    await expect(listWorkspaceOperations(database, entry.id)).resolves.toEqual([])
  })

  test('does not report a local edit as durable when its outbox write fails', async () => {
    const entry = workspace()
    await cacheWorkspace(database, entry)
    const quotaFailure = () => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError')
    }
    database.operationOutbox.hook('creating').subscribe(quotaFailure)

    try {
      await expect(
        captureWorkspaceEdit(database, entry.id, [
          { op: 'set', path: '/title', value: 'Must not persist' },
        ]),
      ).rejects.toThrow('Quota exceeded')
    } finally {
      database.operationOutbox.hook('creating').unsubscribe(quotaFailure)
    }

    await expect(getCachedWorkspace(database, entry.id)).resolves.toMatchObject({
      state: { title: 'Before' },
      nextOperationSequence: 0,
    })
    await expect(listWorkspaceOperations(database, entry.id)).resolves.toEqual([])
  })

  test('deduplicates an identical local operation ID without applying it twice', async () => {
    const entry = workspace()
    await cacheWorkspace(database, entry)
    const operationId = randomUUID()
    const changes = [{ op: 'set' as const, path: '/title', value: 'After' }]

    const first = await captureWorkspaceEdit(database, entry.id, changes, operationId, 300)
    const retry = await captureWorkspaceEdit(database, entry.id, changes, operationId, 301)

    expect(retry.operation).toMatchObject({
      operationId,
      sequence: 1,
      createdAt: 300,
    })
    expect(retry.state).toEqual({ title: 'After' })
    expect(await listWorkspaceOperations(database, entry.id)).toHaveLength(1)
    expect(first.state).toEqual(retry.state)
  })

  test('rejects an oversized operation without changing cache or outbox', async () => {
    const entry = workspace()
    await cacheWorkspace(database, entry)
    const oversizedOperation = {
      ...operation(entry.id),
      changes: [
        { op: 'set' as const, path: '/payload', value: 'x'.repeat(LIMITS.workspaceJsonBytes) },
      ],
    }

    await expect(
      persistWorkspaceAndOperation(
        database,
        { ...entry, state: { title: 'Must not persist' }, updatedAt: 400 },
        oversizedOperation,
      ),
    ).rejects.toThrow()

    await expect(getCachedWorkspace(database, entry.id)).resolves.toMatchObject({
      state: { title: 'Before' },
      nextOperationSequence: 0,
    })
    await expect(listWorkspaceOperations(database, entry.id)).resolves.toEqual([])
  })
})
