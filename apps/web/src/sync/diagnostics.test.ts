import type { OperationOutboxRecord, SyncConflictRecord } from '../persistence/database.js'
import { summarizeSyncDiagnostics } from './diagnostics.js'

function operation(
  operationId: string,
  deliveryStatus: OperationOutboxRecord['deliveryStatus'],
  createdAt: number,
  nextAttemptAt: number | null = null,
): OperationOutboxRecord {
  return {
    operationId,
    workspaceId: 'workspace-1',
    sequence: createdAt,
    baseVersion: 1,
    baseState: {},
    changes: [],
    deliveryStatus,
    attemptCount: 0,
    createdAt,
    nextAttemptAt,
  }
}

function conflict(resolvedAt: number | null): SyncConflictRecord {
  return {
    operationId: `conflict-${resolvedAt ?? 'open'}`,
    workspaceId: 'workspace-1',
    baseVersion: 1,
    baseState: {},
    serverVersion: 2,
    serverState: {},
    localState: {},
    conflictingPaths: ['/draft/title'],
    baseValues: {},
    currentValues: {},
    proposedValues: {},
    createdAt: 10,
    resolvedByOperationId: null,
    resolvedAt,
  }
}

describe('summarizeSyncDiagnostics', () => {
  test('counts every pending delivery state and ignores acknowledged operations', () => {
    const result = summarizeSyncDiagnostics(
      [
        operation('queued', 'queued', 40, 900),
        operation('sending', 'sending', 20),
        operation('uncertain', 'uncertain', 30, 700),
        operation('accepted', 'accepted', 10),
        operation('failed', 'failed', 50),
        operation('conflict', 'conflict', 60),
        operation('acknowledged', 'acknowledged', 1),
      ],
      [conflict(null), conflict(20)],
    )

    expect(result).toEqual({
      pendingOperations: 6,
      queued: 1,
      sending: 1,
      uncertain: 1,
      accepted: 1,
      failed: 1,
      conflictOperations: 1,
      unresolvedConflicts: 1,
      oldestPendingAt: 10,
      nextRetryAt: 700,
    })
  })

  test('returns null timing values when nothing is pending', () => {
    const result = summarizeSyncDiagnostics(
      [operation('acknowledged', 'acknowledged', 10)],
      [conflict(20)],
    )

    expect(result).toEqual({
      pendingOperations: 0,
      queued: 0,
      sending: 0,
      uncertain: 0,
      accepted: 0,
      failed: 0,
      conflictOperations: 0,
      unresolvedConflicts: 0,
      oldestPendingAt: null,
      nextRetryAt: null,
    })
  })
})