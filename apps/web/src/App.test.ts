/// <reference types="node" />
import {
  afterEach,
  beforeEach,
  expect,
  jest as jestRuntime,
  test,
} from '@jest/globals'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { randomUUID } from 'node:crypto'
import * as Y from 'yjs'
import { SavedContextV1Schema } from '@restate/contracts'
import type {
  JsonChange,
  JsonObject,
  WorkspaceMetadata,
  YjsDocumentMetadata,
  YjsSyncResponse,
  YjsUpdateReceipt,
} from '@restate/contracts'
import {
  applyWorkspaceChanges,
  cacheWorkspace,
  getCachedWorkspace,
  listWorkspaceOperations,
  listYjsUpdates,
  ReStateDatabase,
  type CachedWorkspaceInput,
} from './persistence/database.js'
import type {
  CanonicalWorkspace,
  RemoteOperationOutcome,
  WorkspaceApiClient,
} from './api/client.js'
import { WorkspaceApiError } from './api/client.js'
import type { Mock } from 'jest-mock'
import App from './App.js'

interface ApiFixture extends WorkspaceApiClient {
  server: { state: JsonObject; version: number }
  getIdentity: Mock<() => Promise<{ userId: string }>>
  listWorkspaces: Mock<() => Promise<WorkspaceMetadata[]>>
  createWorkspace: Mock<
    (name: string, initialState?: JsonObject) => Promise<{
      id: string
      name: string
      version: number
      state: JsonObject
      updatedAt: number
    }>
  >
  getWorkspaceState: Mock<(id: string) => Promise<CanonicalWorkspace>>
  submitOperation: Mock<
    (
      workspaceId: string,
      operation: {
        operationId: string
        baseVersion: number
        changes: JsonChange[]
      },
    ) => Promise<RemoteOperationOutcome>
  >
  listYjsDocuments: Mock<(workspaceId: string) => Promise<YjsDocumentMetadata[]>>
  createYjsDocument: Mock<
    (workspaceId: string, name: string) => Promise<YjsDocumentMetadata>
  >
  synchronizeYjsDocument: Mock<
    (
      workspaceId: string,
      documentId: string,
      stateVector: string,
    ) => Promise<YjsSyncResponse>
  >
  submitYjsUpdate: Mock<
    (
      workspaceId: string,
      documentId: string,
      clientUpdateId: string,
      update: Uint8Array,
    ) => Promise<YjsUpdateReceipt>
  >
}

function savedState(purpose: string, currentFocus = 'Initial summary'): JsonObject {
  return {
    schemaVersion: 1,
    purpose,
    currentFocus,
    notes: '',
    resources: {},
    nextActions: {},
  }
}

const initialState: JsonObject = savedState('Initial title')

let databaseName: string
let database: ReStateDatabase
let root: Root
let container: HTMLDivElement

function setOnline(online: boolean): void {
  Object.defineProperty(window.navigator, 'onLine', {
    configurable: true,
    value: online,
  })
}

function createApiFixture(state: JsonObject = initialState): ApiFixture {
  const server = { state, version: 1 }
  const workspaces: WorkspaceMetadata[] = []
  const yjsDocuments = new Map<string, {
    metadata: YjsDocumentMetadata
    document: Y.Doc
    sequence: number
    receipts: Map<string, number>
  }>()
  const getWorkspaceState = jestRuntime.fn(async (id: string): Promise<CanonicalWorkspace> => ({
    workspaceId: id,
    version: server.version,
    state: JSON.parse(JSON.stringify(server.state)) as JsonObject,
    updatedAt: Date.now(),
  }))
  const submitOperation = jestRuntime.fn(
    async (
      id: string,
      operation: { operationId: string; baseVersion: number; changes: JsonChange[] },
    ): Promise<RemoteOperationOutcome> => {
      server.state = applyWorkspaceChanges(server.state, operation.changes)
      server.version += 1
      return {
        status: 'accepted',
        operationId: operation.operationId,
        resultVersion: server.version,
        resultState: server.state,
        replayed: false,
      }
    },
  )
  const getIdentity = jestRuntime.fn(async (): Promise<{ userId: string }> => ({ userId: 'test-user' }))
  const listWorkspaces = jestRuntime.fn(async (): Promise<WorkspaceMetadata[]> => workspaces)
  const createWorkspace = jestRuntime.fn(async (name: string, initialState: JsonObject = {}) => ({
    id: randomUUID(),
    name,
    version: 1,
    state: initialState,
    updatedAt: Date.now(),
  }))
  createWorkspace.mockImplementation(async (name, initialState = {}) => {
    const workspace = {
      id: randomUUID(),
      name,
      version: 1,
      state: initialState,
      updatedAt: Date.now(),
    }
    workspaces.push({
      id: workspace.id,
      name: workspace.name,
      role: 'owner',
      version: workspace.version,
      updatedAt: new Date(workspace.updatedAt).toISOString(),
    })
    server.state = workspace.state
    server.version = workspace.version
    return workspace
  })
  const listYjsDocuments = jestRuntime.fn(async (workspaceId: string) =>
    [...yjsDocuments.values()]
      .filter(({ metadata }) => metadata.workspaceId === workspaceId)
      .map(({ metadata, sequence }) => ({ ...metadata, latestSequence: sequence })),
  )
  const createYjsDocument = jestRuntime.fn(async (workspaceId: string, name: string) => {
    const metadata: YjsDocumentMetadata = {
      id: randomUUID(),
      workspaceId,
      name,
      latestSequence: 0,
      latestSnapshotSequence: 0,
    }
    yjsDocuments.set(metadata.id, {
      metadata,
      document: new Y.Doc(),
      sequence: 0,
      receipts: new Map(),
    })
    return metadata
  })
  const synchronizeYjsDocument = jestRuntime.fn(
    async (_workspaceId: string, documentId: string, stateVector: string) => {
      const current = yjsDocuments.get(documentId)
      if (!current) {
        throw new Error('Document not found')
      }
      const stateVectorBytes = Uint8Array.from(atob(stateVector), (character) =>
        character.charCodeAt(0),
      )
      const update = Y.encodeStateAsUpdate(current.document, stateVectorBytes)
      return {
        documentId,
        sequence: current.sequence,
        stateVector: bytesToBase64(Y.encodeStateVector(current.document)),
        update: bytesToBase64(update),
      }
    },
  )
  const submitYjsUpdate = jestRuntime.fn(async (
    _workspaceId: string,
    documentId: string,
    clientUpdateId: string,
    update: Uint8Array,
  ) => ({
    ...(function () {
      const current = yjsDocuments.get(documentId)
      if (!current) {
        throw new Error('Document not found')
      }
      let sequence = current.receipts.get(clientUpdateId)
      const replayed = sequence !== undefined
      if (sequence === undefined) {
        Y.applyUpdate(current.document, update)
        sequence = ++current.sequence
        current.receipts.set(clientUpdateId, sequence)
      }
      return { sequence, replayed }
    })(),
    documentId,
    clientUpdateId,
  }))
  return {
    server,
    getIdentity,
    listWorkspaces,
    createWorkspace,
    getWorkspaceState,
    submitOperation,
    listYjsDocuments,
    createYjsDocument,
    synchronizeYjsDocument,
    submitYjsUpdate,
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return btoa(binary)
}

async function seedWorkspace(
  workspaceId: string,
  state: JsonObject = initialState,
): Promise<void> {
  const cached: CachedWorkspaceInput = {
    id: workspaceId,
    name: 'Test workspace',
    state,
    serverVersion: 1,
    updatedAt: Date.now(),
  }
  await cacheWorkspace(database, cached)
}

async function renderApp(properties: {
  api: WorkspaceApiClient
  initialWorkspaceId?: string
  initialPath?: string
}): Promise<void> {
  const { initialPath = '/', ...appProperties } = properties
  window.history.replaceState({}, '', initialPath)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root.render(createElement(App, { database, ...appProperties }))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function waitFor(predicate: () => boolean | Promise<boolean>, message: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (await predicate()) {
      return
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
  }
  throw new Error(message)
}

function findButton(label: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find(
    (candidate) => candidate.textContent?.trim() === label,
  )
  if (!button) {
    throw new Error(`Button "${label}" was not found`)
  }
  return button
}

async function setInputValue(
  input: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): Promise<void> {
  const prototype = input instanceof HTMLTextAreaElement
    ? HTMLTextAreaElement.prototype
    : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set
  await act(async () => {
    setter?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function submitForm(form: HTMLFormElement): Promise<void> {
  await act(async () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function editState(title: string): Promise<void> {
  const purposeInput = container.querySelector<HTMLInputElement>('#saved-context-purpose')
  if (!purposeInput) {
    throw new Error('Structured workspace editor was not rendered')
  }
  await setInputValue(purposeInput, title)
}

async function saveLocalEdit(): Promise<void> {
  await act(async () => {
    findButton('Save locally').click()
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if ((await listWorkspaceOperations(database, workspaceIdForCurrentTest)).length > 0) {
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  })
  expect(await listWorkspaceOperations(database, workspaceIdForCurrentTest)).toHaveLength(1)
}

let workspaceIdForCurrentTest = ''

beforeEach(() => {
  databaseName = `restate-app-test-${randomUUID()}`
  database = new ReStateDatabase(databaseName)
  workspaceIdForCurrentTest = randomUUID()
  localStorage.clear()
  setOnline(false)
  ;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
    .IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(async () => {
  if (root) {
    await act(async () => root.unmount())
  }
  document.body.replaceChildren()
  database.close()
  await database.delete()
})

test('hydrates cached workspace and starts synchronization when online', async () => {
  setOnline(true)
  await seedWorkspace(workspaceIdForCurrentTest)
  const api = createApiFixture()

  await renderApp({ api, initialWorkspaceId: workspaceIdForCurrentTest })
  await waitFor(
    () => container.querySelector('[role="status"]')?.textContent?.includes('Synced') ?? false,
    'Startup synchronization did not complete',
  )

  expect((container.querySelector('#saved-context-purpose') as HTMLInputElement).value).toContain(
    'Initial title',
  )
  expect(api.getWorkspaceState).toHaveBeenCalled()
})

test('creates a workspace from the authenticated workspace directory', async () => {
  setOnline(true)
  const api = createApiFixture()
  await renderApp({ api })
  const nameInput = container.querySelector<HTMLInputElement>('#workspace-name')
  const form = nameInput?.closest('form')
  if (!nameInput || !form) {
    throw new Error('Workspace creation form was not rendered')
  }
  await setInputValue(nameInput, 'Hackathon workspace')
  await submitForm(form)
  await waitFor(
    () => container.querySelector('#saved-context-purpose') !== null,
    'Created workspace did not open',
  )
  expect(container.textContent).toContain('Hackathon workspace')
  expect(api.createWorkspace).toHaveBeenCalledWith('Hackathon workspace', savedState('', ''))
})

test('persists collaborative text offline and restores it after an application reload', async () => {
  setOnline(true)
  const api = createApiFixture()
  await seedWorkspace(workspaceIdForCurrentTest)
  await renderApp({ api, initialWorkspaceId: workspaceIdForCurrentTest })
  const documentNameInput = container.querySelector<HTMLInputElement>('#document-name')
  const createForm = documentNameInput?.closest('form')
  if (!documentNameInput || !createForm) {
    throw new Error('Collaborative document creation form was not rendered')
  }
  await setInputValue(documentNameInput, 'Offline notes')
  await submitForm(createForm)
  await waitFor(
    () => container.querySelector('#collaborative-document') !== null,
    'Collaborative document editor did not open',
  )

  await act(async () => {
    setOnline(false)
    window.dispatchEvent(new Event('offline'))
  })
  const editor = container.querySelector<HTMLTextAreaElement>('#collaborative-document')
  if (!editor) {
    throw new Error('Collaborative document editor was not rendered')
  }
  await setInputValue(editor, 'Recovered after reload')
  const documentId = api.createYjsDocument.mock.results[0]?.value
  const createdDocument = await documentId
  if (!createdDocument) {
    throw new Error('The collaborative document was not created')
  }
  await waitFor(
    async () => (await listYjsUpdates(database, createdDocument.id)).length === 1,
    'Offline Yjs update was not persisted',
  )

  await act(async () => {
    root.unmount()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  await renderApp({ api, initialWorkspaceId: workspaceIdForCurrentTest })
  await waitFor(
    () => container.querySelector('#collaborative-document') !== null,
    'Last collaborative document did not reopen from local metadata',
  )
  expect(
    container.querySelector<HTMLTextAreaElement>('#collaborative-document')?.value,
  ).toBe('Recovered after reload')
  expect(await listYjsUpdates(database, createdDocument.id)).toHaveLength(1)
})

test('shows syncing until the startup reconciliation completes', async () => {
  setOnline(true)
  await seedWorkspace(workspaceIdForCurrentTest)
  const api = createApiFixture()
  let releaseRead!: (workspace: CanonicalWorkspace) => void
  api.getWorkspaceState.mockImplementation(
    () =>
      new Promise((resolve) => {
        releaseRead = resolve
      }),
  )

  await renderApp({ api, initialWorkspaceId: workspaceIdForCurrentTest })
  await waitFor(
    () => api.getWorkspaceState.mock.calls.length > 0,
    'Startup reconciliation did not begin',
  )
  expect(container.querySelector('[role="status"]')?.textContent).toContain('Syncing')

  await act(async () => {
    releaseRead({
      workspaceId: workspaceIdForCurrentTest,
      version: api.server.version,
      state: api.server.state,
      updatedAt: Date.now(),
    })
  })
  await waitFor(
    () => container.querySelector('[role="status"]')?.textContent?.includes('Synced') ?? false,
    'Startup reconciliation did not finish',
  )
})

test('coalesces repeated sync triggers instead of running concurrent loops', async () => {
  setOnline(true)
  await seedWorkspace(workspaceIdForCurrentTest)
  const api = createApiFixture()
  let releaseFirstRead!: () => void
  let activeReads = 0
  let maximumActiveReads = 0
  api.getWorkspaceState.mockImplementation(async (id) => {
    activeReads += 1
    maximumActiveReads = Math.max(maximumActiveReads, activeReads)
    try {
      if (api.getWorkspaceState.mock.calls.length === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstRead = resolve
        })
      }
      return {
        workspaceId: id,
        version: api.server.version,
        state: api.server.state,
        updatedAt: Date.now(),
      }
    } finally {
      activeReads -= 1
    }
  })

  await renderApp({ api, initialWorkspaceId: workspaceIdForCurrentTest })
  await waitFor(
    () => api.getWorkspaceState.mock.calls.length === 1,
    'Startup synchronization did not begin',
  )
  await act(async () => {
    findButton('Sync now').click()
    findButton('Sync now').click()
    releaseFirstRead()
  })
  await waitFor(
    () =>
      api.getWorkspaceState.mock.calls.length >= 2 &&
      container.querySelector('[role="status"]')?.textContent?.includes('Synced') === true,
    'Queued synchronization trigger did not complete',
  )

  expect(maximumActiveReads).toBe(1)
  expect(api.getWorkspaceState).toHaveBeenCalledTimes(2)
})

test('saves edits offline and rehydrates them after reopening IndexedDB', async () => {
  await seedWorkspace(workspaceIdForCurrentTest)
  const api = createApiFixture()
  await renderApp({ api })

  const workspaceIdInput = container.querySelector<HTMLInputElement>('#workspace-id')
  if (!workspaceIdInput) {
    throw new Error('Workspace ID input was not rendered')
  }
  await setInputValue(workspaceIdInput, workspaceIdForCurrentTest)
  await act(async () => {
    findButton('Open workspace').click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

  await waitFor(
    () => container.querySelector('#saved-context-purpose') !== null,
    'Cached workspace did not open',
  )
  await editState('Saved while offline')
  await saveLocalEdit()
  expect(container.querySelector('[role="status"]')?.textContent).toContain('Offline')
  expect(container.textContent).toContain('Saved locally to this device.')
  expect(api.submitOperation).not.toHaveBeenCalled()
  expect(await listWorkspaceOperations(database, workspaceIdForCurrentTest)).toHaveLength(1)

  await act(async () => root.unmount())
  database.close()
  database = new ReStateDatabase(databaseName)
  await renderApp({ api })
  await waitFor(
    () =>
      (container.querySelector('#saved-context-purpose') as HTMLInputElement | null)?.value.includes(
        'Saved while offline',
      ) ?? false,
    'Persisted edit was not rehydrated after reload',
  )
  expect((container.querySelector('#saved-context-purpose') as HTMLInputElement).value).toContain(
    'Saved while offline',
  )
  expect(await listWorkspaceOperations(database, workspaceIdForCurrentTest)).toHaveLength(1)
})

test('synchronizes pending local edits when connectivity returns', async () => {
  await seedWorkspace(workspaceIdForCurrentTest)
  const api = createApiFixture()
  await renderApp({ api, initialWorkspaceId: workspaceIdForCurrentTest })
  await waitFor(
    () => container.querySelector('#saved-context-purpose') !== null,
    'Cached workspace did not hydrate',
  )

  await editState('Reconnect title')
  await saveLocalEdit()
  expect(api.submitOperation).not.toHaveBeenCalled()

  setOnline(true)
  await act(async () => window.dispatchEvent(new Event('online')))
  await waitFor(
    () => container.querySelector('[role="status"]')?.textContent?.includes('Synced') ?? false,
    'Queue did not synchronize after connectivity returned',
  )

  expect(api.submitOperation).toHaveBeenCalledTimes(1)
  expect(await listWorkspaceOperations(database, workspaceIdForCurrentTest)).toMatchObject([
    { deliveryStatus: 'acknowledged' },
  ])
  expect((await getCachedWorkspace(database, workspaceIdForCurrentTest))?.state).toEqual(
    api.server.state,
  )
})

test('displays both candidates and pauses rather than overwriting a conflict', async () => {
  await seedWorkspace(workspaceIdForCurrentTest)
  const api = createApiFixture()
  await renderApp({ api, initialWorkspaceId: workspaceIdForCurrentTest })
  await waitFor(
    () => container.querySelector('#saved-context-purpose') !== null,
    'Cached workspace did not hydrate',
  )

  await editState('Local candidate')
  await saveLocalEdit()
  api.server.state = savedState('Remote candidate')
  api.server.version = 2

  setOnline(true)
  await act(async () => window.dispatchEvent(new Event('online')))
  await waitFor(
    () => container.textContent?.includes('Review and resolve this conflict') ?? false,
    'Conflict state was not displayed',
  )

  expect(container.textContent).toContain('/purpose')
  expect(container.textContent).toContain('Remote candidate')
  expect(container.textContent).toContain('Local candidate')
  expect((container.querySelector('#saved-context-purpose') as HTMLInputElement).value).toContain(
    'Local candidate',
  )
  expect(api.submitOperation).not.toHaveBeenCalled()
  expect(await listWorkspaceOperations(database, workspaceIdForCurrentTest)).toMatchObject([
    { deliveryStatus: 'conflict' },
  ])
})

test('rejects stale conflict resolutions, refreshes the candidate, and submits the reviewed merge', async () => {
  await seedWorkspace(workspaceIdForCurrentTest)
  const api = createApiFixture()
  await renderApp({ api, initialWorkspaceId: workspaceIdForCurrentTest })
  await waitFor(
    () => container.querySelector('#saved-context-purpose') !== null,
    'Cached workspace did not hydrate',
  )

  await editState('Local candidate')
  await saveLocalEdit()
  api.server.state = savedState('Remote candidate', 'Remote summary')
  api.server.version = 2

  setOnline(true)
  await act(async () => window.dispatchEvent(new Event('online')))
  await waitFor(
    () => container.textContent?.includes('Review and resolve this conflict') ?? false,
    'Conflict state was not displayed',
  )

  const conflicts = await database.syncConflicts.toArray()
expect(
  conflicts.find((item) => item.workspaceId === workspaceIdForCurrentTest)?.serverVersion,
).toBe(2)

  const localChoice = (): HTMLInputElement => {
    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Use local value for /purpose"]',
    )
    if (!input) throw new Error('Local conflict choice was not rendered')
    return input
  }

  expect(findButton('Save merged version and resume sync').disabled).toBe(true)
  expect(api.submitOperation).not.toHaveBeenCalled()

  await act(async () => localChoice().click())
  expect(localChoice().checked).toBe(true)
expect(findButton('Save merged version and resume sync').disabled).toBe(false)

  // Another device commits a newer revision after this conflict was displayed.
  api.server.state = savedState('Remote candidate', 'Newest remote summary')
api.server.version = 3

const readsBeforeResolution = api.getWorkspaceState.mock.calls.length

await act(async () => {
  findButton('Save merged version and resume sync').click()
  await new Promise((resolve) => setTimeout(resolve, 0))
})
console.log('AFTER SUBMIT:', container.textContent)
await waitFor(
  () => api.getWorkspaceState.mock.calls.length > readsBeforeResolution,
  'Conflict resolution did not re-read canonical server state',
)
  await waitFor(
    () => container.textContent?.includes('server workspace changed after this conflict was loaded') ?? false,
    'Stale server version was not rejected',
  )
  expect(api.submitOperation).not.toHaveBeenCalled()

  await act(async () => {
    findButton('Refresh server candidate').click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  await waitFor(
    () => container.textContent?.includes('Latest server candidate loaded') ?? false,
    'Latest server candidate was not refreshed',
  )
  const refreshedConflicts = await database.syncConflicts.toArray()
const refreshedConflict = refreshedConflicts.find(
  (item) => item.workspaceId === workspaceIdForCurrentTest,
)

expect(refreshedConflict?.serverVersion).toBe(3)
expect(refreshedConflict?.serverState?.currentFocus).toBe('Newest remote summary')
  expect(findButton('Save merged version and resume sync').disabled).toBe(true)

  // A version refresh deliberately clears old choices; review the new candidate again.
  await act(async () => localChoice().click())
  await act(async () => {
    findButton('Save merged version and resume sync').click()
  })
  await waitFor(
    () => container.querySelector('.conflict-panel') === null,
    'Resolved conflict remained visible after synchronization',
  )

  expect(api.submitOperation).toHaveBeenCalledTimes(1)
  expect(api.server.version).toBe(4)
  expect(api.server.state).toEqual(savedState('Local candidate', 'Newest remote summary'))
  expect(container.textContent).toContain('Conflict resolved. The merged workspace is synchronized.')
})
test('retries the same uncertain operation after an application reload when the first response is lost after commit', async () => {
  await seedWorkspace(workspaceIdForCurrentTest)
  const api = createApiFixture()
  const originalSubmit = api.submitOperation.getMockImplementation()
  if (!originalSubmit) {
    throw new Error('The operation API fixture is missing its submit implementation')
  }

  const storedOutcomes = new Map<string, RemoteOperationOutcome>()
  let loseFirstResponse = true
  api.submitOperation.mockImplementation(async (workspaceId, operation) => {
    const existing = storedOutcomes.get(operation.operationId)
    if (existing) {
      return { ...existing, replayed: true }
    }

    const outcome = await originalSubmit(workspaceId, operation)
    storedOutcomes.set(operation.operationId, outcome)
    if (loseFirstResponse) {
      loseFirstResponse = false
      throw new Error('simulated lost response after server commit')
    }
    return outcome
  })

  await renderApp({ api, initialWorkspaceId: workspaceIdForCurrentTest })
  await waitFor(
    () => container.querySelector('#saved-context-purpose') !== null,
    'Cached workspace did not hydrate',
  )
  await editState('Committed once across reload')
  await saveLocalEdit()

  setOnline(true)
  await act(async () => window.dispatchEvent(new Event('online')))
  await waitFor(
    async () =>
      (await listWorkspaceOperations(database, workspaceIdForCurrentTest)).some(
        (operation) => operation.deliveryStatus === 'uncertain',
      ),
    'The lost response was not persisted as an uncertain operation',
  )

  const uncertainOperations = await listWorkspaceOperations(database, workspaceIdForCurrentTest)
  expect(uncertainOperations).toHaveLength(1)
  const operationId = uncertainOperations[0]?.operationId
  if (!operationId) {
    throw new Error('The uncertain operation ID was not persisted')
  }
  expect(uncertainOperations[0]).toMatchObject({
    operationId,
    deliveryStatus: 'uncertain',
    attemptCount: 1,
  })
  expect(api.server.version).toBe(2)
  expect(api.server.state).toEqual(savedState('Committed once across reload'))
  expect(api.submitOperation).toHaveBeenCalledTimes(1)

  await act(async () => {
    root.unmount()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

  // Simulate the retry delay elapsing while the application is closed.
  await database.operationOutbox.update(operationId, { nextAttemptAt: Date.now() })
  await renderApp({ api, initialWorkspaceId: workspaceIdForCurrentTest })

  let acknowledged = false
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const operation = await database.operationOutbox.get(operationId)
    if (operation?.deliveryStatus === 'acknowledged') {
      acknowledged = true
      break
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }

  expect(acknowledged).toBe(true)
  expect(api.submitOperation).toHaveBeenCalledTimes(2)
  expect(api.submitOperation.mock.calls[1]).toEqual(api.submitOperation.mock.calls[0])
  expect(api.server.version).toBe(2)
  expect(api.server.state).toEqual(savedState('Committed once across reload'))
  expect(await database.operationOutbox.get(operationId)).toMatchObject({
    deliveryStatus: 'acknowledged',
    attemptCount: 2,
  })
})

test('shows a permanent sync failure and safely retries the same saved operation after access is restored', async () => {
  await seedWorkspace(workspaceIdForCurrentTest)
  const api = createApiFixture()
  const originalSubmit = api.submitOperation.getMockImplementation()
  if (!originalSubmit) {
    throw new Error('The operation API fixture is missing its submit implementation')
  }

  let rejectFirstAttempt = true
  api.submitOperation.mockImplementation(async (workspaceId, operation) => {
    if (rejectFirstAttempt) {
      rejectFirstAttempt = false
      throw new WorkspaceApiError(403, 'FORBIDDEN', 'Workspace access is currently unavailable.', false)
    }
    return originalSubmit(workspaceId, operation)
  })

  await renderApp({ api, initialWorkspaceId: workspaceIdForCurrentTest })
  await waitFor(
    () => container.querySelector('#saved-context-purpose') !== null,
    'Cached workspace did not hydrate',
  )

  await editState('Recover after permission restoration')
  await saveLocalEdit()
  expect(api.submitOperation).not.toHaveBeenCalled()

  setOnline(true)
  await act(async () => window.dispatchEvent(new Event('online')))
  await waitFor(
    async () =>
      (await listWorkspaceOperations(database, workspaceIdForCurrentTest)).some(
        (operation) => operation.deliveryStatus === 'failed',
      ),
    'Permanent API failure was not retained in the local outbox',
  )

  const failed = await listWorkspaceOperations(database, workspaceIdForCurrentTest)
  expect(failed).toHaveLength(1)
  const failedOperation = failed[0]
  if (!failedOperation) {
    throw new Error('Failed operation was not persisted')
  }
  expect(failedOperation).toMatchObject({
  deliveryStatus: 'failed',
  lastErrorCode: 'FORBIDDEN',
})

await waitFor(
  () =>
    container.querySelector('[role="status"]')?.textContent?.includes('Action required') ?? false,
  'Failed operation state was not rendered',
)

expect(container.textContent).toContain('Action required')
expect(container.textContent).toContain('FORBIDDEN')
  expect(container.textContent).toContain('FORBIDDEN')
  expect(findButton('Retry failed operation').disabled).toBe(false)
  expect(api.submitOperation).toHaveBeenCalledTimes(1)

  // Simulate the user restoring workspace access before selecting Retry.
  await act(async () => {
    findButton('Retry failed operation').click()
  })
  await waitFor(
    async () => {
      const current = await database.operationOutbox.get(failedOperation.operationId)
      return current?.deliveryStatus === 'acknowledged'
    },
    'The failed operation did not recover after access was restored',
  )

    await waitFor(
    () =>
      container.textContent?.includes(
        'The saved operation was recovered and synchronized.',
      ) === true &&
      container.querySelector('.failure-panel') === null,
    'The UI did not finish rendering the recovered operation',
  )

  expect(api.submitOperation).toHaveBeenCalledTimes(2)
  expect(api.submitOperation.mock.calls[1]?.[1]).toEqual(api.submitOperation.mock.calls[0]?.[1])
  expect(api.server.version).toBe(2)
  expect(api.server.state).toEqual(savedState('Recover after permission restoration'))
  expect(container.textContent).toContain('The saved operation was recovered and synchronized.')
  expect(container.querySelector('.failure-panel')).toBeNull()
})

test('adds resources and next actions through the structured editor', async () => {
  await seedWorkspace(workspaceIdForCurrentTest)
  const api = createApiFixture()
  await renderApp({ api, initialWorkspaceId: workspaceIdForCurrentTest })
  await waitFor(
    () => container.querySelector('#saved-context-purpose') !== null,
    'Structured workspace editor did not hydrate',
  )

  const resourceTitle = container.querySelector<HTMLInputElement>('input[placeholder="API documentation"]')
  const resourceUrl = container.querySelector<HTMLInputElement>('input[placeholder="https://..."]')
  if (!resourceTitle || !resourceUrl) {
    throw new Error('Resource creation fields were not rendered')
  }
  await setInputValue(resourceTitle, 'Project API')
  await setInputValue(resourceUrl, 'https://example.com/api')
  const resourceForm = resourceTitle.closest('form')
  if (!resourceForm) throw new Error('Resource form was not found')
  await submitForm(resourceForm)

  const actionTitle = container.querySelector<HTMLInputElement>(
    'input[placeholder="e.g. Review the API error handling"]',
  )
  if (!actionTitle) throw new Error('Next action input was not rendered')
  await setInputValue(actionTitle, 'Review the API')
  const actionForm = actionTitle.closest('form')
  if (!actionForm) throw new Error('Next action form was not found')
  await submitForm(actionForm)

  await saveLocalEdit()
  const saved = (await getCachedWorkspace(database, workspaceIdForCurrentTest))?.state
  const savedContext = SavedContextV1Schema.parse(saved)
  expect(Object.values(savedContext.resources)).toMatchObject([
    { title: 'Project API' },
  ])
  expect(Object.values(savedContext.nextActions)).toMatchObject([
    { title: 'Review the API', completed: false },
  ])
})

test('preserves non-empty legacy workspace data without enabling structured edits', async () => {
  const legacyState: JsonObject = { draft: { title: 'Keep this legacy value' } }
  await seedWorkspace(workspaceIdForCurrentTest, legacyState)
  const api = createApiFixture(legacyState)
  await renderApp({ api, initialWorkspaceId: workspaceIdForCurrentTest })

  await waitFor(
    () => container.querySelector('.saved-context-legacy') !== null,
    'Legacy workspace compatibility notice was not displayed',
  )

  expect(container.textContent).toContain('This workspace is preserved in its original format')
  expect(container.textContent).toContain('Inspect preserved data (read-only)')
  expect(container.querySelector('.saved-context-legacy pre')?.textContent).toContain(
    'Keep this legacy value',
  )
  expect(container.querySelector('#saved-context-purpose')).toBeNull()
  expect(findButton('Save locally').disabled).toBe(true)
  expect((await getCachedWorkspace(database, workspaceIdForCurrentTest))?.state).toEqual(legacyState)
  expect(await listWorkspaceOperations(database, workspaceIdForCurrentTest)).toHaveLength(0)
})

test('supports direct authenticated routes and in-app navigation', async () => {
  const api = createApiFixture()
  await renderApp({ api, initialPath: '/app/account' })

  await waitFor(
    () => window.location.pathname === '/app/account' &&
      container.querySelector('.account-page-card') !== null,
    'The account route did not render',
  )

  const workspacesLink = Array.from(container.querySelectorAll<HTMLAnchorElement>('a')).find(
    (link) => link.getAttribute('href') === '/app/workspaces',
  )
  if (!workspacesLink) {
    throw new Error('The workspace navigation link was not rendered')
  }

  await act(async () => {
    workspacesLink.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  await waitFor(
    () => window.location.pathname === '/app/workspaces' &&
      container.querySelector('.workspace-directory') !== null,
    'The workspace directory route did not render after navigation',
  )
  expect(container.textContent).toContain('All workspaces')
})