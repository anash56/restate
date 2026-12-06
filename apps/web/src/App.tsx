import { useCallback, useEffect, useRef, useState, type FormEvent, type JSX } from 'react'
import { useStore } from 'zustand'
import {
  WorkspaceStateSchema,
  type JsonChange,
  type JsonObject,
  type JsonValue,
  type WorkspaceMetadata,
  type YjsChangedEvent,
  type YjsDocumentMetadata,
} from '@restate/contracts'
import {
  cacheYjsDocuments,
  cacheWorkspace,
  getCachedWorkspace,
  listCachedYjsDocuments,
  localDatabase,
  type ReStateDatabase,
  type SyncConflictRecord,
  type OperationOutboxRecord,
} from './persistence/database.js'
import {
  createWorkspaceApiClient,
  type WorkspaceApiClient,
} from './api/client.js'
import { WorkspaceSyncCoordinator } from './sync/coordinator.js'
import { WorkspaceRealtimeClient } from './sync/realtime.js'
import { summarizeSyncDiagnostics } from './sync/diagnostics.js'
import { YjsDocumentSession } from './sync/yjs-document.js'
import { OidcBrowserClient } from './auth/oidc.js'
import { createWorkspaceStore } from './state/workspace-store.js'
import './App.css'

const LAST_WORKSPACE_STORAGE_KEY = 'restate:last-workspace'
const LAST_YJS_DOCUMENT_STORAGE_PREFIX = 'restate:last-yjs-document:'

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
  const configured = getMetaValue('restate-api-base-url')
  return configured && !configured.startsWith('%VITE_')
    ? configured
    : 'http://localhost:3000'
}

function getMetaValue(name: string): string {
  const content =
    document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content ?? ''
  return content.startsWith('%VITE_') && content.endsWith('%') ? '' : content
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
  const yjsSessionRef = useRef<YjsDocumentSession | null>(null)
  const redirectCompletionRef = useRef<Promise<string | null> | null>(null)
  const [oidcClient] = useState(
    () =>
      new OidcBrowserClient({
        issuer: getMetaValue('restate-oidc-issuer'),
        clientId: getMetaValue('restate-oidc-client-id'),
        ...(getMetaValue('restate-oidc-resource')
          ? { resource: getMetaValue('restate-oidc-resource') }
          : {}),
        ...(getMetaValue('restate-oidc-scopes')
          ? { scopes: getMetaValue('restate-oidc-scopes') }
          : {}),
      }),
  )
  const [services] = useState(() => {
    const api =
      suppliedApi ??
      createWorkspaceApiClient({
        baseUrl: getApiBaseUrl(),
        getAccessToken: async () => accessTokenRef.current || null,
      })
    const coordinator = new WorkspaceSyncCoordinator(database, api)
    return {
      api,
      coordinator,
      store: createWorkspaceStore(database, coordinator),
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
  const [workspaceNameInput, setWorkspaceNameInput] = useState('')
  const [documentNameInput, setDocumentNameInput] = useState('')
  const [workspaces, setWorkspaces] = useState<WorkspaceMetadata[]>([])
  const [yjsDocuments, setYjsDocuments] = useState<YjsDocumentMetadata[]>([])
  const [activeYjsDocumentId, setActiveYjsDocumentId] = useState<string | null>(null)
  const [yjsSession, setYjsSession] = useState<YjsDocumentSession | null>(null)
  const [yjsTextDraft, setYjsTextDraft] = useState('')
  const [isYjsSaving, setIsYjsSaving] = useState(false)
  const [yjsPersistenceError, setYjsPersistenceError] = useState('')
  const [conflictDrafts, setConflictDrafts] = useState<Record<string, string>>({})
  const [resolvingConflictId, setResolvingConflictId] = useState<string | null>(null)
  const [refreshingConflictId, setRefreshingConflictId] = useState<string | null>(null)
  const [retryingOperationId, setRetryingOperationId] = useState<string | null>(null)
  const [userId, setUserId] = useState('')
  const [isSigningIn, setIsSigningIn] = useState(false)
  const [isOpeningWorkspace, setIsOpeningWorkspace] = useState(false)
  const [isCreatingWorkspace, setIsCreatingWorkspace] = useState(false)
  const [isCreatingDocument, setIsCreatingDocument] = useState(false)
  const [isSavingState, setIsSavingState] = useState(false)
  const [hasAccessToken, setHasAccessToken] = useState(Boolean(suppliedApi))
  const [accessTokenRevision, setAccessTokenRevision] = useState(0)
  const [isOnline, setIsOnline] = useState(() => navigator.onLine)
  const [stateDraft, setStateDraft] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const workspaceState = workspace?.state

  const installAccessToken = useCallback(async (token: string): Promise<void> => {
    const previousToken = accessTokenRef.current
    accessTokenRef.current = token
    try {
      const identity = await services.api.getIdentity()
      const nextWorkspaces = await services.api.listWorkspaces()
      setWorkspaces(nextWorkspaces)
      setUserId(identity.userId)
      setHasAccessToken(true)
      setAccessTokenRevision((revision) => revision + 1)
    } catch (installError) {
      accessTokenRef.current = previousToken
      setHasAccessToken(Boolean(previousToken) || Boolean(suppliedApi))
      throw installError
    }
  }, [services.api, suppliedApi])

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

  const refreshWorkspaces = useCallback(async () => {
    if (!isOnline || !hasAccessToken) {
      return
    }
    try {
      setWorkspaces(await services.api.listWorkspaces())
    } catch (workspaceError) {
      setError(errorMessage(workspaceError))
    }
  }, [hasAccessToken, isOnline, services.api])

  const reconcileActiveYjsDocument = useCallback(async () => {
    const session = yjsSessionRef.current
    if (session) {
      await session.synchronize()
    }
  }, [])

  const handleYjsChanged = useCallback(
    async (event: YjsChangedEvent) => {
      const session = yjsSessionRef.current
      if (event.workspaceId === activeWorkspaceId && event.documentId === session?.id) {
        await session.synchronize()
      }
    },
    [activeWorkspaceId],
  )

  useEffect(() => {
    void refreshWorkspaces()
  }, [accessTokenRevision, refreshWorkspaces])

  useEffect(() => {
  let cancelled = false

  if (!redirectCompletionRef.current) {
    redirectCompletionRef.current = oidcClient.completeRedirect()
  }

  void redirectCompletionRef.current.then(
    (token) => {
      if (token && !cancelled) {
        setIsSigningIn(true)

        void installAccessToken(token)
          .catch((authError: unknown) => setError(errorMessage(authError)))
          .finally(() => setIsSigningIn(false))
      }
    },
    (authError: unknown) => {
      if (!cancelled) {
        setError(errorMessage(authError))
      }
    },
  )

  return () => {
    cancelled = true
  }
}, [installAccessToken, oidcClient])

  useEffect(() => {
    if (!activeWorkspaceId) {
      setYjsDocuments([])
      return
    }
    let cancelled = false
    void (async () => {
      const cachedDocuments = await listCachedYjsDocuments(database, activeWorkspaceId)
      if (!cancelled) {
        setYjsDocuments(cachedDocuments)
        const lastDocumentId = getLastYjsDocumentId(activeWorkspaceId)
        if (lastDocumentId && cachedDocuments.some(({ id }) => id === lastDocumentId)) {
          setActiveYjsDocumentId(lastDocumentId)
        }
      }
      if (isOnline && hasAccessToken) {
        const remoteDocuments = await services.api.listYjsDocuments(activeWorkspaceId)
        await cacheYjsDocuments(database, remoteDocuments)
        if (!cancelled) {
          setYjsDocuments(remoteDocuments)
          const lastDocumentId = getLastYjsDocumentId(activeWorkspaceId)
          if (lastDocumentId && remoteDocuments.some(({ id }) => id === lastDocumentId)) {
            setActiveYjsDocumentId(lastDocumentId)
          }
        }
      }
    })().catch((loadError: unknown) => {
      if (!cancelled) {
        setError(errorMessage(loadError))
      }
    })
    return () => {
      cancelled = true
    }
  }, [
    accessTokenRevision,
    activeWorkspaceId,
    database,
    hasAccessToken,
    isOnline,
    services.api,
  ])

  useEffect(() => {
    if (!activeWorkspaceId || !activeYjsDocumentId) {
      yjsSessionRef.current = null
      setYjsSession(null)
      setYjsTextDraft('')
      setIsYjsSaving(false)
      return
    }
    let cancelled = false
    let openedSession: YjsDocumentSession | undefined
    void YjsDocumentSession.open({
      database,
      api: services.api,
      workspaceId: activeWorkspaceId,
      documentId: activeYjsDocumentId,
      onPersistenceChange: (saving, persistenceError) => {
        if (!cancelled) {
          setIsYjsSaving(saving)
          if (persistenceError) {
            setYjsPersistenceError(persistenceError.message)
            setError(`Collaborative edit is not saved locally: ${persistenceError.message}`)
          } else if (!saving) {
            setYjsPersistenceError('')
          }
        }
      },
    }).then((session) => {
      openedSession = session
      if (cancelled) {
        void session.close()
        return
      }
      yjsSessionRef.current = session
      setYjsSession(session)
      setYjsTextDraft(session.text.toString())
      return session.subscribeText(setYjsTextDraft)
    }).catch((sessionError: unknown) => {
      if (!cancelled) {
        setError(errorMessage(sessionError))
      }
    })
    return () => {
      cancelled = true
      if (openedSession) {
        if (yjsSessionRef.current === openedSession) {
          yjsSessionRef.current = null
        }
        void openedSession.close()
      }
    }
  }, [activeWorkspaceId, activeYjsDocumentId, database, services.api])

  useEffect(() => {
    if (!yjsSession || !activeWorkspaceId || !hasAccessToken || !isOnline) {
      return
    }
    void yjsSession.synchronize().then(
      (latestSequence) => {
        setYjsDocuments((documents) =>
          documents.map((document) =>
            document.id === yjsSession.id
              ? { ...document, latestSequence }
              : document,
          ),
        )
      },
      (syncError: unknown) => setError(errorMessage(syncError)),
    )
  }, [
    accessTokenRevision,
    activeWorkspaceId,
    hasAccessToken,
    isOnline,
    yjsSession,
  ])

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
      onYjsChanged: handleYjsChanged,
      onJoined: reconcileActiveYjsDocument,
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
    handleYjsChanged,
    reconcileActiveYjsDocument,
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

  async function openWorkspaceById(workspaceId: string): Promise<void> {
    const requestedWorkspaceId = workspaceId.trim()
    if (!requestedWorkspaceId) {
      setError('Enter a workspace ID.')
      return
    }
    setIsOpeningWorkspace(true)
    setError('')
    setNotice('')
    try {
      const cached = await getCachedWorkspace(database, requestedWorkspaceId)
      if (!cached) {
        if (!isOnline) {
          throw new Error('This workspace is not available offline on this device yet.')
        }
        if (!hasAccessToken) {
          throw new Error('Connect with an OIDC access token before loading this workspace.')
        }
        const canonical = await services.api.getWorkspaceState(requestedWorkspaceId)
        await cacheWorkspace(database, {
          id: requestedWorkspaceId,
          name: requestedWorkspaceId,
          state: canonical.state,
          serverVersion: canonical.version,
          updatedAt: canonical.updatedAt,
        })
      }
      if (activeWorkspaceId !== requestedWorkspaceId) {
        workspaceStateRef.current = null
        stateDraftRef.current = ''
        setStateDraft('')
        setActiveYjsDocumentId(null)
      }
      await services.store.getState().hydrate(requestedWorkspaceId)
      setActiveWorkspaceId(requestedWorkspaceId)
      setWorkspaceIdInput(requestedWorkspaceId)
      try {
        window.localStorage.setItem(LAST_WORKSPACE_STORAGE_KEY, requestedWorkspaceId)
      } catch {
        setNotice('Workspace is open, but this browser cannot remember it for next startup.')
      }
    } catch (openError) {
      setError(errorMessage(openError))
    } finally {
      setIsOpeningWorkspace(false)
    }
  }

  async function openWorkspace(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    await openWorkspaceById(workspaceIdInput.trim())
  }

  function getLastYjsDocumentId(workspaceId: string): string | null {
    try {
      return window.localStorage.getItem(`${LAST_YJS_DOCUMENT_STORAGE_PREFIX}${workspaceId}`)
    } catch {
      return null
    }
  }

  function selectYjsDocument(documentId: string): void {
    setActiveYjsDocumentId(documentId)
    if (!activeWorkspaceId) {
      return
    }
    try {
      window.localStorage.setItem(
        `${LAST_YJS_DOCUMENT_STORAGE_PREFIX}${activeWorkspaceId}`,
        documentId,
      )
    } catch {
      setNotice('The document is open, but this browser cannot remember it for next startup.')
    }
  }

  async function createWorkspace(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    const workspaceName = workspaceNameInput.trim()
    if (!workspaceName) {
      setError('Enter a workspace name.')
      return
    }
    if (!isOnline || !hasAccessToken) {
      setError('Connect to the API while online before creating a workspace.')
      return
    }
    setIsCreatingWorkspace(true)
    setError('')
    setNotice('')
    try {
      const created = await services.api.createWorkspace(workspaceName, {})
      await cacheWorkspace(database, {
        id: created.id,
        name: created.name,
        state: created.state,
        serverVersion: created.version,
        updatedAt: created.updatedAt,
      })
      setWorkspaceNameInput('')
      await openWorkspaceById(created.id)
      setWorkspaces(await services.api.listWorkspaces())
    } catch (createError) {
      setError(errorMessage(createError))
    } finally {
      setIsCreatingWorkspace(false)
    }
  }

  async function createYjsDocument(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    const documentName = documentNameInput.trim()
    if (!documentName) {
      setError('Enter a document name.')
      return
    }
    if (!activeWorkspaceId || !isOnline || !hasAccessToken) {
      setError('Connect to the API while online before creating a collaborative document.')
      return
    }
    setIsCreatingDocument(true)
    setError('')
    setNotice('')
    try {
      const document = await services.api.createYjsDocument(
        activeWorkspaceId,
        documentName,
      )
      await cacheYjsDocuments(database, [document])
      setYjsDocuments((documents) => [...documents, document])
      setDocumentNameInput('')
      selectYjsDocument(document.id)
    } catch (createError) {
      setError(errorMessage(createError))
    } finally {
      setIsCreatingDocument(false)
    }
  }

  async function connectAccessToken(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    const token = tokenInput.trim()
    if (!token && !suppliedApi) {
      setError('Enter an OIDC access token to synchronize with the API.')
      return
    }
    if (!token && suppliedApi) {
      setHasAccessToken(true)
      setAccessTokenRevision((revision) => revision + 1)
      setError('')
      return
    }
    try {
      await installAccessToken(token)
      setTokenInput('')
      setError('')
      setNotice('Signed in for this session. The access token is held in memory only.')
    } catch (authenticationError) {
      setError(errorMessage(authenticationError))
    }
  }

  async function beginOidcSignIn(): Promise<void> {
    setIsSigningIn(true)
    setError('')
    try {
      await oidcClient.beginSignIn()
    } catch (signInError) {
      setIsSigningIn(false)
      setError(errorMessage(signInError))
    }
  }

  function disconnect(): void {
    accessTokenRef.current = ''
    setHasAccessToken(false)
    setAccessTokenRevision((revision) => revision + 1)
    setWorkspaces([])
    setUserId('')
    setNotice('Signed out. Workspace and document edits remain saved on this device.')
  }

  async function saveLocalEdit(): Promise<void> {
    if (!activeWorkspaceId || !workspace || isSavingState) {
      return
    }
    setIsSavingState(true)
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
    } finally {
      setIsSavingState(false)
    }
  }

  async function resolveWorkspaceConflict(conflict: SyncConflictRecord): Promise<void> {
    if (!isOnline || !hasAccessToken) {
      setError('Connect to the API while online before resolving a workspace conflict.')
      return
    }
    if (!conflict.serverState) {
      setError('The current server candidate is not available yet. Synchronize and try again.')
      return
    }

    const draft = conflictDrafts[conflict.operationId] ??
      JSON.stringify(conflict.localState, null, 2)
    let proposedState: JsonObject
    try {
      proposedState = WorkspaceStateSchema.parse(JSON.parse(draft))
    } catch (validationError) {
      setError(`The merged workspace JSON is invalid: ${errorMessage(validationError)}`)
      return
    }

    const changes = diffWorkspaceState(conflict.serverState, proposedState)
    if (changes.length === 0) {
      setError('The merged JSON is identical to the server candidate. Make at least one change before submitting a resolution.')
      return
    }

    setResolvingConflictId(conflict.operationId)
    setError('')
    setNotice('')
    try {
      const result = await services.coordinator.resolveConflict(
        conflict.operationId,
        changes,
        undefined,
        conflict.serverVersion,
      )
      await services.store.getState().hydrate(conflict.workspaceId)
      setConflictDrafts((current) => {
        const next = { ...current }
        delete next[conflict.operationId]
        return next
      })

      if (result.status === 'complete') {
        setNotice('Conflict resolved. The merged workspace is synchronized.')
      } else if (result.status === 'paused') {
        setNotice('Your resolution was saved, but another conflict needs attention.')
      } else if (result.status === 'retry-scheduled') {
        setNotice('Your resolution was saved locally. Synchronization will retry automatically.')
      } else if (result.status === 'failed') {
        setError(`The resolution is saved locally, but synchronization stopped (${result.code}).`)
      } else {
        setNotice('Your resolution was saved locally. Synchronization will continue when the workspace is available.')
      }
    } catch (resolutionError) {
      setError(errorMessage(resolutionError))
    } finally {
      setResolvingConflictId(null)
    }
  }

  async function refreshWorkspaceConflict(conflict: SyncConflictRecord): Promise<void> {
    if (!isOnline || !hasAccessToken) {
      setError('Connect to the API while online before refreshing a workspace conflict.')
      return
    }
    if (resolvingConflictId !== null || refreshingConflictId !== null) {
      return
    }

    setRefreshingConflictId(conflict.operationId)
    setError('')
    setNotice('')
    try {
      await services.coordinator.refreshConflictCandidate(conflict.operationId)
      await services.store.getState().hydrate(conflict.workspaceId)
      setNotice('Latest server candidate loaded. Review it before submitting your resolution.')
    } catch (refreshError) {
      setError(errorMessage(refreshError))
    } finally {
      setRefreshingConflictId(null)
    }
  }

  async function retryFailedWorkspaceOperation(operation: OperationOutboxRecord): Promise<void> {
    if (!isOnline || !hasAccessToken) {
      setError('Connect to the API while online before retrying a failed operation.')
      return
    }
    if (retryingOperationId !== null || resolvingConflictId !== null || refreshingConflictId !== null) {
      return
    }

    setRetryingOperationId(operation.operationId)
    setError('')
    setNotice('')
    try {
      const result = await services.coordinator.retryFailedOperation(operation.operationId)
      await services.store.getState().hydrate(operation.workspaceId)

      if (result.status === 'complete') {
        setNotice('The saved operation was recovered and synchronized.')
      } else if (result.status === 'paused') {
        setNotice('The operation was retried. Another workspace conflict needs your attention.')
      } else if (result.status === 'retry-scheduled') {
        setNotice('The operation remains saved locally. ReState scheduled another retry.')
      } else if (result.status === 'failed') {
        setError(`The operation is still blocked (${result.code}). Review the error before retrying again.`)
      } else {
        setNotice('Another synchronization run is active. The operation remains saved locally.')
      }
    } catch (retryError) {
      setError(errorMessage(retryError))
      await services.store.getState().hydrate(operation.workspaceId).catch(() => undefined)
    } finally {
      setRetryingOperationId(null)
    }
  }

  const unresolvedConflicts = conflicts.filter((conflict) => conflict.resolvedAt === null)
  const failedOperations = outbox.filter((operation) => operation.deliveryStatus === 'failed')
  const hasPendingOperations = outbox.some(
    (operation) => operation.deliveryStatus !== 'acknowledged',
  )
  const syncDiagnostics = summarizeSyncDiagnostics(outbox, conflicts)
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
  const statusLabel = !hasAccessToken && !workspace
    ? 'Not connected'
    : unresolvedConflicts.length > 0
    ? 'Conflict'
    : failedOperations.length > 0
      ? 'Action required'
      : !isOnline
      ? 'Offline'
      : hasUnsavedDraft
        ? 'Unsaved edits'
        : isYjsSaving
          ? 'Saving locally'
        : syncStatus === 'syncing'
          ? 'Syncing'
          : hasPendingOperations || syncStatus === 'failed' || syncStatus === 'paused'
            ? 'Saved locally'
            : lastSyncResult?.status === 'complete'
              ? 'Synced'
              : 'Saved locally'

  return (
    <main className="app">
      <a
        className="skip-link"
        href={workspace ? '#workspace-state-section' : hasAccessToken ? '#workspace-directory' : '#welcome-title'}
      >
        Skip to main content
      </a>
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
          aria-atomic="true"
        >
          <span className="status-dot" aria-hidden="true" />
          {statusLabel}
        </p>
      </header>

      {!hasAccessToken ? (
        <section className="welcome-hero" aria-labelledby="welcome-title">
          <div className="welcome-copy">
            <p className="eyebrow">YOUR WORKSPACE, WITHOUT THE RESET</p>
            <h2 id="welcome-title">Pick up right where you left off.</h2>
            <p className="welcome-description">
              ReState keeps your captured workspace changes safe on this device and brings them
              back into sync when you reconnect.
            </p>
            <div className="welcome-points">
              <div><span aria-hidden="true">01</span><p><strong>Work uninterrupted</strong><small>Keep editing when your connection drops.</small></p></div>
              <div><span aria-hidden="true">02</span><p><strong>Recover with confidence</strong><small>Your local changes are saved before sync.</small></p></div>
              <div><span aria-hidden="true">03</span><p><strong>Continue across devices</strong><small>Reconnect and reconcile with your workspace.</small></p></div>
            </div>
          </div>
          <div className="welcome-auth-card">
            <div className="welcome-symbol" aria-hidden="true">R</div>
            <p className="eyebrow">WELCOME TO RESTATE</p>
            <h2>Sign in to your workspace</h2>
            <p className="welcome-auth-description">
              Use your account to view existing workspaces or create a new one.
            </p>
            {oidcClient.isConfigured ? (
              <button
                type="button"
                className="welcome-sign-in"
                onClick={() => void beginOidcSignIn()}
                disabled={isSigningIn}
                aria-busy={isSigningIn}
              >
                {isSigningIn ? 'Connecting to Auth0â€¦' : 'Continue with Auth0'}
                <span aria-hidden="true">â†’</span>
              </button>
            ) : (
              <p className="message message--error" role="alert">
                Sign-in is not configured for this deployment.
              </p>
            )}
            <p className="welcome-security-note">
              Secure sign-in. Your access token stays in memory and is not saved to this device.
            </p>
            {(window.location.hostname === 'localhost' ||
              window.location.hostname === '127.0.0.1') && (
              <details className="developer-connect">
                <summary>Developer access token</summary>
                <form className="token-form" onSubmit={(event) => void connectAccessToken(event)}>
                  <label htmlFor="access-token">OIDC access token</label>
                  <div className="form-row">
                    <input
                      id="access-token"
                      type="password"
                      value={tokenInput}
                      onChange={(event) => setTokenInput(event.target.value)}
                      placeholder="Paste a development token"
                      autoComplete="off"
                    />
                    <button type="submit" className="button-secondary">Connect</button>
                  </div>
                </form>
              </details>
            )}
          </div>
        </section>
      ) : (
        <section className="connection-panel signed-in-panel" aria-label="Workspace connection">
          <div className="account-summary">
            <div className="account-avatar" aria-hidden="true">{userId ? userId.slice(0, 1).toUpperCase() : 'âœ“'}</div>
            <div>
              <p className="eyebrow">ACCOUNT CONNECTED</p>
              <h2>Welcome back</h2>
              <p className="account-identity">{userId || 'Your account is connected'}</p>
            </div>
          </div>
          <div className="account-actions">
            <span className="connection-indicator"><span aria-hidden="true" />{isOnline ? 'Online' : 'Offline'}</span>
            <button type="button" className="button-secondary" onClick={disconnect}>Sign out</button>
          </div>
          <details className="join-workspace">
            <summary>Open an existing workspace by ID</summary>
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
                <button
                  type="submit"
                  disabled={isOpeningWorkspace || !workspaceIdInput.trim()}
                  aria-busy={isOpeningWorkspace}
                >
                  {isOpeningWorkspace ? 'Opening workspace...' : 'Open workspace'}
                </button>
              </div>
            </form>
          </details>
        </section>
      )}

      {hasAccessToken && (
        <section
          id="workspace-directory"
          className="workspace-directory"
          aria-label="Your workspaces"
          aria-busy={isOpeningWorkspace || isCreatingWorkspace}
        >
          <div className="workspace-heading">
            <div>
              <p className="eyebrow">Signed in{userId ? ` as ${userId}` : ''}</p>
              <h2>Your workspaces</h2>
              <p className="dashboard-subtitle">Everything you are working on, in one place.</p>
            </div>
          </div>
          {workspaces.length > 0 ? (
            <ul className="workspace-list">
              {workspaces.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    className="workspace-choice"
                    disabled={isOpeningWorkspace}
                    aria-busy={isOpeningWorkspace}
                    onClick={() => void openWorkspaceById(item.id)}
                  >
                    <span>{item.name}</span>
                    <span className="field-note">{item.role} Â· v{item.version}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="field-note">No workspaces are available for this account yet.</p>
          )}
          <form className="create-workspace-form" onSubmit={(event) => void createWorkspace(event)}>
            <label htmlFor="workspace-name">Create a workspace</label>
            <div className="form-row">
              <input
                id="workspace-name"
                value={workspaceNameInput}
                onChange={(event) => setWorkspaceNameInput(event.target.value)}
                maxLength={120}
                placeholder="e.g. Product launch, Research notesâ€¦"
              />
              <button
                type="submit"
                disabled={!isOnline || !workspaceNameInput.trim() || isCreatingWorkspace}
                aria-busy={isCreatingWorkspace}
              >
                {isCreatingWorkspace ? 'Creating workspace...' : 'Create'}
              </button>
            </div>
          </form>
        </section>
      )}

      {error && <p className="message message--error" role="alert" aria-atomic="true">{error}</p>}
      {notice && <p className="message" role="status" aria-live="polite" aria-atomic="true">{notice}</p>}

      {workspace && (
        <nav className="workspace-section-nav" aria-label="Workspace sections">
          <div className="workspace-nav-context">
            <span className="workspace-nav-kicker">CURRENT WORKSPACE</span>
            <strong title={workspace.name}>{workspace.name}</strong>
            <span className="workspace-nav-version">Version {workspace.serverVersion}</span>
          </div>
          <div className="workspace-nav-links">
            <a href={hasAccessToken ? '#workspace-directory' : '#workspace-state-section'}>Workspaces</a>
            <a href="#workspace-state-section">State</a>
            <a href="#workspace-documents-section">Documents</a>
            <a
              href={
                failedOperations.length > 0
                  ? '#workspace-failures-section'
                  : unresolvedConflicts.length > 0
                    ? '#workspace-conflicts-section'
                    : '#workspace-advanced-section'
              }
            >
              Recovery
            </a>
            <a href="#workspace-advanced-section">Diagnostics</a>
          </div>
        </nav>
      )}

      {workspace ? (
        <>
        {failedOperations.length > 0 && (
          <section id="workspace-failures-section" className="failure-panel" aria-labelledby="failed-operations-title" role="region">
            <p className="eyebrow">Action required</p>
            <h2 id="failed-operations-title">Some changes need your attention</h2>
            <p>
              These operations are still saved on this device, but synchronization stopped. Review
              the error code and restore access or correct the underlying issue before retrying.
            </p>
            <ul className="failed-operation-list">
              {failedOperations.map((operation) => {
                const serverAlreadyAccepted = operation.acceptedResultVersion !== null &&
                  operation.acceptedResultVersion !== undefined
                return (
                  <li key={operation.operationId}>
                    <div className="failed-operation-heading">
                      <strong>
                        {serverAlreadyAccepted
                          ? 'Server accepted this operation; local reconciliation is incomplete'
                          : 'Operation was rejected or could not be completed'}
                      </strong>
                      <code>{operation.lastErrorCode ?? 'UNKNOWN_ERROR'}</code>
                    </div>
                    <p className="field-note">
                      Operation {operation.operationId} Ã‚Â· {operation.attemptCount} attempt(s)
                    </p>
                    {serverAlreadyAccepted ? (
                      <p>
                        The server already accepted this operation. ReState will fetch the canonical
                        workspace state without submitting this operation again.
                      </p>
                    ) : (
                      <p>
                        Retrying reuses the same operation ID and saved changes. Fix the reported
                        access, authentication, or request problem first.
                      </p>
                    )}
                    <div className="editor-actions">
                      <button
                        type="button"
                        disabled={!isOnline || !hasAccessToken || retryingOperationId !== null || syncStatus === 'syncing'}
                        onClick={() => void retryFailedWorkspaceOperation(operation)}
                      >
                        {retryingOperationId === operation.operationId
                          ? 'RecoveringÃ¢â‚¬Â¦'
                          : serverAlreadyAccepted
                            ? 'Reconcile committed operation'
                            : 'Retry failed operation'}
                      </button>
                    </div>
                  </li>
                )
              })}
            </ul>
          </section>
        )}
        <section
          id="workspace-state-section"
          className="workspace-panel"
          aria-labelledby="workspace-title"
          aria-busy={isSavingState}
        >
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
            <button
              type="button"
              onClick={() => void saveLocalEdit()}
              disabled={isSavingState}
              aria-busy={isSavingState}
            >
              {isSavingState ? 'Saving locally...' : 'Save locally'}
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
        <section id="workspace-advanced-section" className="sync-diagnostics-panel" aria-labelledby="sync-diagnostics-title">
          <details>
            <summary className="sync-diagnostics-summary">
              <span>
                <strong id="sync-diagnostics-title">Sync diagnostics</strong>
                <small>Local delivery and recovery state</small>
              </span>
              <span className="sync-diagnostics-total">
                {syncDiagnostics.pendingOperations} pending Ã‚Â· {syncDiagnostics.unresolvedConflicts} conflicts
              </span>
            </summary>
            <div className="sync-diagnostics-content">
              <div className="sync-diagnostics-grid">
                <article>
                  <span>Network</span>
                  <strong>{isOnline ? 'Online' : 'Offline'}</strong>
                </article>
                <article>
                  <span>API authentication</span>
                  <strong>{hasAccessToken ? 'Connected' : 'Not connected'}</strong>
                </article>
                <article>
                  <span>Sync engine</span>
                  <strong>
                    {syncStatus === 'syncing'
                      ? 'Syncing'
                      : syncStatus === 'paused'
                        ? 'Paused'
                        : syncStatus === 'failed'
                          ? 'Failed'
                          : 'Idle'}
                  </strong>
                </article>
                <article>
                  <span>Latest result</span>
                  <strong>
                    {lastSyncResult === null
                      ? 'No attempt recorded'
                      : lastSyncResult.status === 'complete'
                        ? `Completed Ã‚Â· ${lastSyncResult.submitted} submitted`
                        : lastSyncResult.status === 'retry-scheduled'
                          ? 'Retry scheduled'
                          : lastSyncResult.status === 'failed'
                            ? `Blocked Ã‚Â· ${lastSyncResult.code}`
                            : lastSyncResult.status === 'paused'
                              ? 'Paused for conflict'
                              : 'Another sync run is active'}
                  </strong>
                </article>
              </div>

              <div className="sync-diagnostics-counts" aria-label="Outbox operation counts">
                <div><span>Queued</span><strong>{syncDiagnostics.queued}</strong></div>
                <div><span>Sending</span><strong>{syncDiagnostics.sending}</strong></div>
                <div><span>Uncertain</span><strong>{syncDiagnostics.uncertain}</strong></div>
                <div><span>Accepted</span><strong>{syncDiagnostics.accepted}</strong></div>
                <div><span>Failed</span><strong>{syncDiagnostics.failed}</strong></div>
                <div><span>Conflict operations</span><strong>{syncDiagnostics.conflictOperations}</strong></div>
              </div>

              <dl className="sync-diagnostics-timing">
                <div>
                  <dt>Oldest pending operation</dt>
                  <dd>
                    {syncDiagnostics.oldestPendingAt === null
                      ? 'None'
                      : new Date(syncDiagnostics.oldestPendingAt).toLocaleString()}
                  </dd>
                </div>
                <div>
                  <dt>Next scheduled retry</dt>
                  <dd>
                    {syncDiagnostics.nextRetryAt === null
                      ? 'Not scheduled'
                      : new Date(syncDiagnostics.nextRetryAt).toLocaleString()}
                  </dd>
                </div>
              </dl>
              <p className="sync-diagnostics-note">
                These figures describe this browser's local JSON outbox. PostgreSQL remains canonical;
                reconnect and real-time hints trigger reconciliation rather than replacing server state.
              </p>
            </div>
          </details>
        </section>        <section
          id="workspace-documents-section"
          className="workspace-panel"
          aria-labelledby="documents-title"
          aria-busy={isCreatingDocument || isYjsSaving}
        >
          <div className="workspace-heading">
            <div>
              <p className="eyebrow">Yjs collaborative text</p>
              <h2 id="documents-title">Documents</h2>
            </div>
            <span className="pending-count">{yjsDocuments.length} available</span>
          </div>
          {yjsDocuments.length > 0 && (
            <ul className="workspace-list">
              {yjsDocuments.map((document) => (
                <li key={document.id}>
                  <button
                    type="button"
                    className="workspace-choice"
                    aria-pressed={activeYjsDocumentId === document.id}
                    onClick={() => selectYjsDocument(document.id)}
                  >
                    <span>{document.name}</span>
                    <span className="field-note">
                      sequence {document.latestSequence}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <form className="create-workspace-form" onSubmit={(event) => void createYjsDocument(event)}>
            <label htmlFor="document-name">Create a collaborative document</label>
            <div className="form-row">
              <input
                id="document-name"
                value={documentNameInput}
                onChange={(event) => setDocumentNameInput(event.target.value)}
                maxLength={120}
                placeholder="Document name"
              />
              <button
                type="submit"
                disabled={!hasAccessToken || !isOnline || !documentNameInput.trim() || isCreatingDocument}
                aria-busy={isCreatingDocument}
              >
                {isCreatingDocument ? 'Creating document...' : 'Create'}
              </button>
            </div>
          </form>
          {activeYjsDocumentId && yjsSession ? (
            <>
              <label className="state-label" htmlFor="collaborative-document">
                {yjsDocuments.find((document) => document.id === activeYjsDocumentId)?.name ??
                  'Collaborative document'}
              </label>
              <textarea
                id="collaborative-document"
                value={yjsTextDraft}
                onChange={(event) => yjsSession.replaceText(event.target.value)}
                spellCheck={false}
                rows={10}
              />
              {yjsPersistenceError && (
                <p className="message message--error" role="alert">
                  This collaborative edit is not saved locally: {yjsPersistenceError}
                </p>
              )}
              <div className="editor-actions">
                <p className="field-note" role="status">
                  {isYjsSaving
                    ? 'Saving locallyâ€¦'
                    : !isOnline
                      ? 'Offline; pending updates will sync when reconnected.'
                      : hasAccessToken
                        ? 'Saved locally; server reconciliation uses Yjs state vectors.'
                        : 'Saved locally; sign in to synchronize.'}
                </p>
                <button
                  type="button"
                  className="button-secondary"
                  disabled={!hasAccessToken || !isOnline || isYjsSaving}
                  onClick={() => void yjsSession.synchronize().catch((syncError: unknown) =>
                    setError(errorMessage(syncError)),
                  )}
                >
                  Sync document
                </button>
              </div>
            </>
          ) : (
            <p className="field-note">
              Choose a document to edit offline or synchronize with workspace members.
            </p>
          )}
        </section>
        </>
      ) : (
        <section className="empty-state workspace-empty-state">
          <div className="empty-state-symbol" aria-hidden="true">âœ¦</div>
          <p className="eyebrow">YOUR WORKSPACE</p>
          <h2>{workspaces.length === 0 ? 'Create your first workspace' : 'Choose a workspace to continue'}</h2>
          <p>
            {workspaces.length === 0
              ? 'Give your work a home. Create a workspace above and ReState will keep its captured changes safe on this device.'
              : 'Select one of your workspaces above, or open an existing workspace using its ID.'}
          </p>
        </section>
      )}

      {unresolvedConflicts.map((conflict, index) => (
        <section
          id={index === 0 ? "workspace-conflicts-section" : undefined}
          className="conflict-panel"
          key={conflict.operationId}
          aria-labelledby={`conflict-${conflict.operationId}`}
          role="region"
        >
          <p className="eyebrow">Synchronization paused</p>
          <h2 id={`conflict-${conflict.operationId}`}>Review and resolve this conflict</h2>
          <p>
            ReState kept both candidates. Edit the merged JSON below, then submit it as a new
            operation based on the server version. Your original operation is not silently
            overwritten.
          </p>
          <h3>Conflicting paths</h3>
          <ul>
            {conflict.conflictingPaths.map((path) => <li key={path}><code>{path}</code></li>)}
          </ul>
          <div className="candidate-grid">
            <div>
              <h3>Server candidate (v{conflict.serverVersion})</h3>
              {conflict.serverState ? (
                <pre>{JSON.stringify(conflict.serverState, null, 2)}</pre>
              ) : (
                <p className="field-note">Waiting for the current server candidateÃ¢â‚¬Â¦</p>
              )}
            </div>
            <div>
              <h3>Local candidate</h3>
              <pre>{JSON.stringify(conflict.localState, null, 2)}</pre>
            </div>
          </div>
          <label className="state-label" htmlFor={`conflict-resolution-${conflict.operationId}`}>
            Merged workspace state (JSON)
          </label>
          <textarea
            id={`conflict-resolution-${conflict.operationId}`}
            className="conflict-resolution-editor"
            value={conflictDrafts[conflict.operationId] ?? JSON.stringify(conflict.localState, null, 2)}
            onChange={(event) => setConflictDrafts((current) => ({
              ...current,
              [conflict.operationId]: event.target.value,
            }))}
            spellCheck={false}
            rows={12}
          />
          <p className="field-note">
            Start with the local candidate, keep the server changes you need, and edit overlapping
            fields to the final values you intend to retain.
          </p>
          <div className="editor-actions conflict-resolution-actions">
            <button
              type="button"
              disabled={!isOnline || !hasAccessToken || !conflict.serverState || resolvingConflictId !== null || refreshingConflictId !== null}
              onClick={() => void resolveWorkspaceConflict(conflict)}
            >
              {resolvingConflictId === conflict.operationId ? 'ResolvingÃ¢â‚¬Â¦' : 'Save merged version and resume sync'}
            </button>
            <button
              type="button"
              className="button-secondary"
              disabled={!isOnline || !hasAccessToken || resolvingConflictId !== null || refreshingConflictId !== null}
              onClick={() => void refreshWorkspaceConflict(conflict)}
            >
              {refreshingConflictId === conflict.operationId ? 'Refreshing...' : 'Refresh server candidate'}
            </button>
            <button
              type="button"
              className="button-secondary"
              disabled={resolvingConflictId !== null || refreshingConflictId !== null}
              onClick={() => setConflictDrafts((current) => ({
                ...current,
                [conflict.operationId]: JSON.stringify(conflict.localState, null, 2),
              }))}
            >
              Reset to local version
            </button>
          </div>
        </section>
      ))}
    </main>
  )
}

export default App
