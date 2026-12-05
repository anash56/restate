import { useCallback, useEffect, useRef, useState, type FormEvent, type JSX } from 'react'
import { useStore } from 'zustand'
import {
  WorkspaceStateSchema,
  type JsonChange,
  type JsonObject,
  type JsonValue,
} from '@restate/contracts'
import {
  cacheWorkspace,
  getCachedWorkspace,
  localDatabase,
  type ReStateDatabase,
} from './persistence/database.js'
import {
  createWorkspaceApiClient,
  type WorkspaceApiClient,
} from './api/client.js'
import { WorkspaceSyncCoordinator } from './sync/coordinator.js'
import { WorkspaceRealtimeClient } from './sync/realtime.js'
import { createWorkspaceStore } from './state/workspace-store.js'
import './App.css'

const LAST_WORKSPACE_STORAGE_KEY = 'restate:last-workspace'

interface AppProps {
  database?: ReStateDatabase
  api?: WorkspaceApiClient
  initialWorkspaceId?: string
}

function isJsonObject(value: JsonValue): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function pointerSegment(value: string): string {
  return value.replace(/~/g, '~0').replace(/\//g, '~1')
}

function diffWorkspaceState(current: JsonObject, proposed: JsonObject): JsonChange[] {
  const changes: JsonChange[] = []

  const visit = (before: JsonValue, after: JsonValue, path: string): void => {
    if (JSON.stringify(before) === JSON.stringify(after)) {
      return
    }

    if (isJsonObject(before) && isJsonObject(after)) {
      const keys = new Set([...Object.keys(before), ...Object.keys(after)])
      for (const key of keys) {
        const childPath = `${path}/${pointerSegment(key)}`
        const wasPresent = Object.prototype.hasOwnProperty.call(before, key)
        const isPresent = Object.prototype.hasOwnProperty.call(after, key)
        if (!isPresent) {
          changes.push({ op: 'remove', path: childPath })
        } else {
          const nextValue = after[key]
          if (nextValue === undefined) {
            throw new TypeError('Workspace state contains an undefined value')
          }
          if (!wasPresent) {
            changes.push({ op: 'set', path: childPath, value: nextValue })
          } else {
            const previousValue = before[key]
            if (previousValue === undefined) {
              throw new TypeError('Workspace state contains an undefined value')
            }
            visit(previousValue, nextValue, childPath)
          }
        }
      }
      return
    }

    if (!path) {
      throw new TypeError('The workspace root must remain a JSON object')
    }
    changes.push({ op: 'set', path, value: after })
  }

  visit(current, proposed, '')
  return changes
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'The workspace action failed.'
}

function getApiBaseUrl(): string {
  return (
    document.querySelector<HTMLMetaElement>('meta[name="restate-api-base-url"]')?.content ||
    'http://localhost:3000'
  )
}

function getSocketTransports(): Array<'websocket' | 'polling'> {
  const configured =
    document.querySelector<HTMLMetaElement>('meta[name="restate-socket-transports"]')?.content ||
    'websocket'
  const transports = configured
    .split(',')
    .map((transport) => transport.trim())
    .filter(Boolean)
  const parsed = transports.filter(isSocketTransport)
  if (transports.length === 0 || parsed.length !== transports.length) {
    throw new Error('Socket transports must be websocket and/or polling.')
  }
  return [...new Set(parsed)]
}

function isSocketTransport(value: string): value is 'websocket' | 'polling' {
  return value === 'websocket' || value === 'polling'
}

export function App({
  database = localDatabase,
  api: suppliedApi,
  initialWorkspaceId,
}: AppProps): JSX.Element {
  const accessTokenRef = useRef('')
  const syncInFlight = useRef(false)
  const syncRequestedAgain = useRef(false)
  const retryTimer = useRef<number | null>(null)
  const startupStarted = useRef(false)
  const stateDraftRef = useRef('')
  const workspaceStateRef = useRef<JsonObject | null>(null)
  const [services] = useState(() => {
    const api =
      suppliedApi ??
      createWorkspaceApiClient({
        baseUrl: getApiBaseUrl(),
        getAccessToken: async () => accessTokenRef.current || null,
      })
    return {
      api,
      store: createWorkspaceStore(database, new WorkspaceSyncCoordinator(database, api)),
    }
  })
  const workspace = useStore(services.store, (state) => state.workspace)
  const outbox = useStore(services.store, (state) => state.outbox)
  const conflicts = useStore(services.store, (state) => state.conflicts)
  const syncStatus = useStore(services.store, (state) => state.syncStatus)
  const lastSyncResult = useStore(services.store, (state) => state.lastSyncResult)
  const [workspaceIdInput, setWorkspaceIdInput] = useState(initialWorkspaceId ?? '')
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(null)
  const [tokenInput, setTokenInput] = useState('')
  const [hasAccessToken, setHasAccessToken] = useState(Boolean(suppliedApi))
  const [accessTokenRevision, setAccessTokenRevision] = useState(0)
  const [isOnline, setIsOnline] = useState(() => navigator.onLine)
  const [stateDraft, setStateDraft] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const workspaceState = workspace?.state

  const synchronize = useCallback(
    async function runSync(workspaceId: string): Promise<void> {
      if (!isOnline || !hasAccessToken) {
        return
      }
      if (syncInFlight.current) {
        syncRequestedAgain.current = true
        return
      }
      if (retryTimer.current !== null) {
        window.clearTimeout(retryTimer.current)
        retryTimer.current = null
      }
      syncInFlight.current = true
      try {
        const result = await services.store.getState().synchronize(workspaceId)
        if (result.status === 'failed') {
          setError(`Synchronization stopped (${result.code}). The operation remains saved locally.`)
        } else if (result.status === 'retry-scheduled') {
          setError('Synchronization was interrupted. A retry is scheduled.')
        } else {
          setError('')
        }
        if (result.status === 'retry-scheduled') {
          retryTimer.current = window.setTimeout(() => {
            retryTimer.current = null
            void runSync(workspaceId)
          }, Math.max(0, result.retryAt - Date.now()))
        }
      } catch (syncError) {
        setError(errorMessage(syncError))
      } finally {
        syncInFlight.current = false
        if (syncRequestedAgain.current) {
          syncRequestedAgain.current = false
          if (retryTimer.current === null && isOnline && hasAccessToken) {
            window.setTimeout(() => void runSync(workspaceId), 0)
          }
        }
      }
    },
    [hasAccessToken, isOnline, services.store],
  )

  useEffect(() => {
    const handleOnline = (): void => setIsOnline(true)
    const handleOffline = (): void => setIsOnline(false)
    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)
    return () => {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
    }
  }, [])

  useEffect(
    () => () => {
      if (retryTimer.current !== null) {
        window.clearTimeout(retryTimer.current)
      }
    },
    [],
  )

  useEffect(() => {
    if (startupStarted.current) {
      return
    }
    startupStarted.current = true
    const workspaceId =
      initialWorkspaceId ?? window.localStorage.getItem(LAST_WORKSPACE_STORAGE_KEY) ?? ''
    if (!workspaceId) {
      return
    }
    setWorkspaceIdInput(workspaceId)
    void (async () => {
      const cached = await getCachedWorkspace(database, workspaceId)
      if (!cached) {
        return
      }
      await services.store.getState().hydrate(workspaceId)
      setActiveWorkspaceId(workspaceId)
    })().catch((loadError: unknown) => setError(errorMessage(loadError)))
  }, [database, initialWorkspaceId, services.store])

  useEffect(() => {
    if (activeWorkspaceId) {
      void synchronize(activeWorkspaceId)
    }
  }, [activeWorkspaceId, hasAccessToken, isOnline, synchronize])

  useEffect(() => {
    if (!activeWorkspaceId || !hasAccessToken || !isOnline || suppliedApi) {
      return
    }

    let transports: Array<'websocket' | 'polling'>
    try {
      transports = getSocketTransports()
    } catch (configError) {
      setError(errorMessage(configError))
      return
    }

    const realtime = new WorkspaceRealtimeClient({
      url: getApiBaseUrl(),
      workspaceId: activeWorkspaceId,
      getAccessToken: async () => accessTokenRef.current || null,
      synchronize: () => synchronize(activeWorkspaceId),
      onError: setError,
      transports,
    })
    realtime.start()
    return () => realtime.stop()
  }, [
    accessTokenRevision,
    activeWorkspaceId,
    hasAccessToken,
    isOnline,
    suppliedApi,
    synchronize,
  ])

  useEffect(() => {
    const previousState = workspaceStateRef.current
    let hasUncommittedChanges = false
    if (previousState && stateDraftRef.current) {
      try {
        hasUncommittedChanges =
          diffWorkspaceState(
            previousState,
            WorkspaceStateSchema.parse(JSON.parse(stateDraftRef.current)),
          ).length > 0
      } catch {
        hasUncommittedChanges = true
      }
    }

    workspaceStateRef.current = workspaceState ?? null
    if (!hasUncommittedChanges) {
      const nextDraft = workspaceState ? JSON.stringify(workspaceState, null, 2) : ''
      stateDraftRef.current = nextDraft
      setStateDraft(nextDraft)
    }
  }, [workspaceState])

  async function openWorkspace(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    const workspaceId = workspaceIdInput.trim()
    setError('')
    setNotice('')
    try {
      const cached = await getCachedWorkspace(database, workspaceId)
      if (!cached) {
        if (!isOnline) {
          throw new Error('This workspace is not available offline on this device yet.')
        }
        if (!hasAccessToken) {
          throw new Error('Connect with an OIDC access token before loading this workspace.')
        }
        const canonical = await services.api.getWorkspaceState(workspaceId)
        await cacheWorkspace(database, {
          id: workspaceId,
          name: workspaceId,
          state: canonical.state,
          serverVersion: canonical.version,
          updatedAt: canonical.updatedAt,
        })
      }
      if (activeWorkspaceId !== workspaceId) {
        workspaceStateRef.current = null
        stateDraftRef.current = ''
        setStateDraft('')
      }
      await services.store.getState().hydrate(workspaceId)
      setActiveWorkspaceId(workspaceId)
      try {
        window.localStorage.setItem(LAST_WORKSPACE_STORAGE_KEY, workspaceId)
      } catch {
        setNotice('Workspace is open, but this browser cannot remember it for next startup.')
      }
    } catch (openError) {
      setError(errorMessage(openError))
    }
  }

  function connectAccessToken(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    const token = tokenInput.trim()
    if (!token && !suppliedApi) {
      setError('Enter an OIDC access token to synchronize with the API.')
      return
    }
    accessTokenRef.current = token
    setHasAccessToken(Boolean(token) || Boolean(suppliedApi))
    setAccessTokenRevision((revision) => revision + 1)
    setTokenInput('')
    setError('')
    setNotice('Access token is held in memory only.')
  }

  async function saveLocalEdit(): Promise<void> {
    if (!activeWorkspaceId || !workspace) {
      return
    }
    setError('')
    setNotice('')
    try {
      const proposed = WorkspaceStateSchema.parse(JSON.parse(stateDraft))
      const changes = diffWorkspaceState(workspace.state, proposed)
      if (changes.length === 0) {
        setNotice('There are no changes to save.')
        return
      }
      await services.store.getState().edit(activeWorkspaceId, changes)
      setNotice('Saved locally to this device.')
      if (isOnline && hasAccessToken) {
        await synchronize(activeWorkspaceId)
      }
    } catch (saveError) {
      setError(errorMessage(saveError))
    }
  }

  const unresolvedConflicts = conflicts.filter((conflict) => conflict.resolvedAt === null)
  const hasPendingOperations = outbox.some(
    (operation) => operation.deliveryStatus !== 'acknowledged',
  )
  let hasUnsavedDraft = false
  if (workspace) {
    try {
      hasUnsavedDraft =
        diffWorkspaceState(
          workspace.state,
          WorkspaceStateSchema.parse(JSON.parse(stateDraft)),
        ).length > 0
    } catch {
      hasUnsavedDraft = true
    }
  }
  const statusLabel = unresolvedConflicts.length > 0
    ? 'Conflict'
    : !isOnline
      ? 'Offline'
      : hasUnsavedDraft
        ? 'Unsaved edits'
        : syncStatus === 'syncing'
          ? 'Syncing'
          : hasPendingOperations || syncStatus === 'failed' || syncStatus === 'paused'
            ? 'Saved locally'
            : lastSyncResult?.status === 'complete'
              ? 'Synced'
              : 'Saved locally'

  return (
    <main className="app">
      <header className="app-header">
        <div>
          <p className="eyebrow">Offline-first workspace recovery</p>
          <h1>ReState</h1>
          <p>Changes are saved on this device before synchronization.</p>
        </div>
        <p
          className={`sync-status sync-status--${statusLabel.toLowerCase().replace(/\s+/g, '-')}`}
          role="status"
          aria-live="polite"
        >
          <span className="status-dot" aria-hidden="true" />
          {statusLabel}
        </p>
      </header>

      <section className="connection-panel" aria-label="Workspace connection">
        <form className="workspace-form" onSubmit={(event) => void openWorkspace(event)}>
          <label htmlFor="workspace-id">Workspace ID</label>
          <div className="form-row">
            <input
              id="workspace-id"
              value={workspaceIdInput}
              onChange={(event) => setWorkspaceIdInput(event.target.value)}
              placeholder="Paste an existing workspace ID"
              autoComplete="off"
            />
            <button type="submit">Open workspace</button>
          </div>
        </form>

        <form className="token-form" onSubmit={connectAccessToken}>
          <label htmlFor="access-token">OIDC access token</label>
          <div className="form-row">
            <input
              id="access-token"
              type="password"
              value={tokenInput}
              onChange={(event) => setTokenInput(event.target.value)}
              placeholder={hasAccessToken ? 'Connected for this session' : 'Token is not stored'}
              autoComplete="off"
            />
            <button type="submit" className="button-secondary">
              Connect
            </button>
          </div>
          <p className="field-note">The token remains in memory and is not written to IndexedDB.</p>
        </form>
      </section>

      {error && <p className="message message--error" role="alert">{error}</p>}
      {notice && <p className="message" role="status">{notice}</p>}

      {workspace ? (
        <section className="workspace-panel" aria-labelledby="workspace-title">
          <div className="workspace-heading">
            <div>
              <p className="eyebrow">Version {workspace.serverVersion}</p>
              <h2 id="workspace-title">{workspace.name}</h2>
            </div>
            <span className="pending-count">
              {outbox.filter((operation) => operation.deliveryStatus !== 'acknowledged').length}{' '}
              pending
            </span>
          </div>
          {!isOnline && (
            <p className="offline-note">
              Offline. Your edits are stored locally and will sync when connectivity returns.
            </p>
          )}
          {isOnline && !hasAccessToken && (
            <p className="offline-note">
              Connect with an OIDC access token to synchronize this workspace.
            </p>
          )}

          <label className="state-label" htmlFor="workspace-state">
            Workspace state (JSON)
          </label>
          <textarea
            id="workspace-state"
            value={stateDraft}
            onChange={(event) => {
              stateDraftRef.current = event.target.value
              setStateDraft(event.target.value)
            }}
            spellCheck={false}
            rows={14}
          />
          {hasUnsavedDraft && (
            <p className="field-note">These editor changes are not saved yet.</p>
          )}
          <div className="editor-actions">
            <button type="button" onClick={() => void saveLocalEdit()}>
              Save locally
            </button>
            <button
              type="button"
              className="button-secondary"
              onClick={() => activeWorkspaceId && void synchronize(activeWorkspaceId)}
              disabled={!activeWorkspaceId || !isOnline || !hasAccessToken}
            >
              Sync now
            </button>
          </div>
        </section>
      ) : (
        <section className="empty-state">
          <h2>Open a workspace</h2>
          <p>
            Open a workspace already cached on this device, or connect and enter its ID to load
            its current state.
          </p>
        </section>
      )}

      {unresolvedConflicts.map((conflict) => (
        <section
          className="conflict-panel"
          key={conflict.operationId}
          aria-labelledby={`conflict-${conflict.operationId}`}
          role="alert"
        >
          <p className="eyebrow">Synchronization paused</p>
          <h2 id={`conflict-${conflict.operationId}`}>Conflict needs your attention</h2>
          <p>
            Neither version was selected or overwritten. Resolve these changes explicitly before
            continuing synchronization.
          </p>
          <h3>Conflicting paths</h3>
          <ul>
            {conflict.conflictingPaths.map((path) => <li key={path}><code>{path}</code></li>)}
          </ul>
          <div className="candidate-grid">
            <div>
              <h3>Server candidate (v{conflict.serverVersion})</h3>
              <pre>{JSON.stringify(conflict.serverState, null, 2)}</pre>
            </div>
            <div>
              <h3>Local candidate</h3>
              <pre>{JSON.stringify(conflict.localState, null, 2)}</pre>
            </div>
          </div>
        </section>
      ))}
    </main>
  )
}

export default App
