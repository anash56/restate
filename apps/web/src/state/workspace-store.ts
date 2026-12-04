import { create } from 'zustand'
import type { JsonChange } from '@restate/contracts'
import {
  captureWorkspaceEdit,
  getCachedWorkspace,
  listWorkspaceOperations,
  type OperationOutboxRecord,
  type ReStateDatabase,
  type SyncConflictRecord,
  type WorkspaceCacheRecord,
} from '../persistence/database.js'
import {
  WorkspaceSyncCoordinator,
  type WorkspaceSyncResult,
} from '../sync/coordinator.js'

export interface WorkspaceClientState {
  workspace: WorkspaceCacheRecord | null
  outbox: OperationOutboxRecord[]
  conflicts: SyncConflictRecord[]
  syncStatus: 'idle' | 'syncing' | 'paused' | 'failed'
  lastSyncResult: WorkspaceSyncResult | null
  hydrate(workspaceId: string): Promise<void>
  edit(workspaceId: string, changes: JsonChange[]): Promise<OperationOutboxRecord>
  synchronize(workspaceId: string): Promise<WorkspaceSyncResult>
}

export function createWorkspaceStore(
  database: ReStateDatabase,
  coordinator: WorkspaceSyncCoordinator,
) {
  return create<WorkspaceClientState>((set) => ({
    workspace: null,
    outbox: [],
    conflicts: [],
    syncStatus: 'idle',
    lastSyncResult: null,

    async hydrate(workspaceId) {
      const [workspace, outbox, conflicts] = await Promise.all([
        getCachedWorkspace(database, workspaceId),
        listWorkspaceOperations(database, workspaceId),
        database.syncConflicts.where('workspaceId').equals(workspaceId).toArray(),
      ])
      set({
        workspace: workspace ?? null,
        outbox,
        conflicts,
        syncStatus: conflicts.some((conflict) => conflict.resolvedAt === null) ? 'paused' : 'idle',
      })
    },

    async edit(workspaceId, changes) {
      const result = await captureWorkspaceEdit(database, workspaceId, changes)
      const [workspace, outbox] = await Promise.all([
        getCachedWorkspace(database, workspaceId),
        listWorkspaceOperations(database, workspaceId),
      ])
      set({ workspace: workspace ?? null, outbox })
      return result.operation
    },

    async synchronize(workspaceId) {
      set({ syncStatus: 'syncing' })
      try {
        const result = await coordinator.syncWorkspace(workspaceId)
        const [workspace, outbox, conflicts] = await Promise.all([
          getCachedWorkspace(database, workspaceId),
          listWorkspaceOperations(database, workspaceId),
          database.syncConflicts.where('workspaceId').equals(workspaceId).toArray(),
        ])
        const paused =
          result.status === 'paused' ||
          result.status === 'failed' ||
          result.status === 'retry-scheduled' ||
          result.status === 'locked' ||
          conflicts.some((conflict) => conflict.resolvedAt === null)
        set({
          workspace: workspace ?? null,
          outbox,
          conflicts,
          syncStatus: paused ? 'paused' : 'idle',
          lastSyncResult: result,
        })
        return result
      } catch (error) {
        set({ syncStatus: 'failed' })
        throw error
      }
    },
  }))
}
