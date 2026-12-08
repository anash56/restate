import { expect, test } from '@jest/globals'
import { createEmptySavedContextV1 } from '@restate/contracts'
import type { SyncConflictRecord } from '../persistence/database.js'
import { buildConflictResolution } from './WorkspaceConflictReview.js'

const operationId = '11111111-1111-4111-8111-111111111111'
const workspaceId = '22222222-2222-4222-8222-222222222222'

function makeConflict(): SyncConflictRecord {
  const baseState = createEmptySavedContextV1()
  baseState.purpose = 'Starting purpose'
  baseState.currentFocus = 'Starting focus'
  baseState.notes = 'Starting notes'
  baseState.resources.resourceId = {
    title: 'Starting resource title',
    url: 'https://example.com',
    note: 'Starting resource note',
    createdAt: '2026-12-08T08:00:00.000Z',
    updatedAt: '2026-12-08T08:00:00.000Z',
  }
  baseState.nextActions.actionId = {
    title: 'Starting action',
    completed: false,
    createdAt: '2026-12-08T08:00:00.000Z',
    updatedAt: '2026-12-08T08:00:00.000Z',
    completedAt: null,
  }

  const serverState = JSON.parse(JSON.stringify(baseState)) as typeof baseState
  serverState.purpose = 'Server purpose'
  serverState.currentFocus = 'Server focus'
  serverState.resources.resourceId!.title = 'Server resource title'

  const localState = JSON.parse(JSON.stringify(baseState)) as typeof baseState
  localState.purpose = 'Local purpose'
  localState.notes = 'Local notes'
  localState.resources.resourceId!.note = 'Local resource note'

  return {
    operationId,
    workspaceId,
    baseVersion: 4,
    baseState,
    serverVersion: 5,
    serverState,
    localState,
    conflictingPaths: ['/purpose'],
    baseValues: { '/purpose': baseState.purpose },
    currentValues: { '/purpose': serverState.purpose },
    proposedValues: { '/purpose': localState.purpose },
    createdAt: 1_796_812_800_000,
    resolvedByOperationId: null,
    resolvedAt: null,
  }
}

test('requires an explicit selection for every server-reported conflict', () => {
  const conflict = makeConflict()
  expect(() => buildConflictResolution(conflict, {})).toThrow('Choose either the server or local value for /purpose.')
})


test('keeps both sides non-conflicting edits while using the selected local conflicting value', () => {
  const conflict = makeConflict()
  const merged = buildConflictResolution(conflict, { '/purpose': 'local' })

  expect(merged.purpose).toBe('Local purpose')
  expect(merged.currentFocus).toBe('Server focus')
  expect(merged.notes).toBe('Local notes')

  const resources = merged.resources
  if (resources === null || typeof resources !== 'object' || Array.isArray(resources)) {
    throw new Error('Expected resources to be a JSON object')
  }

  const resource = resources.resourceId
  if (resource === undefined || resource === null || typeof resource !== 'object' || Array.isArray(resource)) {
    throw new Error('Expected resourceId to be a JSON object')
  }

  expect(resource.title).toBe('Server resource title')
  expect(resource.note).toBe('Local resource note')

  const nextActions = merged.nextActions
  if (nextActions === null || typeof nextActions !== 'object' || Array.isArray(nextActions)) {
    throw new Error('Expected nextActions to be a JSON object')
  }

  const action = nextActions.actionId
  if (action === undefined || action === null || typeof action !== 'object' || Array.isArray(action)) {
    throw new Error('Expected actionId to be a JSON object')
  }

  expect(action.completedAt).toBeNull()
})

test('keeps the server value when the conflict choice selects the server candidate', () => {
  const conflict = makeConflict()
  const merged = buildConflictResolution(conflict, { '/purpose': 'server' })

  expect(merged.purpose).toBe('Server purpose')
  expect(merged.notes).toBe('Local notes')
})
