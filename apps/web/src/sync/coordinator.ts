import {
  LocalOperationIntentSchema,
  JsonChangeSchema,
  WorkspaceIdSchema,
  WorkspaceStateSchema,
  mergeWorkspaceChanges,
  type JsonChange,
  type JsonObject,
} from '@restate/contracts'
import {
  applyWorkspaceChanges,
  type OperationOutboxRecord,
  type ReStateDatabase,
  type SyncConflictRecord,
} from '../persistence/database.js'
import type {
  CanonicalWorkspace,
  RemoteOperationOutcome,
  WorkspaceSyncApiClient,
} from '../api/client.js'
import { WorkspaceApiError, WorkspaceApiTransportError } from '../api/client.js'

export interface SyncCoordinatorOptions {
  now?: () => number
  random?: () => number
  retryBaseMs?: number
  retryMaxMs?: number
  leaseMs?: number
  heartbeatMs?: number
  ownerId?: () => string
}

export type WorkspaceSyncResult =
  | { status: 'complete'; submitted: number }
  | { status: 'locked'; submitted: 0 }
  | { status: 'paused'; submitted: number; operationId: string }
  | { status: 'failed'; submitted: number; operationId: string; code: string }
  | { status: 'retry-scheduled'; submitted: number; operationId: string; retryAt: number }

class LeaseLostError extends Error {}

type ReconcileResult =
  | { status: 'ready' }
  | { status: 'paused'; operationId: string }

function operationOrder(left: OperationOutboxRecord, right: OperationOutboxRecord): number {
  return left.sequence - right.sequence
}

function pendingOperations(records: OperationOutboxRecord[]): OperationOutboxRecord[] {
  return records
    .filter((record) => record.deliveryStatus !== 'acknowledged')
    .sort(operationOrder)
}

function defaultNow(): number {
  return Date.now()
}

function normalizeState(state: JsonObject): JsonObject {
  return WorkspaceStateSchema.parse(JSON.parse(JSON.stringify(state)))
}

function normalizeChanges(changes: JsonChange[]): JsonChange[] {
  return changes.map((change) => JsonChangeSchema.parse(JSON.parse(JSON.stringify(change))))
}

export class WorkspaceSyncCoordinator {
  private readonly database: ReStateDatabase
  private readonly api: WorkspaceSyncApiClient
  private readonly now: () => number
  private readonly random: () => number
  private readonly retryBaseMs: number
  private readonly retryMaxMs: number
  private readonly leaseMs: number
  private readonly heartbeatMs: number
  private readonly ownerId: () => string
  private readonly activeWorkspaceRuns = new Map<string, Promise<WorkspaceSyncResult>>()

  constructor(
    database: ReStateDatabase,
    api: WorkspaceSyncApiClient,
    options: SyncCoordinatorOptions = {},
  ) {
    this.database = database
    this.api = api
    this.now = options.now ?? defaultNow
    this.random = options.random ?? Math.random
    this.retryBaseMs = options.retryBaseMs ?? 1_000
    this.retryMaxMs = options.retryMaxMs ?? 60_000
    this.leaseMs = options.leaseMs ?? 30_000
    this.heartbeatMs = options.heartbeatMs ?? 8_000
    this.ownerId = options.ownerId ?? (() => globalThis.crypto.randomUUID())
  }

  syncWorkspace(workspaceId: string): Promise<WorkspaceSyncResult> {
    const id = WorkspaceIdSchema.parse(workspaceId)
    const active = this.activeWorkspaceRuns.get(id)
    if (active) {
      return active
    }

    const run = this.run(id).finally(() => {
      this.activeWorkspaceRuns.delete(id)
    })
    this.activeWorkspaceRuns.set(id, run)
    return run
  }

  async resolveConflict(
    conflictOperationId: string,
    changes: JsonChange[],
    operationId = globalThis.crypto.randomUUID(),
    expectedServerVersion?: number,
  ): Promise<WorkspaceSyncResult> {
    const now = this.now()
    const canonicalOperationId = conflictOperationId
    const conflict = await this.database.syncConflicts.get(canonicalOperationId)
    if (!conflict || conflict.resolvedAt !== null) {
      throw new Error('An unresolved local conflict was not found')
    }

    const canonical = await this.api.getWorkspaceState(conflict.workspaceId)
    const expectedVersion = expectedServerVersion ?? conflict.serverVersion
    if (canonical.version !== expectedVersion) {
      throw new WorkspaceApiTransportError(
        'The server workspace changed after this conflict was loaded. Refresh the server candidate before resolving.',
      )
    }

    const workspaceId = WorkspaceIdSchema.parse(conflict.workspaceId)
    const parsedIntent = LocalOperationIntentSchema.parse({
      operationId,
      workspaceId,
      baseVersion: canonical.version,
      baseState: canonical.state,
      changes,
      deliveryStatus: 'queued',
      attemptCount: 0,
      createdAt: now,
      nextAttemptAt: null,
    })
    const localOperation: OperationOutboxRecord = {
      operationId: parsedIntent.operationId,
      workspaceId: parsedIntent.workspaceId,
      sequence: 0,
      baseVersion: parsedIntent.baseVersion,
      baseState: parsedIntent.baseState,
      changes: parsedIntent.changes,
      deliveryStatus: 'queued',
      attemptCount: 0,
      createdAt: now,
      nextAttemptAt: null,
      lastErrorCode: null,
      resolvesConflictOperationId: conflictOperationId,
    }

    await this.database.transaction(
      'rw',
      this.database.workspaces,
      this.database.operationOutbox,
      this.database.syncConflicts,
      async () => {
        const currentConflict = await this.database.syncConflicts.get(canonicalOperationId)
        const workspace = await this.database.workspaces.get(workspaceId)
        if (!currentConflict || currentConflict.resolvedAt !== null || !workspace) {
          throw new Error('The local conflict changed before resolution could be saved')
        }

        const existing = await this.database.operationOutbox.get(operationId)
        if (existing) {
          throw new Error('Conflict resolution operation ID is already in use')
        }

        const sequence = workspace.nextOperationSequence + 1
        if (!Number.isSafeInteger(sequence)) {
          throw new RangeError('Workspace operation sequence exceeded the safe integer range')
        }
        const nextState = WorkspaceStateSchema.parse(
          applyWorkspaceChanges(workspace.state, changes),
        )
        await this.database.operationOutbox.add({ ...localOperation, sequence })
        await this.database.workspaces.put({
          ...workspace,
          state: nextState,
          updatedAt: now,
          nextOperationSequence: sequence,
        })
        await this.database.syncConflicts.put({
          ...currentConflict,
          resolvedByOperationId: operationId,
        })
      },
    )

    return this.syncWorkspace(workspaceId)
  }

  async refreshConflictCandidate(conflictOperationId: string): Promise<void> {
    const conflict = await this.database.syncConflicts.get(conflictOperationId)
    if (!conflict || conflict.resolvedAt !== null) {
      throw new Error('An unresolved local conflict was not found')
    }

    const canonical = await this.api.getWorkspaceState(conflict.workspaceId)
    if (canonical.version < conflict.serverVersion) {
      throw new WorkspaceApiTransportError('Canonical workspace response was stale.')
    }

    await this.database.transaction(
      'rw',
      this.database.workspaces,
      this.database.syncConflicts,
      async () => {
        const currentConflict = await this.database.syncConflicts.get(conflictOperationId)
        const workspace = await this.database.workspaces.get(conflict.workspaceId)
        if (!currentConflict || currentConflict.resolvedAt !== null || !workspace) {
          throw new Error('Conflict or workspace changed while refreshing the server candidate')
        }
        await this.database.syncConflicts.put({
          ...currentConflict,
          serverVersion: canonical.version,
          serverState: canonical.state,
        })
        if (canonical.version >= workspace.serverVersion) {
          await this.database.workspaces.put({
            ...workspace,
            serverVersion: canonical.version,
            updatedAt: canonical.updatedAt,
          })
        }
      },
    )
  }

  async retryFailedOperation(operationId: string): Promise<WorkspaceSyncResult> {
    let workspaceId: string | undefined
    await this.database.transaction('rw', this.database.operationOutbox, async () => {
      const operation = await this.database.operationOutbox.get(operationId)
      if (!operation || operation.deliveryStatus !== 'failed') {
        throw new Error('A failed local operation was not found')
      }
      workspaceId = operation.workspaceId
      await this.database.operationOutbox.put({
        ...operation,
        deliveryStatus:
          operation.acceptedResultVersion !== null &&
          operation.acceptedResultVersion !== undefined
            ? 'accepted'
            : 'queued',
        nextAttemptAt: null,
        lastErrorCode: null,
      })
    })
    if (!workspaceId) {
      throw new Error('Failed operation has no workspace')
    }
    return this.syncWorkspace(workspaceId)
  }

  private async run(workspaceId: string): Promise<WorkspaceSyncResult> {
    const ownerId = this.ownerId()
    const now = this.now()
    const acquired = await this.database.transaction(
      'rw',
      this.database.syncLeases,
      async () => {
        const lease = await this.database.syncLeases.get(workspaceId)
        if (lease && lease.expiresAt > now && lease.ownerId !== ownerId) {
          return false
        }
        await this.database.syncLeases.put({
          workspaceId,
          ownerId,
          expiresAt: now + this.leaseMs,
        })
        return true
      },
    )
    if (!acquired) {
      return { status: 'locked', submitted: 0 }
    }

    let leaseLost = false
    const heartbeat = setInterval(() => {
      void this.renewLease(workspaceId, ownerId).then((renewed) => {
        if (!renewed) {
          leaseLost = true
        }
      }).catch(() => {
        leaseLost = true
      })
    }, this.heartbeatMs)
    let submitted = 0

    try {
      await this.recoverInterruptedSend(workspaceId)

      while (true) {
        if (leaseLost) {
          throw new LeaseLostError('Workspace sync lease was lost')
        }

        const selection = await this.nextOperation(workspaceId)
        if (selection.status === 'empty') {
          await this.refreshCanonicalWhenIdle(workspaceId)
          return { status: 'complete', submitted }
        }
        if (selection.status === 'paused') {
          await this.hydrateConflictCandidate(selection.operationId)
          return { status: 'paused', submitted, operationId: selection.operationId }
        }
        if (selection.status === 'failed') {
          return {
            status: 'failed',
            submitted,
            operationId: selection.operation.operationId,
            code: selection.operation.lastErrorCode ?? 'PERMANENT_API_ERROR',
          }
        }
        const operation = selection.operation
        if (
          operation.nextAttemptAt !== null &&
          operation.nextAttemptAt > this.now()
        ) {
          return {
            status: 'retry-scheduled',
            submitted,
            operationId: operation.operationId,
            retryAt: operation.nextAttemptAt,
          }
        }

        if (operation.deliveryStatus === 'accepted') {
          try {
            const canonical = await this.api.getWorkspaceState(workspaceId)
            if (
              operation.acceptedResultVersion === null ||
              operation.acceptedResultVersion === undefined ||
              canonical.version < operation.acceptedResultVersion
            ) {
              throw new WorkspaceApiTransportError('Canonical workspace response was stale.')
            }
            await this.persistAcceptedAndRebase(operation, canonical)
            continue
          } catch (error) {
            const retryAt = await this.scheduleAcceptedReconciliation(operation, error)
            return {
              status: 'retry-scheduled',
              submitted,
              operationId: operation.operationId,
              retryAt,
            }
          }
        }

        if (operation.deliveryStatus === 'queued' && !operation.resolvesConflictOperationId) {
          let canonical: CanonicalWorkspace
          try {
            canonical = await this.api.getWorkspaceState(workspaceId)
          } catch (error) {
            if (error instanceof WorkspaceApiError && !error.retryable) {
              await this.markFailed(operation.operationId, error.code)
              return {
                status: 'failed',
                submitted,
                operationId: operation.operationId,
                code: error.code,
              }
            }
            const retryAt = await this.scheduleQueuedRetry(operation, error)
            return {
              status: 'retry-scheduled',
              submitted,
              operationId: operation.operationId,
              retryAt,
            }
          }
          const result = await this.reconcileQueuedOperations(workspaceId, canonical)
          if (result.status === 'paused') {
            return { status: 'paused', submitted, operationId: result.operationId }
          }
          const refreshed = await this.database.operationOutbox.get(operation.operationId)
          if (!refreshed || refreshed.deliveryStatus !== 'queued') {
            continue
          }
          selection.operation = refreshed
        }

        if (leaseLost) {
          throw new LeaseLostError('Workspace sync lease was lost before request submission')
        }
        const toSend = await this.markSending(selection.operation)
        try {
          const outcome = await this.api.submitOperation(workspaceId, {
            operationId: toSend.operationId,
            baseVersion: toSend.baseVersion,
            changes: toSend.changes,
          })
          submitted += 1
          if (outcome.operationId !== toSend.operationId) {
            throw new WorkspaceApiError(
              502,
              'INVALID_API_RESPONSE',
              'Operation response does not match the submitted operation.',
              true,
            )
          }

          if (outcome.status === 'conflict') {
            await this.persistConflict(toSend, outcome)
            await this.hydrateConflictCandidate(toSend.operationId)
            return { status: 'paused', submitted, operationId: toSend.operationId }
          }

          await this.recordAcceptedOutcome(toSend, outcome)
          const canonical = await this.api.getWorkspaceState(workspaceId)
          if (canonical.version < outcome.resultVersion) {
            throw new WorkspaceApiTransportError('Canonical workspace response was stale.')
          }
          await this.persistAcceptedAndRebase(toSend, canonical)
        } catch (error) {
          const current = await this.database.operationOutbox.get(toSend.operationId)
          if (current?.deliveryStatus === 'accepted') {
            if (error instanceof WorkspaceApiError && !error.retryable) {
              await this.markFailed(toSend.operationId, error.code)
              return {
                status: 'failed',
                submitted,
                operationId: toSend.operationId,
                code: error.code,
              }
            }
            const retryAt = await this.scheduleAcceptedReconciliation(current, error)
            return {
              status: 'retry-scheduled',
              submitted,
              operationId: toSend.operationId,
              retryAt,
            }
          }
          if (
            error instanceof WorkspaceApiError &&
            !error.retryable &&
            error.code !== 'STATE_CONFLICT'
          ) {
            await this.markFailed(toSend.operationId, error.code)
            return {
              status: 'failed',
              submitted,
              operationId: toSend.operationId,
              code: error.code,
            }
          }
          const retryAt = await this.markUncertain(toSend, error)
          return {
            status: 'retry-scheduled',
            submitted,
            operationId: toSend.operationId,
            retryAt,
          }
        }
      }
    } finally {
      clearInterval(heartbeat)
      await this.releaseLease(workspaceId, ownerId)
    }
  }

  private async nextOperation(
    workspaceId: string,
  ): Promise<
    | { status: 'empty' }
    | { status: 'paused'; operationId: string }
    | { status: 'failed'; operation: OperationOutboxRecord }
    | { status: 'ready'; operation: OperationOutboxRecord }
  > {
    return this.database.transaction(
      'r',
      this.database.operationOutbox,
      this.database.syncConflicts,
      async () => {
        const unresolved = await this.database.syncConflicts
          .where('workspaceId')
          .equals(workspaceId)
          .filter((conflict) => conflict.resolvedAt === null)
          .first()
        if (unresolved) {
          if (!unresolved.resolvedByOperationId) {
            return { status: 'paused', operationId: unresolved.operationId } as const
          }
          const resolution = await this.database.operationOutbox.get(
            unresolved.resolvedByOperationId,
          )
          if (!resolution) {
            throw new Error('Conflict resolution intent is missing from the outbox')
          }
          if (resolution.deliveryStatus === 'failed') {
            return { status: 'failed', operation: resolution } as const
          }
          return { status: 'ready', operation: resolution } as const
        }

        const all = pendingOperations(
          await this.database.operationOutbox.where('workspaceId').equals(workspaceId).toArray(),
        )
        for (const operation of all) {
          if (operation.deliveryStatus === 'conflict') {
            const conflict = await this.database.syncConflicts.get(operation.operationId)
            if (conflict?.resolvedAt === null || !conflict) {
              return { status: 'paused', operationId: operation.operationId } as const
            }
            continue
          }
          if (operation.deliveryStatus === 'failed') {
            return { status: 'failed', operation } as const
          }
          return { status: 'ready', operation } as const
        }
        return { status: 'empty' } as const
      },
    )
  }

  private async recoverInterruptedSend(workspaceId: string): Promise<void> {
    await this.database.transaction(
      'rw',
      this.database.operationOutbox,
      async () => {
        const records = await this.database.operationOutbox.where('workspaceId').equals(workspaceId).toArray()
        const interrupted = records.find((record) => record.deliveryStatus === 'sending')
        if (interrupted) {
          await this.database.operationOutbox.put({
            ...interrupted,
            deliveryStatus: 'uncertain',
          })
        }
      },
    )
  }

  private async reconcileQueuedOperations(
    workspaceId: string,
    canonical: CanonicalWorkspace,
  ): Promise<ReconcileResult> {
    return this.database.transaction(
      'rw',
      this.database.workspaces,
      this.database.operationOutbox,
      this.database.syncConflicts,
      async () => {
        const workspace = await this.database.workspaces.get(workspaceId)
        if (!workspace) {
          throw new Error('Workspace is not cached locally')
        }
        if (canonical.version < workspace.serverVersion) {
          throw new WorkspaceApiTransportError('Canonical workspace response was stale.')
        }

        let workingState = canonical.state
        const operations = pendingOperations(
          await this.database.operationOutbox.where('workspaceId').equals(workspaceId).toArray(),
        )
        for (const operation of operations) {
          if (operation.deliveryStatus !== 'queued') {
            if (operation.deliveryStatus === 'conflict') {
              const conflict = await this.database.syncConflicts.get(operation.operationId)
              if (conflict?.resolvedAt !== null && conflict) {
                continue
              }
              return { status: 'paused', operationId: operation.operationId }
            }
            break
          }

          const merged = mergeWorkspaceChanges(
            normalizeState(operation.baseState),
            normalizeState(workingState),
            normalizeChanges(operation.changes),
          )
          if (merged.kind === 'conflict') {
            const conflict: SyncConflictRecord = {
              operationId: operation.operationId,
              workspaceId,
              baseVersion: operation.baseVersion,
              baseState: operation.baseState,
              serverVersion: canonical.version,
              serverState: canonical.state,
              localState: workspace.state,
              conflictingPaths: merged.conflict.conflictingPaths,
              baseValues: merged.conflict.baseValues,
              currentValues: merged.conflict.currentValues,
              proposedValues: merged.conflict.proposedValues,
              createdAt: this.now(),
              resolvedByOperationId: null,
              resolvedAt: null,
            }
            await this.database.syncConflicts.put(conflict)
            if (operation.resolvesConflictOperationId) {
              const priorConflict = await this.database.syncConflicts.get(
                operation.resolvesConflictOperationId,
              )
              if (priorConflict && priorConflict.resolvedAt === null) {
                await this.database.syncConflicts.put({
                  ...priorConflict,
                  resolvedAt: this.now(),
                })
              }
            }
            await this.database.operationOutbox.put({
              ...operation,
              deliveryStatus: 'conflict',
              nextAttemptAt: null,
            })
            await this.database.workspaces.put({
              ...workspace,
              serverVersion: canonical.version,
              updatedAt: canonical.updatedAt,
            })
            return { status: 'paused', operationId: operation.operationId }
          }

          await this.database.operationOutbox.put({
            ...operation,
            baseVersion: canonical.version,
            baseState: workingState,
          })
          workingState = merged.state
        }

        await this.database.workspaces.put({
          ...workspace,
          serverVersion: canonical.version,
          state: WorkspaceStateSchema.parse(workingState),
          updatedAt: canonical.updatedAt,
        })
        return { status: 'ready' }
      },
    )
  }

  private async persistConflict(
    operation: OperationOutboxRecord,
    outcome: Extract<RemoteOperationOutcome, { status: 'conflict' }>,
  ): Promise<void> {
    await this.database.transaction(
      'rw',
      this.database.workspaces,
      this.database.operationOutbox,
      this.database.syncConflicts,
      async () => {
        const workspace = await this.database.workspaces.get(operation.workspaceId)
        const currentOperation = await this.database.operationOutbox.get(operation.operationId)
        if (!workspace || !currentOperation) {
          throw new Error('Operation or workspace disappeared while recording a conflict')
        }
        const conflict: SyncConflictRecord = {
          operationId: operation.operationId,
          workspaceId: operation.workspaceId,
          baseVersion: outcome.baseVersion,
          baseState: operation.baseState,
          serverVersion: outcome.currentVersion,
          serverState: null,
          localState: workspace.state,
          conflictingPaths: outcome.conflictingPaths,
          baseValues: outcome.baseValues,
          currentValues: outcome.currentValues,
          proposedValues: outcome.proposedValues,
          createdAt: this.now(),
          resolvedByOperationId: null,
          resolvedAt: null,
        }
        await this.database.syncConflicts.put(conflict)
        if (currentOperation.resolvesConflictOperationId) {
          const priorConflict = await this.database.syncConflicts.get(
            currentOperation.resolvesConflictOperationId,
          )
          if (priorConflict && priorConflict.resolvedAt === null) {
            await this.database.syncConflicts.put({
              ...priorConflict,
              resolvedAt: this.now(),
            })
          }
        }
        await this.database.operationOutbox.put({
          ...currentOperation,
          deliveryStatus: 'conflict',
          nextAttemptAt: null,
        })
        await this.database.workspaces.put({
          ...workspace,
          serverVersion: Math.max(workspace.serverVersion, outcome.currentVersion),
        })
      },
    )
  }

  private async hydrateConflictCandidate(operationId: string): Promise<void> {
    const conflict = await this.database.syncConflicts.get(operationId)
    if (!conflict || conflict.serverState !== null) {
      return
    }
    const canonical = await this.api.getWorkspaceState(conflict.workspaceId)
    if (canonical.version < conflict.serverVersion) {
      throw new WorkspaceApiTransportError('Canonical workspace response was stale.')
    }
    await this.database.transaction(
      'rw',
      this.database.workspaces,
      this.database.syncConflicts,
      async () => {
        const currentConflict = await this.database.syncConflicts.get(operationId)
        const workspace = await this.database.workspaces.get(conflict.workspaceId)
        if (!currentConflict || !workspace) {
          throw new Error('Conflict or workspace disappeared while loading the server candidate')
        }
        await this.database.syncConflicts.put({
          ...currentConflict,
          serverVersion: canonical.version,
          serverState: canonical.state,
        })
        if (canonical.version >= workspace.serverVersion) {
          await this.database.workspaces.put({
            ...workspace,
            serverVersion: canonical.version,
            updatedAt: canonical.updatedAt,
          })
        }
      },
    )
  }

  private async recordAcceptedOutcome(
    operation: OperationOutboxRecord,
    outcome: Extract<RemoteOperationOutcome, { status: 'accepted' }>,
  ): Promise<void> {
    await this.database.transaction('rw', this.database.operationOutbox, async () => {
      const current = await this.database.operationOutbox.get(operation.operationId)
      if (!current) {
        throw new Error('Accepted operation disappeared before its outcome was persisted')
      }
      await this.database.operationOutbox.put({
        ...current,
        deliveryStatus: 'accepted',
        acceptedResultVersion: outcome.resultVersion,
        acceptedResultState: outcome.resultState,
        lastErrorCode: null,
        nextAttemptAt: null,
      })
    })
  }

  private async persistAcceptedAndRebase(
    operation: OperationOutboxRecord,
    canonical: CanonicalWorkspace,
  ): Promise<void> {
    await this.database.transaction(
      'rw',
      this.database.workspaces,
      this.database.operationOutbox,
      this.database.syncConflicts,
      async () => {
        const workspace = await this.database.workspaces.get(operation.workspaceId)
        const currentOperation = await this.database.operationOutbox.get(operation.operationId)
        if (!workspace || !currentOperation) {
          throw new Error('Accepted operation or workspace disappeared before reconciliation')
        }
        if (canonical.version < workspace.serverVersion) {
          throw new WorkspaceApiTransportError('Canonical workspace response was stale.')
        }
        if (
          currentOperation.acceptedResultVersion === null ||
          currentOperation.acceptedResultVersion === undefined ||
          canonical.version < currentOperation.acceptedResultVersion
        ) {
          throw new WorkspaceApiTransportError('Canonical state does not include the accepted operation.')
        }

        await this.database.operationOutbox.put({
          ...currentOperation,
          deliveryStatus: 'acknowledged',
          nextAttemptAt: null,
          lastErrorCode: null,
        })
        if (currentOperation.resolvesConflictOperationId) {
          const conflict = await this.database.syncConflicts.get(
            currentOperation.resolvesConflictOperationId,
          )
          if (conflict) {
            await this.database.syncConflicts.put({
              ...conflict,
              resolvedAt: this.now(),
            })
          }
        }

        let workingState = canonical.state
        let preserveCachedLocalState = false
        const operations = pendingOperations(
          await this.database.operationOutbox.where('workspaceId')
            .equals(operation.workspaceId)
            .toArray(),
        )
        for (const pending of operations) {
          if (pending.deliveryStatus === 'conflict') {
            const conflict = await this.database.syncConflicts.get(pending.operationId)
            if (conflict?.resolvedAt !== null && conflict) {
              continue
            }
            preserveCachedLocalState = true
            break
          }
          if (pending.deliveryStatus !== 'queued') {
            preserveCachedLocalState = true
            break
          }
          const merged = mergeWorkspaceChanges(
            normalizeState(pending.baseState),
            normalizeState(workingState),
            normalizeChanges(pending.changes),
          )
          if (merged.kind === 'conflict') {
            const conflict: SyncConflictRecord = {
              operationId: pending.operationId,
              workspaceId: operation.workspaceId,
              baseVersion: pending.baseVersion,
              baseState: pending.baseState,
              serverVersion: canonical.version,
              serverState: canonical.state,
              localState: workspace.state,
              conflictingPaths: merged.conflict.conflictingPaths,
              baseValues: merged.conflict.baseValues,
              currentValues: merged.conflict.currentValues,
              proposedValues: merged.conflict.proposedValues,
              createdAt: this.now(),
              resolvedByOperationId: null,
              resolvedAt: null,
            }
            await this.database.syncConflicts.put(conflict)
            await this.database.operationOutbox.put({
              ...pending,
              deliveryStatus: 'conflict',
              nextAttemptAt: null,
            })
            preserveCachedLocalState = true
            break
          }

          await this.database.operationOutbox.put({
            ...pending,
            baseVersion: canonical.version,
            baseState: workingState,
          })
          workingState = merged.state
        }
        await this.database.workspaces.put({
          ...workspace,
          serverVersion: canonical.version,
          state: preserveCachedLocalState
            ? workspace.state
            : WorkspaceStateSchema.parse(workingState),
          updatedAt: canonical.updatedAt,
        })
      },
    )
  }

  private async refreshCanonicalWhenIdle(workspaceId: string): Promise<void> {
    const canonical = await this.api.getWorkspaceState(workspaceId)
    await this.database.transaction(
      'rw',
      this.database.workspaces,
      this.database.operationOutbox,
      async () => {
        const workspace = await this.database.workspaces.get(workspaceId)
        if (!workspace) {
          return
        }
        if (
          canonical.version < workspace.serverVersion ||
          (await this.database.operationOutbox
            .where('workspaceId')
            .equals(workspaceId)
            .filter((record) => record.deliveryStatus !== 'acknowledged')
            .count()) > 0
        ) {
          return
        }
        await this.database.workspaces.put({
          ...workspace,
          state: canonical.state,
          serverVersion: canonical.version,
          updatedAt: canonical.updatedAt,
        })
      },
    )
  }

  private async markSending(
    operation: OperationOutboxRecord,
  ): Promise<OperationOutboxRecord> {
    return this.database.transaction(
      'rw',
      this.database.operationOutbox,
      async () => {
        const current = await this.database.operationOutbox.get(operation.operationId)
        if (!current) {
          throw new Error('Operation disappeared before submission')
        }
        if (current.deliveryStatus !== 'queued' && current.deliveryStatus !== 'uncertain') {
          return current
        }
        const marked: OperationOutboxRecord = {
          ...current,
          deliveryStatus: 'sending',
          attemptCount: current.attemptCount + 1,
          nextAttemptAt: null,
          lastErrorCode: null,
        }
        await this.database.operationOutbox.put(marked)
        return marked
      },
    )
  }

  private async markUncertain(
    operation: OperationOutboxRecord,
    error: unknown,
  ): Promise<number> {
    const delay = Math.min(
      this.retryMaxMs,
      this.retryBaseMs * 2 ** Math.min(Math.max(operation.attemptCount - 1, 0), 30),
    )
    const retryAt = this.now() + Math.floor(delay * (0.5 + this.random()))
    const code = error instanceof WorkspaceApiError ? error.code : 'NETWORK_UNCERTAIN'
    await this.updateOperation(operation.operationId, {
      deliveryStatus: 'uncertain',
      nextAttemptAt: retryAt,
      lastErrorCode: code,
    })
    return retryAt
  }

  private async scheduleQueuedRetry(
    operation: OperationOutboxRecord,
    error: unknown,
  ): Promise<number> {
    const delay = Math.min(
      this.retryMaxMs,
      this.retryBaseMs * 2 ** Math.min(Math.max(operation.attemptCount, 0), 30),
    )
    const retryAt = this.now() + Math.floor(delay * (0.5 + this.random()))
    const code = error instanceof WorkspaceApiError ? error.code : 'NETWORK_UNAVAILABLE'
    await this.updateOperation(operation.operationId, {
      deliveryStatus: 'queued',
      nextAttemptAt: retryAt,
      lastErrorCode: code,
    })
    return retryAt
  }

  private async scheduleAcceptedReconciliation(
    operation: OperationOutboxRecord,
    error: unknown,
  ): Promise<number> {
    const delay = Math.min(
      this.retryMaxMs,
      this.retryBaseMs * 2 ** Math.min(Math.max(operation.attemptCount - 1, 0), 30),
    )
    const retryAt = this.now() + Math.floor(delay * (0.5 + this.random()))
    const code = error instanceof WorkspaceApiError ? error.code : 'CANONICAL_STATE_UNAVAILABLE'
    await this.updateOperation(operation.operationId, {
      deliveryStatus: 'accepted',
      nextAttemptAt: retryAt,
      lastErrorCode: code,
    })
    return retryAt
  }

  private async markFailed(operationId: string, code: string): Promise<void> {
    await this.updateOperation(operationId, {
      deliveryStatus: 'failed',
      nextAttemptAt: null,
      lastErrorCode: code,
    })
  }

  private async updateOperation(
    operationId: string,
    changes: Partial<
      Pick<OperationOutboxRecord, 'deliveryStatus' | 'nextAttemptAt' | 'lastErrorCode'>
    >,
  ): Promise<void> {
    await this.database.transaction('rw', this.database.operationOutbox, async () => {
      const current = await this.database.operationOutbox.get(operationId)
      if (!current) {
        throw new Error('Local operation intent was not found')
      }
      await this.database.operationOutbox.put({ ...current, ...changes })
    })
  }

  private async renewLease(workspaceId: string, ownerId: string): Promise<boolean> {
    return this.database.transaction('rw', this.database.syncLeases, async () => {
      const lease = await this.database.syncLeases.get(workspaceId)
      if (!lease || lease.ownerId !== ownerId) {
        return false
      }
      await this.database.syncLeases.put({
        ...lease,
        expiresAt: this.now() + this.leaseMs,
      })
      return true
    })
  }

  private async releaseLease(workspaceId: string, ownerId: string): Promise<void> {
    await this.database.transaction('rw', this.database.syncLeases, async () => {
      const lease = await this.database.syncLeases.get(workspaceId)
      if (lease?.ownerId === ownerId) {
        await this.database.syncLeases.delete(workspaceId)
      }
    })
  }
}
