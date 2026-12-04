import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { randomUUID } from 'node:crypto'
import type { JsonChange, JsonObject } from '@restate/contracts'
import {
  applyWorkspaceChanges,
  cacheWorkspace,
  getCachedWorkspace,
  listWorkspaceOperations,
  ReStateDatabase,
  type CachedWorkspaceInput,
} from './persistence/database.js'
import type {
  CanonicalWorkspace,
  RemoteOperationOutcome,
  WorkspaceApiClient,
} from './api/client.js'
import App from './App.js'

interface ApiFixture extends WorkspaceApiClient {
  server: { state: JsonObject; version: number }
  getWorkspaceState: jest.Mock<Promise<CanonicalWorkspace>, [string]>
  submitOperation: jest.Mock<
    Promise<RemoteOperationOutcome>,
    [string, { operationId: string; baseVersion: number; changes: JsonChange[] }]
  >
}

const initialState: JsonObject = {
  draft: { title: 'Initial title', summary: 'Initial summary' },
}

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
  const getWorkspaceState = jest.fn(async (id: string): Promise<CanonicalWorkspace> => ({
    workspaceId: id,
    version: server.version,
    state: JSON.parse(JSON.stringify(server.state)) as JsonObject,
    updatedAt: Date.now(),
  }))
  const submitOperation = jest.fn(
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
  return { server, getWorkspaceState, submitOperation }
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
}): Promise<void> {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root.render(createElement(App, { database, ...properties }))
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

async function editState(title: string): Promise<void> {
  const textarea = container.querySelector<HTMLTextAreaElement>('#workspace-state')
  if (!textarea) {
    throw new Error('Workspace state editor was not rendered')
  }
  await setInputValue(
    textarea,
    JSON.stringify({ draft: { title, summary: 'Initial summary' } }, null, 2),
  )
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

  expect((container.querySelector('#workspace-state') as HTMLTextAreaElement).value).toContain(
    'Initial title',
  )
  expect(api.getWorkspaceState).toHaveBeenCalled()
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
    () => container.querySelector('#workspace-state') !== null,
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
      (container.querySelector('#workspace-state') as HTMLTextAreaElement | null)?.value.includes(
        'Saved while offline',
      ) ?? false,
    'Persisted edit was not rehydrated after reload',
  )
  expect((container.querySelector('#workspace-state') as HTMLTextAreaElement).value).toContain(
    'Saved while offline',
  )
  expect(await listWorkspaceOperations(database, workspaceIdForCurrentTest)).toHaveLength(1)
})

test('synchronizes pending local edits when connectivity returns', async () => {
  await seedWorkspace(workspaceIdForCurrentTest)
  const api = createApiFixture()
  await renderApp({ api, initialWorkspaceId: workspaceIdForCurrentTest })
  await waitFor(
    () => container.querySelector('#workspace-state') !== null,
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
    () => container.querySelector('#workspace-state') !== null,
    'Cached workspace did not hydrate',
  )

  await editState('Local candidate')
  await saveLocalEdit()
  api.server.state = { draft: { title: 'Remote candidate', summary: 'Initial summary' } }
  api.server.version = 2

  setOnline(true)
  await act(async () => window.dispatchEvent(new Event('online')))
  await waitFor(
    () => container.textContent?.includes('Conflict needs your attention') ?? false,
    'Conflict state was not displayed',
  )

  expect(container.textContent).toContain('/draft/title')
  expect(container.textContent).toContain('Remote candidate')
  expect(container.textContent).toContain('Local candidate')
  expect((container.querySelector('#workspace-state') as HTMLTextAreaElement).value).toContain(
    'Local candidate',
  )
  expect(api.submitOperation).not.toHaveBeenCalled()
  expect(await listWorkspaceOperations(database, workspaceIdForCurrentTest)).toMatchObject([
    { deliveryStatus: 'conflict' },
  ])
})
