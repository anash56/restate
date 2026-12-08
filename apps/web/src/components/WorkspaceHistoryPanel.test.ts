import {
  afterEach,
  beforeEach,
  expect,
  jest as jestRuntime,
  test,
} from '@jest/globals'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  createEmptySavedContextV1,
  type WorkspaceRevision,
  type WorkspaceRevisionPage,
} from '@restate/contracts'
import type { WorkspaceApiClient } from '../api/client.js'
import { WorkspaceHistoryPanel } from './WorkspaceHistoryPanel.js'

const workspaceId = '11111111-1111-4111-8111-111111111111'
const revisionId = '22222222-2222-4222-8222-222222222222'

let root: Root
let container: HTMLDivElement

function makeRevision(): WorkspaceRevision {
  return {
    id: revisionId,
    workspaceId,
    version: 2,
    actorId: 'test-user',
    state: createEmptySavedContextV1(),
    checksum: 'a'.repeat(64),
    createdAt: '2026-12-07T08:00:00.000Z',
  }
}

async function waitFor(predicate: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) return
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
  }
  throw new Error(message)
}

async function clickButton(label: string): Promise<void> {
  const button = Array.from(container.querySelectorAll('button')).find(
    (item) => item.textContent?.trim() === label || item.getAttribute('aria-label') === label,
  )
  if (!button) throw new Error(`Button not found: ${label}`)
  await act(async () => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})

test('previews a saved revision and requires explicit confirmation before restoring it', async () => {
  const revision = makeRevision()
  const page: WorkspaceRevisionPage = {
    revisions: [{
      id: revision.id,
      workspaceId: revision.workspaceId,
      version: revision.version,
      actorId: revision.actorId,
      checksum: revision.checksum,
      createdAt: revision.createdAt,
    }],
    nextBeforeVersion: null,
  }
  const listWorkspaceRevisions = jestRuntime.fn(async () => page)
  const getWorkspaceRevision = jestRuntime.fn(async () => revision)
  const api = { listWorkspaceRevisions, getWorkspaceRevision } as unknown as WorkspaceApiClient
  const onRestore = jestRuntime.fn(async () => undefined)

  await act(async () => {
    root.render(createElement(WorkspaceHistoryPanel, {
      api,
      workspaceId,
      currentVersion: 3,
      currentState: createEmptySavedContextV1(),
      canRestore: true,
      hasUnsavedChanges: false,
      onRestore,
    }))
  })

  await waitFor(() => container.textContent?.includes('Version 2') ?? false, 'Revision list did not load')
  await clickButton('Preview version 2')
  await waitFor(() => container.textContent?.includes('Restore this version') ?? false, 'Revision preview did not load')

  expect(getWorkspaceRevision).toHaveBeenCalledWith(workspaceId, 2)
  expect(onRestore).not.toHaveBeenCalled()

  await clickButton('Restore this version')
  expect(container.textContent).toContain('Confirm restore')
  expect(container.textContent).toContain('Existing newer versions will remain in history.')

  await clickButton('Confirm restore')
  await waitFor(() => onRestore.mock.calls.length === 1, 'Restore callback was not called')
  expect(onRestore).toHaveBeenCalledWith(revision.state, 2)
})

test('blocks restore while the current workspace has unsaved edits', async () => {
  const revision = makeRevision()
  const page: WorkspaceRevisionPage = {
    revisions: [{
      id: revision.id,
      workspaceId: revision.workspaceId,
      version: revision.version,
      actorId: revision.actorId,
      checksum: revision.checksum,
      createdAt: revision.createdAt,
    }],
    nextBeforeVersion: null,
  }
  const api = {
    listWorkspaceRevisions: async () => page,
    getWorkspaceRevision: async () => revision,
  } as unknown as WorkspaceApiClient
  const onRestore = jestRuntime.fn(async () => undefined)

  await act(async () => {
    root.render(createElement(WorkspaceHistoryPanel, {
      api,
      workspaceId,
      currentVersion: 3,
      currentState: createEmptySavedContextV1(),
      canRestore: true,
      hasUnsavedChanges: true,
      onRestore,
    }))
  })

  await waitFor(() => container.querySelector('[aria-label="Preview version 2"]') !== null, 'Revision list did not load')
  await clickButton('Preview version 2')
  await waitFor(() => container.textContent?.includes('Restore this version') ?? false, 'Revision preview did not load')

  const restoreButton = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === 'Restore this version',
  )
  expect(restoreButton?.disabled).toBe(true)
  expect(container.textContent).toContain('Save or discard your current edits before restoring an earlier version.')
  expect(onRestore).not.toHaveBeenCalled()
})
