import { describe, expect, test } from '@jest/globals'
import {
  createEmptySavedContextV1,
  inspectSavedContextV1,
  SAVED_CONTEXT_LIMITS,
  SavedContextV1Schema,
  type SavedContextV1,
} from './saved-context.js'

const validResource = (now: string) => ({
  title: 'API reference',
  url: 'https://example.com/docs',
  note: 'Primary reference',
  createdAt: now,
  updatedAt: now,
})

const validAction = (now: string) => ({
  title: 'Review conflict handling',
  completed: false,
  createdAt: now,
  updatedAt: now,
  completedAt: null,
})

describe('SavedContextV1', () => {
  test('creates a deterministic empty contract', () => {
    expect(createEmptySavedContextV1()).toEqual({
      schemaVersion: 1,
      purpose: '',
      currentFocus: '',
      notes: '',
      resources: {},
      nextActions: {},
    })
  })

  test('accepts a valid document with UUID-keyed resources and actions', () => {
    const now = '2026-12-07T06:00:00.000Z'
    const context: SavedContextV1 = {
      ...createEmptySavedContextV1(),
      purpose: 'Build ReState',
      currentFocus: 'Structured editor',
      notes: 'Keep local edits durable.',
      resources: { '8aeb6fc8-bc3b-4e65-9c1f-7fdb9a4f8fd1': validResource(now) },
      nextActions: { 'bcb5f4da-5d3b-4d77-8a08-ff51b8dfebfa': validAction(now) },
    }

    expect(SavedContextV1Schema.parse(context)).toEqual(context)
  })

  test('rejects a non-UUID dictionary key', () => {
    const context = {
      ...createEmptySavedContextV1(),
      resources: { reference: validResource('2026-12-07T06:00:00.000Z') },
    }
    expect(SavedContextV1Schema.safeParse(context).success).toBe(false)
  })

  test('rejects non-HTTP resource schemes', () => {
    const now = '2026-12-07T06:00:00.000Z'
    const context = {
      ...createEmptySavedContextV1(),
      resources: {
        '8aeb6fc8-bc3b-4e65-9c1f-7fdb9a4f8fd1': {
          ...validResource(now),
          url: 'javascript:alert(1)',
        },
      },
    }
    expect(SavedContextV1Schema.safeParse(context).success).toBe(false)
  })

  test('keeps completion timestamps consistent with action state', () => {
    const now = '2026-12-07T06:00:00.000Z'
    const context = {
      ...createEmptySavedContextV1(),
      nextActions: {
        'bcb5f4da-5d3b-4d77-8a08-ff51b8dfebfa': {
          ...validAction(now),
          completed: true,
          completedAt: null,
        },
      },
    }
    expect(SavedContextV1Schema.safeParse(context).success).toBe(false)
  })

  test('rejects missing resource titles and invalid timestamps', () => {
    const context = {
      ...createEmptySavedContextV1(),
      resources: {
        '8aeb6fc8-bc3b-4e65-9c1f-7fdb9a4f8fd1': {
          ...validResource('not-a-date'),
          title: '   ',
        },
      },
    }
    expect(SavedContextV1Schema.safeParse(context).success).toBe(false)
  })

  test('enforces scalar field limits', () => {
    const context = {
      ...createEmptySavedContextV1(),
      purpose: 'x'.repeat(SAVED_CONTEXT_LIMITS.purposeLength + 1),
    }
    expect(SavedContextV1Schema.safeParse(context).success).toBe(false)
  })

  test('enforces resource and action count limits', () => {
    const now = '2026-12-07T06:00:00.000Z'
    const resources: SavedContextV1['resources'] = {}
    const nextActions: SavedContextV1['nextActions'] = {}

    for (let index = 0; index <= SAVED_CONTEXT_LIMITS.resources; index += 1) {
      const id = `00000000-0000-4000-8000-${index.toString().padStart(12, '0')}`
      resources[id] = validResource(now)
    }
    for (let index = 0; index <= SAVED_CONTEXT_LIMITS.nextActions; index += 1) {
      const id = `10000000-0000-4000-8000-${index.toString().padStart(12, '0')}`
      nextActions[id] = validAction(now)
    }

    expect(
      SavedContextV1Schema.safeParse({ ...createEmptySavedContextV1(), resources }).success,
    ).toBe(false)
    expect(
      SavedContextV1Schema.safeParse({ ...createEmptySavedContextV1(), nextActions }).success,
    ).toBe(false)
  })

  test('classifies only an empty object as safely initializable', () => {
    expect(inspectSavedContextV1({}).status).toBe('empty')
    expect(inspectSavedContextV1({ draft: { title: 'legacy' } })).toEqual({
      status: 'legacy',
      reason: 'invalid-shape',
    })
  })

  test('classifies unsupported schema versions without coercing them', () => {
    const legacy = { schemaVersion: 2, data: 'keep me' }
    expect(inspectSavedContextV1(legacy)).toEqual({
      status: 'legacy',
      reason: 'unsupported-version',
    })
    expect(legacy).toEqual({ schemaVersion: 2, data: 'keep me' })
  })

  test('classifies an existing valid v1 document', () => {
    const context = createEmptySavedContextV1()
    expect(inspectSavedContextV1(context)).toEqual({ status: 'valid', context })
  })

  test('does not mutate non-empty legacy input during inspection', () => {
    const legacy = Object.freeze({ draft: Object.freeze({ title: 'Keep this' }) })
    const before = JSON.stringify(legacy)
    inspectSavedContextV1(legacy)
    expect(JSON.stringify(legacy)).toBe(before)
  })
})
