import type { OperationOutboxRecord, SyncConflictRecord } from '../persistence/database.js'

export interface WorkspaceSyncDiagnostics {
  pendingOperations: number
  queued: number
  sending: number
  uncertain: number
  accepted: number
  failed: number
  conflictOperations: number
  unresolvedConflicts: number
  oldestPendingAt: number | null
  nextRetryAt: number | null
}

export function summarizeSyncDiagnostics(
  outbox: OperationOutboxRecord[],
  conflicts: SyncConflictRecord[],
): WorkspaceSyncDiagnostics {
  const pending = outbox.filter((operation) => operation.deliveryStatus !== 'acknowledged')
  const retryTimes = pending
    .map((operation) => operation.nextAttemptAt)
    .filter((timestamp): timestamp is number => timestamp !== null)

  return {
    pendingOperations: pending.length,
    queued: pending.filter((operation) => operation.deliveryStatus === 'queued').length,
    sending: pending.filter((operation) => operation.deliveryStatus === 'sending').length,
    uncertain: pending.filter((operation) => operation.deliveryStatus === 'uncertain').length,
    accepted: pending.filter((operation) => operation.deliveryStatus === 'accepted').length,
    failed: pending.filter((operation) => operation.deliveryStatus === 'failed').length,
    conflictOperations: pending.filter((operation) => operation.deliveryStatus === 'conflict').length,
    unresolvedConflicts: conflicts.filter((conflict) => conflict.resolvedAt === null).length,
    oldestPendingAt: pending.length > 0
      ? Math.min(...pending.map((operation) => operation.createdAt))
      : null,
    nextRetryAt: retryTimes.length > 0 ? Math.min(...retryTimes) : null,
  }
}