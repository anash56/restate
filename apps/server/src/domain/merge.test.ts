import { LIMITS } from '@restate/contracts'
import {
  InvalidChangeError,
  InvalidWorkspaceStateError,
  mergeWorkspaceChanges,
} from './merge.js'

describe('three-way workspace merge', () => {
  test('preserves disjoint stale edits', () => {
    const result = mergeWorkspaceChanges(
      { draft: { title: 'Plan' }, tabs: [{ scrollY: 0 }] },
      { draft: { title: 'Roadmap' }, tabs: [{ scrollY: 0 }] },
      [{ op: 'set', path: '/tabs/0/scrollY', value: 42 }],
    )

    expect(result).toEqual({
      kind: 'merged',
      state: { draft: { title: 'Roadmap' }, tabs: [{ scrollY: 42 }] },
    })
  })

  test('conflicts on overlapping paths and retains all three values', () => {
    const result = mergeWorkspaceChanges(
      { draft: { title: 'Plan' } },
      { draft: { title: 'Roadmap' } },
      [{ op: 'set', path: '/draft/title', value: 'Quarterly plan' }],
    )

    expect(result).toEqual({
      kind: 'conflict',
      conflict: {
        conflictingPaths: ['/draft/title'],
        baseValues: { '/draft/title': 'Plan' },
        currentValues: { '/draft/title': 'Roadmap' },
        proposedValues: { '/draft/title': 'Quarterly plan' },
      },
    })
  })

  test('detects delete-versus-modify and parent-versus-child conflicts', () => {
    const base = { draft: { title: { text: 'Plan', color: 'blue' } } }
    const modified = { draft: { title: { text: 'Roadmap', color: 'blue' } } }

    expect(
      mergeWorkspaceChanges(base, modified, [{ op: 'remove', path: '/draft/title' }]).kind,
    ).toBe('conflict')
    expect(
      mergeWorkspaceChanges(base, modified, [
        { op: 'set', path: '/draft/title', value: { text: 'Quarterly plan', color: 'blue' } },
      ]).kind,
    ).toBe('conflict')
  })

  test('preserves the distinction between missing properties and explicit null values', () => {
    const deletedRemotely = mergeWorkspaceChanges(
      { draft: { title: null } },
      { draft: {} },
      [{ op: 'set', path: '/draft/title', value: 'Proposed' }],
    )
    expect(deletedRemotely).toEqual({
      kind: 'conflict',
      conflict: {
        conflictingPaths: ['/draft/title'],
        baseValues: { '/draft/title': null },
        currentValues: {},
        proposedValues: { '/draft/title': 'Proposed' },
      },
    })

    const setToNullRemotely = mergeWorkspaceChanges(
      { draft: {} },
      { draft: { title: null } },
      [{ op: 'set', path: '/draft/title', value: 'Proposed' }],
    )
    expect(setToNullRemotely).toMatchObject({
      kind: 'conflict',
      conflict: {
        baseValues: {},
        currentValues: { '/draft/title': null },
        proposedValues: { '/draft/title': 'Proposed' },
      },
    })
  })

  test('treats a concurrently modified array as an atomic path', () => {
    const result = mergeWorkspaceChanges(
      { tabs: [{ scrollY: 0 }, { scrollY: 1 }] },
      { tabs: [{ scrollY: 10 }, { scrollY: 1 }] },
      [{ op: 'set', path: '/tabs/1/scrollY', value: 42 }],
    )

    expect(result).toMatchObject({
      kind: 'conflict',
      conflict: { conflictingPaths: ['/tabs/1/scrollY'] },
    })
  })

  test('rejects invalid pointers and a resulting state above the configured limit', () => {
    expect(() =>
      mergeWorkspaceChanges(
        { draft: 'Plan' },
        { draft: 'Plan' },
        [{ op: 'set', path: '/draft/title', value: 'Roadmap' }],
      ),
    ).toThrow(InvalidChangeError)

    expect(() =>
      mergeWorkspaceChanges({}, {}, [
        { op: 'set', path: '/payload', value: 'x'.repeat(LIMITS.workspaceJsonBytes) },
      ]),
    ).toThrow(InvalidWorkspaceStateError)
  })
})
