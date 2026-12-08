import { useEffect, useState, type JSX } from 'react'
import {
  SavedContextV1Schema,
  type JsonObject,
  type WorkspaceRevision,
  type WorkspaceRevisionSummary,
} from '@restate/contracts'
import type { WorkspaceApiClient } from '../api/client.js'
import { SavedContextEditor } from './SavedContextEditor.js'
import '../styles/workspace-history.css'

interface WorkspaceHistoryPanelProps {
  api: WorkspaceApiClient
  workspaceId: string
  currentVersion: number
  currentState: JsonObject
  canRestore: boolean
  hasUnsavedChanges: boolean
  disabled?: boolean
  onRestore(state: JsonObject, version: number): Promise<void>
}

function formatTimestamp(value: string): string {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return 'Unknown date'
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date)
}

function actorLabel(value: string): string {
  if (value.length <= 28) return value
  return `${value.slice(0, 12)}…${value.slice(-8)}`
}

export function WorkspaceHistoryPanel({
  api,
  workspaceId,
  currentVersion,
  currentState,
  canRestore,
  hasUnsavedChanges,
  disabled = false,
  onRestore,
}: WorkspaceHistoryPanelProps): JSX.Element | null {
  const [revisions, setRevisions] = useState<WorkspaceRevisionSummary[]>([])
  const [nextBeforeVersion, setNextBeforeVersion] = useState<number | null>(null)
  const [selectedRevision, setSelectedRevision] = useState<WorkspaceRevision | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [isLoadingMore, setIsLoadingMore] = useState(false)
  const [previewingVersion, setPreviewingVersion] = useState<number | null>(null)
  const [isRestoring, setIsRestoring] = useState(false)
  const [confirmRestore, setConfirmRestore] = useState(false)
  const [error, setError] = useState('')

  const listRevisions = api.listWorkspaceRevisions
  const getRevision = api.getWorkspaceRevision
  const historyAvailable = typeof listRevisions === 'function' && typeof getRevision === 'function'

  useEffect(() => {
    let cancelled = false
    setIsLoading(true)
    setError('')
    setRevisions([])
    setNextBeforeVersion(null)
    setSelectedRevision(null)
    setConfirmRestore(false)

    if (!listRevisions) {
      setIsLoading(false)
      return
    }

    void listRevisions(workspaceId, { limit: 25 }).then(
      (page) => {
        if (cancelled) return
        setRevisions(page.revisions)
        setNextBeforeVersion(page.nextBeforeVersion)
      },
      (loadError: unknown) => {
        if (!cancelled) {
          setError(loadError instanceof Error ? loadError.message : 'Recovery history could not be loaded.')
        }
      },
    ).finally(() => {
      if (!cancelled) setIsLoading(false)
    })

    return () => {
      cancelled = true
    }
  }, [listRevisions, workspaceId, currentVersion])

  async function previewRevision(revision: WorkspaceRevisionSummary): Promise<void> {
    if (!getRevision) return
    setPreviewingVersion(revision.version)
    setError('')
    setConfirmRestore(false)
    try {
      const detail = await getRevision(workspaceId, revision.version)
      setSelectedRevision(detail)
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'This saved version could not be opened.')
    } finally {
      setPreviewingVersion(null)
    }
  }

  async function loadMore(): Promise<void> {
    if (!listRevisions || nextBeforeVersion === null || isLoadingMore) return
    setIsLoadingMore(true)
    setError('')
    try {
      const page = await listRevisions(workspaceId, {
        limit: 25,
        beforeVersion: nextBeforeVersion,
      })
      setRevisions((current) => {
        const existing = new Set(current.map((item) => item.version))
        return [...current, ...page.revisions.filter((item) => !existing.has(item.version))]
      })
      setNextBeforeVersion(page.nextBeforeVersion)
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'More saved versions could not be loaded.')
    } finally {
      setIsLoadingMore(false)
    }
  }

  async function restoreSelectedRevision(): Promise<void> {
    if (!selectedRevision || isRestoring) return
    const parsed = SavedContextV1Schema.safeParse(selectedRevision.state)
    if (!parsed.success) {
      setError('This saved version uses a legacy format and cannot be restored into the structured editor.')
      return
    }
    setIsRestoring(true)
    setError('')
    try {
      await onRestore(parsed.data as JsonObject, selectedRevision.version)
      setConfirmRestore(false)
    } catch (restoreError) {
      setError(restoreError instanceof Error ? restoreError.message : 'The saved version could not be restored.')
    } finally {
      setIsRestoring(false)
    }
  }

  if (!historyAvailable) return null

  const selectedContext = selectedRevision
    ? SavedContextV1Schema.safeParse(selectedRevision.state)
    : null
  const currentContextSupported = SavedContextV1Schema.safeParse(currentState).success
  const canRestoreSelected = Boolean(
    currentContextSupported &&
    selectedRevision &&
    selectedContext?.success &&
    canRestore &&
    !hasUnsavedChanges &&
    !disabled &&
    selectedRevision.version < currentVersion,
  )

  return (
    <section className="workspace-history-panel" aria-labelledby="workspace-history-title" aria-busy={isLoading || isRestoring}>
      <div className="workspace-history-heading">
        <div>
          <p className="eyebrow">RECOVERY</p>
          <h2 id="workspace-history-title">Version history</h2>
          <p>Preview earlier saved versions and restore one without deleting newer history.</p>
        </div>
        <span className="workspace-history-current">Current · v{currentVersion}</span>
      </div>

      {hasUnsavedChanges && (
        <p className="workspace-history-notice" role="status">
          Save or discard your current edits before restoring an earlier version.
        </p>
      )}
      {!canRestore && (
        <p className="workspace-history-notice" role="status">
          You can review history, but your workspace role does not allow restoring versions.
        </p>
      )}
      {!currentContextSupported && (
        <p className="workspace-history-notice" role="status">
          This workspace uses a legacy format. Its history is available to inspect, but structured restore is disabled to protect existing data.
        </p>
      )}
      {error && <p className="workspace-history-error" role="alert">{error}</p>}

      <div className="workspace-history-layout">
        <div className="workspace-history-list-wrap">
          {isLoading ? (
            <p className="workspace-history-empty">Loading saved versions…</p>
          ) : revisions.length === 0 ? (
            <p className="workspace-history-empty">No synchronized versions are available yet.</p>
          ) : (
            <ol className="workspace-history-list">
              {revisions.map((revision) => (
                <li key={revision.id}>
                  <div className={`workspace-history-row ${selectedRevision?.version === revision.version ? 'is-selected' : ''}`}>
                    <div className="workspace-history-row-copy">
                      <strong>Version {revision.version}</strong>
                      <time dateTime={revision.createdAt}>{formatTimestamp(revision.createdAt)}</time>
                      <small title={revision.actorId}>Saved by {actorLabel(revision.actorId)}</small>
                    </div>
                    <button
                      type="button"
                      className="workspace-history-preview"
                      disabled={previewingVersion !== null || disabled}
                      aria-label={`Preview version ${revision.version}`}
                      onClick={() => void previewRevision(revision)}
                    >
                      {previewingVersion === revision.version ? 'Loading…' : 'Preview'}
                    </button>
                  </div>
                </li>
              ))}
            </ol>
          )}
          {nextBeforeVersion !== null && (
            <button type="button" className="workspace-history-load-more" disabled={isLoadingMore} onClick={() => void loadMore()}>
              {isLoadingMore ? 'Loading older versions…' : 'Load older versions'}
            </button>
          )}
        </div>

        <div className="workspace-history-preview-pane" aria-live="polite">
          {!selectedRevision ? (
            <div className="workspace-history-preview-empty">
              <span aria-hidden="true">↶</span>
              <strong>Select a saved version</strong>
              <p>Preview its workspace context before deciding whether to restore it.</p>
            </div>
          ) : (
            <>
              <div className="workspace-history-preview-heading">
                <div>
                  <p className="eyebrow">SAVED SNAPSHOT</p>
                  <h3>Version {selectedRevision.version}</h3>
                  <time dateTime={selectedRevision.createdAt}>{formatTimestamp(selectedRevision.createdAt)}</time>
                </div>
                {selectedRevision.version === currentVersion && <span className="workspace-history-current">Current version</span>}
              </div>

              {selectedContext?.success ? (
                <div className="workspace-history-context-preview">
                  <SavedContextEditor context={selectedContext.data} disabled onChange={() => undefined} />
                </div>
              ) : (
                <div className="workspace-history-legacy-preview">
                  <p>This snapshot is preserved, but it is not a valid SavedContext v1 document. It is shown read-only and cannot be restored through this editor.</p>
                  <pre>{JSON.stringify(selectedRevision.state, null, 2)}</pre>
                </div>
              )}

              {!confirmRestore ? (
                <button
                  type="button"
                  className="workspace-history-restore"
                  disabled={!canRestoreSelected}
                  onClick={() => setConfirmRestore(true)}
                >
                  Restore this version
                </button>
              ) : (
                <div className="workspace-history-confirm" role="group" aria-label="Confirm version restore">
                  <p><strong>Restore version {selectedRevision.version}?</strong> ReState will save its contents as a new version. Existing newer versions will remain in history.</p>
                  <div>
                    <button type="button" disabled={isRestoring} onClick={() => void restoreSelectedRevision()}>
                      {isRestoring ? 'Restoring…' : 'Confirm restore'}
                    </button>
                    <button type="button" className="workspace-history-cancel" disabled={isRestoring} onClick={() => setConfirmRestore(false)}>
                      Cancel
                    </button>
                  </div>
                </div>
              )}
              {!canRestoreSelected && selectedRevision.version !== currentVersion && !hasUnsavedChanges && canRestore && currentContextSupported && !disabled && (
                <p className="workspace-history-help">This snapshot is not eligible for structured restore.</p>
              )}
            </>
          )}
        </div>
      </div>
      <p className="workspace-history-footnote">History contains server-synchronized revisions. Offline changes stay in your local outbox until synchronization succeeds.</p>
    </section>
  )
}
