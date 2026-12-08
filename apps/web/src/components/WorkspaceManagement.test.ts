import {
  afterEach,
  beforeEach,
  expect,
  jest as jestRuntime,
  test,
} from '@jest/globals'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { WorkspaceApiClient } from '../api/client.js'
import { WorkspaceManagement } from './WorkspaceManagement.js'

const workspaceId = '11111111-1111-4111-8111-111111111111'
let root: Root
let container: HTMLDivElement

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
    (item) => item.textContent?.trim() === label,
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
  jestRuntime.restoreAllMocks()
})

test('shows owner controls and the workspace member list', async () => {
  const api = {
    listWorkspaceMembers: jestRuntime.fn(async () => [
      { userId: 'owner-subject', role: 'owner' as const, createdAt: '2026-12-08T08:00:00.000Z' },
      { userId: 'editor-subject', role: 'editor' as const, createdAt: '2026-12-08T08:00:00.000Z' },
    ]),
    renameWorkspace: jestRuntime.fn(async () => ({ id: workspaceId, name: 'Renamed' })),
    removeWorkspaceMember: jestRuntime.fn(async () => undefined),
  } as unknown as WorkspaceApiClient

  await act(async () => {
    root.render(createElement(WorkspaceManagement, {
      api,
      workspaceId,
      workspaceName: 'My workspace',
      canManage: true,
      online: true,
      onRenamed: jestRuntime.fn(),
    }))
  })

  await waitFor(
    () => container.textContent?.includes('editor-subject') ?? false,
    'Workspace members did not load',
  )
  expect(container.textContent).toContain('Workspace management')
  expect(container.textContent).toContain('owner-subject')
  expect(container.textContent).toContain('editor-subject')
  expect(container.querySelectorAll('.button-danger')).toHaveLength(1)
})

test('does not render owner controls for a non-owner', async () => {
  const api = {} as WorkspaceApiClient
  await act(async () => {
    root.render(createElement(WorkspaceManagement, {
      api,
      workspaceId,
      workspaceName: 'My workspace',
      canManage: false,
      online: true,
      onRenamed: jestRuntime.fn(),
    }))
  })
  expect(container.textContent).toBe('')
})
