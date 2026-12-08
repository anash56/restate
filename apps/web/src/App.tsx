import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type JSX } from 'react'
import { BrowserRouter, Link, Route, Routes, useLocation, useNavigate } from 'react-router'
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
import './styles/product-shell.css'
import { createEmptySavedContextV1, inspectSavedContextV1, SavedContextV1Schema, type SavedContextV1 } from '@restate/contracts'
import { SavedContextEditor } from './components/SavedContextEditor.js'

import { WorkspaceHistoryPanel } from './components/WorkspaceHistoryPanel.js'
import { WorkspaceManagement } from './components/WorkspaceManagement.js'

const LAST_WORKSPACE_STORAGE_KEY = 'restate:last-workspace'
const LAST_YJS_DOCUMENT_STORAGE_PREFIX = 'restate:last-yjs-document:'
const POST_LOGIN_PATH_STORAGE_KEY = 'restate:post-login-path'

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

function safePostLoginPath(value: string | null): string {
  if (!value || !value.startsWith('/app/') || value.startsWith('//') || value.includes('\\')) {
    return '/app/dashboard'
  }
  return value
}

function WorkspaceApplication({
  database = localDatabase,
  api: suppliedApi,
  initialWorkspaceId,
}: AppProps): JSX.Element {
  const location = useLocation()
  const navigate = useNavigate()
  const accessTokenRef = useRef('')
  const syncInFlight = useRef(false)
  const syncRequestedAgain = useRef(false)
  const retryTimer = useRef<number | null>(null)
  const startupStarted = useRef(false)
  const stateDraftRef = useRef('')
  const workspaceStateRef = useRef<JsonObject | null>(null)
  const yjsSessionRef = useRef<YjsDocumentSession | null>(null)
  const redirectCompletionRef = useRef<Promise<string | null> | null>(null)
  const redirectHandledRef = useRef(false)
  const openWorkspaceByIdRef = useRef<((workspaceId: string) => Promise<void>) | null>(null)
  const [oidcClient] = useState(
    () =>
      new OidcBrowserClient({
        issuer: getMetaValue('restate-oidc-issuer'),
        clientId: getMetaValue('restate-oidc-client-id'),
        redirectUri: `${window.location.origin}/`,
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
      let returnTo = '/app/dashboard'
      try {
        returnTo = safePostLoginPath(window.sessionStorage.getItem(POST_LOGIN_PATH_STORAGE_KEY))
        window.sessionStorage.removeItem(POST_LOGIN_PATH_STORAGE_KEY)
      } catch {
        returnTo = '/app/dashboard'
      }
      navigate(returnTo, { replace: true })
    } catch (installError) {
      accessTokenRef.current = previousToken
      setHasAccessToken(Boolean(previousToken) || Boolean(suppliedApi))
      throw installError
    }
  }, [services.api, suppliedApi, navigate])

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
      if (token && !cancelled && !redirectHandledRef.current) {
        redirectHandledRef.current = true
        setIsSigningIn(true)

        void installAccessToken(token)
          .catch((authError: unknown) => {
            setError(errorMessage(authError))
            navigate('/login', { replace: true })
          })
          .finally(() => setIsSigningIn(false))
      }
    },
    (authError: unknown) => {
      if (!cancelled && !redirectHandledRef.current) {
        redirectHandledRef.current = true
        setError(errorMessage(authError))
        navigate('/login', { replace: true })
      }
    },
  )

  return () => {
    cancelled = true
  }
}, [installAccessToken, navigate, oidcClient])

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
    const isDirectWorkspaceRoute = /^\/app\/workspaces\/[^/]+\/?$/.test(window.location.pathname)
    if (isDirectWorkspaceRoute && !initialWorkspaceId) {
      return
    }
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

      navigate(`/app/workspaces/${encodeURIComponent(workspaceId)}`, {
        replace: true,
      })
    })().catch((loadError: unknown) => setError(errorMessage(loadError)))
  }, [database, initialWorkspaceId, services.store, navigate])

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
      navigate(`/app/workspaces/${encodeURIComponent(requestedWorkspaceId)}`)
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
      const created = await services.api.createWorkspace(workspaceName, createEmptySavedContextV1())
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
    navigate('/', { replace: true })
  }

  async function saveLocalEdit(): Promise<void> {
    if (!activeWorkspaceId || !workspace || isSavingState) {
      return
    }
    setIsSavingState(true)
    setError('')
    setNotice('')
    try {
      const proposed = WorkspaceStateSchema.parse(SavedContextV1Schema.parse(JSON.parse(stateDraft)))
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

  async function restoreWorkspaceRevision(state: JsonObject, sourceVersion: number): Promise<void> {
    if (!activeWorkspaceId || !workspace || isSavingState || activeWorkspaceId !== routeWorkspaceId) {
      return
    }
    if (hasUnsavedDraft || hasPendingOperations) {
      setError('Save and synchronize your current edits before restoring an earlier version.')
      return
    }

    setIsSavingState(true)
    setError('')
    setNotice('')
    try {
      const currentContext = SavedContextV1Schema.parse(WorkspaceStateSchema.parse(workspace.state))
      const restoredState = SavedContextV1Schema.parse(WorkspaceStateSchema.parse(state))
      const restoreKeys: Array<keyof SavedContextV1> = [
        'schemaVersion',
        'purpose',
        'currentFocus',
        'notes',
        'resources',
        'nextActions',
      ]
      const changes: JsonChange[] = []
      for (const key of restoreKeys) {
        if (JSON.stringify(currentContext[key]) !== JSON.stringify(restoredState[key])) {
          changes.push({ op: 'set', path: `/${key}`, value: restoredState[key] })
        }
      }
      if (changes.length === 0) {
        setNotice(`Version ${sourceVersion} already matches the current workspace.`)
        return
      }

      await services.store.getState().edit(activeWorkspaceId, changes)
      const nextDraft = JSON.stringify(restoredState, null, 2)
      stateDraftRef.current = nextDraft
      setStateDraft(nextDraft)

      if (isOnline && hasAccessToken) {
        setNotice(`Version ${sourceVersion} was restored as a new update. Synchronizingâ€¦`)
        await synchronize(activeWorkspaceId)
      } else {
        setNotice(`Version ${sourceVersion} was restored locally. It is queued to synchronize when you reconnect.`)
      }
    } catch (restoreError) {
      setError(errorMessage(restoreError))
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
      proposedState = WorkspaceStateSchema.parse(SavedContextV1Schema.parse(JSON.parse(draft)))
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
  const pathname = location.pathname.replace(/\/+$/, '') || '/'
  const isAuthCallback = pathname === '/' && (
    new URLSearchParams(location.search).has('code') ||
    new URLSearchParams(location.search).has('error')
  )
  const isAuthenticated = hasAccessToken || Boolean(suppliedApi)
  const workspaceRouteMatch = pathname.match(/^\/app\/workspaces\/([^/]+)$/)
  let routeWorkspaceId: string | null = null
  if (workspaceRouteMatch?.[1]) {
    try {
      routeWorkspaceId = decodeURIComponent(workspaceRouteMatch[1])
    } catch {
      routeWorkspaceId = null
    }
  }
  const isLandingRoute = pathname === '/' && !isAuthenticated && !isAuthCallback
  const isLoginRoute = pathname === '/login' && !isAuthenticated
  const isAppRoute = pathname === '/app' || pathname.startsWith('/app/')
  const isDashboardRoute = pathname === '/app' || pathname === '/app/dashboard' ||
    (isAuthenticated && (pathname === '/' || pathname === '/login'))
  const isWorkspacesRoute = pathname === '/app/workspaces'
  const isWorkspaceDetailRoute = routeWorkspaceId !== null
  const isAccountRoute = pathname === '/app/account'
  const isWorkspaceListRoute = isDashboardRoute || isWorkspacesRoute
  const routeWorkspace = workspace && activeWorkspaceId === routeWorkspaceId ? workspace : null
  const savedContextDraft = useMemo(() => {
    const source = inspectSavedContextV1(routeWorkspace?.state ?? {})
    if (source.status === 'legacy') {
      return source
    }
    try {
      const draftValue: unknown = stateDraft ? JSON.parse(stateDraft) : source.context
      if (draftValue !== null && typeof draftValue === 'object' && !Array.isArray(draftValue)) {
        const draftRecord = draftValue as Record<string, unknown>
        if (source.status === 'empty' && Object.keys(draftRecord).length === 0) {
          return source
        }
        return {
          status: 'valid' as const,
          context: draftValue as SavedContextV1,
        }
      }
    } catch {
      // Keep the last known canonical context visible if a local draft cannot be parsed.
    }
    return { status: 'valid' as const, context: source.context }
  }, [routeWorkspace?.state, stateDraft])

  useEffect(() => {
    if (!isAuthenticated && isAppRoute) {
      try {
        window.sessionStorage.setItem(POST_LOGIN_PATH_STORAGE_KEY, pathname)
      } catch {
        // The default post-login destination is still available without session storage.
      }
      navigate('/login', { replace: true })
    } else if (isAuthenticated && (pathname === '/' || pathname === '/login' || pathname === '/app')) {
      navigate('/app/dashboard', { replace: true })
    }
  }, [isAppRoute, isAuthenticated, navigate, pathname])

  useEffect(() => {
    openWorkspaceByIdRef.current = openWorkspaceById
  })

  useEffect(() => {
    if (isAuthenticated && routeWorkspaceId && activeWorkspaceId !== routeWorkspaceId) {
      void openWorkspaceByIdRef.current?.(routeWorkspaceId)
    }
  }, [activeWorkspaceId, isAuthenticated, routeWorkspaceId])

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

  const applicationView = (
    <div className="restate-root">
      {isLandingRoute && (
        <div className="marketing-page">
          <header className="marketing-header">
            <Link className="brand-lockup" to="/" aria-label="ReState home">
              <span className="brand-mark">R</span>
              <span>ReState</span>
            </Link>
            <nav aria-label="Main navigation">
              <a href="#how-it-works">How it works</a>
              <a href="#why-restate">Why ReState</a>
            </nav>
            <Link className="button-secondary marketing-sign-in" to="/login">Sign in</Link>
          </header>
          <section className="marketing-hero">
            <div className="marketing-hero-copy">
              <p className="eyebrow">YOUR WORK, READY WHEN YOU ARE</p>
              <h1>Pick up right where you left off.</h1>
              <p className="marketing-lede">
                ReState helps protect the work you capture, keep it available on this device,
                and bring your changes back together when you reconnect.
              </p>
              <div className="marketing-actions">
                <Link className="primary-link" to="/login">Get started <span aria-hidden="true">→</span></Link>
                <a className="text-link" href="#how-it-works">See how it works</a>
              </div>
              <p className="marketing-trust-note">Your changes stay on this device while you work offline.</p>
            </div>
            <div className="product-preview" aria-label="Illustration of a saved workspace">
              <div className="preview-window-top"><span></span><span></span><span></span><small>Workspace</small></div>
              <div className="preview-workspace-head"><div><span className="preview-kicker">MY WORKSPACE</span><strong>Product launch</strong></div><span className="preview-state"><i></i> Saved on this device</span></div>
              <div className="preview-card-row"><div className="preview-card"><span>LAST SAVED</span><strong>Just now</strong><small>Your latest changes are here</small></div><div className="preview-card"><span>CONNECTION</span><strong>Offline</strong><small>You can keep working</small></div></div>
              <div className="preview-document"><span className="preview-document-icon">▤</span><div><strong>Launch checklist</strong><small>Shared document · Updated locally</small></div><span className="preview-check">✓</span></div>
              <div className="preview-sync-line"><span></span><p>Changes will sync when you're back online</p></div>
            </div>
          </section>
          <section className="marketing-benefits" id="why-restate">
            <div><span className="benefit-icon">01</span><h2>Keep moving</h2><p>Continue working when your connection drops. Your captured changes remain available on this device.</p></div>
            <div><span className="benefit-icon">02</span><h2>Recover confidently</h2><p>Return to your workspace with local changes preserved and ready to reconcile.</p></div>
            <div><span className="benefit-icon">03</span><h2>Work together</h2><p>Collaborate on shared documents and bring updates together when you're connected.</p></div>
          </section>
          <section className="marketing-how" id="how-it-works">
            <div><p className="eyebrow">A CALMER WAY TO CONTINUE</p><h2>Your work doesn't have to stop when your connection does.</h2></div>
            <p>Capture the workspace data you need, keep working locally, and reconnect when you're ready. ReState helps reconcile the changes instead of making you start over.</p>
          </section>
          <footer className="marketing-footer"><span className="brand-lockup"><span className="brand-mark">R</span><span>ReState</span></span><span>Keep your work moving.</span></footer>
        </div>
      )}

      {isLoginRoute && (
        <div className="login-page">
          <header className="login-header"><Link className="brand-lockup" to="/"><span className="brand-mark">R</span><span>ReState</span></Link><Link to="/" className="text-link">Back to home</Link></header>
          <main className="login-card">
            <div className="welcome-symbol" aria-hidden="true">R</div>
            <p className="eyebrow">WELCOME BACK</p>
            <h1>Sign in to continue</h1>
            <p className="login-description">Access your workspaces and pick up where you left off.</p>
            {error && <p className="message message--error" role="alert">{error}</p>}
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
              <p className="message message--error" role="alert">Sign-in is not configured for this deployment.</p>
            )}
            <p className="welcome-security-note">Your access stays protected and is kept in memory for this session.</p>
            {(window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') && (
              <details className="developer-connect">
                <summary>Developer sign-in</summary>
                <form className="token-form" onSubmit={(event) => void connectAccessToken(event)}>
                  <label htmlFor="access-token">Development access token</label>
                  <div className="form-row">
                    <input id="access-token" type="password" value={tokenInput} onChange={(event) => setTokenInput(event.target.value)} placeholder="Paste a development token" autoComplete="off" />
                    <button type="submit" className="button-secondary">Continue</button>
                  </div>
                </form>
              </details>
            )}
          </main>
          <p className="login-footnote">By continuing, you will be securely redirected to sign in.</p>
        </div>
      )}

      {!isLandingRoute && !isLoginRoute && !isAppRoute && !isAuthenticated && pathname !== '/' && pathname !== '/login' && (
        <div className="login-page">
          <header className="login-header"><Link className="brand-lockup" to="/"><span className="brand-mark">R</span><span>ReState</span></Link></header>
          <main className="login-card not-found-card">
            <p className="eyebrow">PAGE NOT FOUND</p>
            <h1>We couldn't find that page.</h1>
            <p className="login-description">The address may be incorrect or the page may have moved.</p>
            <Link className="primary-link" to="/">Go to ReState home</Link>
          </main>
        </div>
      )}

      {!isAuthenticated && isAuthCallback && (
        <div className="route-redirect" role="status" aria-live="polite">
          <span className="loading-spinner" aria-hidden="true"></span>
          <p>Finishing sign in...</p>
        </div>
      )}

      {!isAuthenticated && isAppRoute && (
        <div className="route-redirect" role="status"><span className="loading-spinner"></span><p>Taking you to sign in...</p></div>
      )}

      {isAuthenticated && (
        <div className="product-shell">
          <a className="skip-link" href="#main-content">Skip to main content</a>
          <aside className="product-sidebar">
            <Link className="brand-lockup sidebar-brand" to="/app/dashboard"><span className="brand-mark">R</span><span>ReState</span></Link>
            <div className="sidebar-section-label">WORKSPACE</div>
            <nav className="sidebar-nav" aria-label="Main navigation">
              <Link className={`sidebar-link ${isDashboardRoute ? 'is-active' : ''}`} aria-current={isDashboardRoute ? 'page' : undefined} to="/app/dashboard"><span className="sidebar-icon">⌂</span><span>Overview</span></Link>
              <Link className={`sidebar-link ${isWorkspacesRoute || isWorkspaceDetailRoute ? 'is-active' : ''}`} aria-current={isWorkspacesRoute || isWorkspaceDetailRoute ? 'page' : undefined} to="/app/workspaces"><span className="sidebar-icon">▦</span><span>Workspaces</span></Link>
            </nav>
            <div className="sidebar-bottom">
              <div className="sidebar-presence"><span className={`presence-dot ${isOnline ? 'is-online' : 'is-offline'}`}></span><span>{isOnline ? 'Connected' : 'Working offline'}</span></div>
              <Link className={`sidebar-link ${isAccountRoute ? 'is-active' : ''}`} aria-current={isAccountRoute ? 'page' : undefined} to="/app/account"><span className="sidebar-icon">◉</span><span>Account</span></Link>
              <button className="sidebar-signout" type="button" onClick={disconnect}>Sign out</button>
            </div>
          </aside>
          <div className="product-main">
            <header className="product-topbar">
              <div className="topbar-breadcrumb">
                <span>ReState</span>
                <span aria-hidden="true">/</span>
                <strong>{isDashboardRoute ? 'Overview' : isWorkspacesRoute ? 'Workspaces' : isAccountRoute ? 'Account' : workspace?.name ?? 'Workspace'}</strong>
              </div>
              <div className="topbar-status" role="status" aria-live="polite"><span className="status-dot"></span><span>{statusLabel}</span></div>
              <div className="topbar-account"><span className="account-avatar" aria-hidden="true">{userId ? userId.slice(0, 1).toUpperCase() : 'R'}</span><span>My account</span></div>
            </header>
            <main className="product-content" id="main-content">
              {error && <p className="message message--error" role="alert" aria-atomic="true">{error}</p>}
              {notice && <p className="message" role="status" aria-live="polite" aria-atomic="true">{notice}</p>}

              {isDashboardRoute && (
                <>
                  <section className="page-intro dashboard-intro">
                    <div><p className="eyebrow">YOUR WORKSPACE, AT A GLANCE</p><h1>Welcome back</h1><p>Everything you need to pick up where you left off.</p></div>
                    <Link className="primary-link" to="/app/workspaces">View workspaces <span aria-hidden="true">→</span></Link>
                  </section>
                  <div className="dashboard-metrics">
                    <article><span>Workspaces</span><strong>{workspaces.length}</strong><small>Available to you</small></article>
                    <article><span>Pending changes</span><strong>{outbox.filter((operation) => operation.deliveryStatus !== 'acknowledged').length}</strong><small>Saved on this device</small></article>
                    <article><span>Connection</span><strong>{isOnline ? 'Online' : 'Offline'}</strong><small>{isOnline ? 'Ready to synchronize' : 'You can keep working'}</small></article>
                  </div>
                </>
              )}

              {isWorkspacesRoute && (
                <section className="page-intro"><div><p className="eyebrow">YOUR PROJECTS AND WORK</p><h1>Workspaces</h1><p>Keep related work together and return to it whenever you need.</p></div></section>
              )}

                            {isWorkspaceListRoute && (
        <section
          className="workspace-directory"
          aria-label="Your workspaces"
          aria-busy={isOpeningWorkspace || isCreatingWorkspace}
        >
          <div className="workspace-heading">
            <div>
              <p className="eyebrow">YOUR WORK</p>
              <h2>{isDashboardRoute ? 'Your workspaces' : 'All workspaces'}</h2>
              <p className="dashboard-subtitle">Pick up where you left off or create a new workspace.</p>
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
                    <span className="field-note">{item.role} · Version {item.version}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="field-note">You do not have any workspaces yet. Create one to get started.</p>
          )}
          <form className="create-workspace-form" onSubmit={(event) => void createWorkspace(event)}>
            <label htmlFor="workspace-name">Create a workspace</label>
            <div className="form-row">
              <input
                id="workspace-name"
                value={workspaceNameInput}
                onChange={(event) => setWorkspaceNameInput(event.target.value)}
                maxLength={120}
                placeholder="Give your workspace a name"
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
          <details className="join-workspace directory-join-workspace">
            <summary>Have a workspace invitation or ID?</summary>
            <form className="workspace-form" onSubmit={(event) => void openWorkspace(event)}>
              <label htmlFor="workspace-id">Workspace ID</label>
              <div className="form-row">
                <input
                  id="workspace-id"
                  value={workspaceIdInput}
                  onChange={(event) => setWorkspaceIdInput(event.target.value)}
                  placeholder="Paste workspace ID"
                  autoComplete="off"
                />
                <button type="submit">Open workspace</button>
              </div>
            </form>
          </details>
        </section>
      )}

              {isAccountRoute && (
                <section className="account-page-card">
                  <div className="account-page-heading"><span className="account-avatar account-avatar-large">{userId ? userId.slice(0, 1).toUpperCase() : 'R'}</span><div><p className="eyebrow">YOUR ACCOUNT</p><h1>Account settings</h1><p>Manage your current ReState session.</p></div></div>
                  <div className="account-detail-row"><span>Sign-in status</span><strong>Signed in</strong></div>
                  <div className="account-detail-row"><span>Connection</span><strong>{isOnline ? 'Online' : 'Offline'}</strong></div>
                  <p className="field-note">Your account is securely connected. Sign out whenever you finish using this device.</p>
                  <button className="button-secondary account-signout" type="button" onClick={disconnect}>Sign out</button>
                </section>
              )}

              {isWorkspaceDetailRoute && (
                <>
                  <section className="workspace-page-heading">
                    <div><Link className="back-link" to="/app/workspaces">← All workspaces</Link><p className="eyebrow">WORKSPACE</p><h1>{routeWorkspace?.name ?? 'Opening workspace'}</h1><p>{routeWorkspace ? `Version ${routeWorkspace.serverVersion} · Your changes stay available on this device` : 'Loading saved workspace data...'}</p></div>
                    {routeWorkspace && <span className="workspace-version-pill">Version {routeWorkspace.serverVersion}</span>}
                  </section>
                                    {routeWorkspace ? (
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
              <p className="eyebrow">Version {routeWorkspace.serverVersion}</p>
              <h2 id="workspace-title">{routeWorkspace.name}</h2>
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

          <div className="saved-context-intro">
            <label className="state-label">Saved workspace context</label>
            <p className="field-note">Capture the purpose, current focus, useful references, notes, and the next steps you will need when you return.</p>
          </div>
          {savedContextDraft.status !== 'legacy' ? (
            <SavedContextEditor
              key={routeWorkspace.id}
              context={savedContextDraft.context}
              disabled={isSavingState}
              onChange={(nextContext) => {
                const nextDraft = JSON.stringify(nextContext, null, 2)
                stateDraftRef.current = nextDraft
                setStateDraft(nextDraft)
              }}
            />
          ) : (
            <div className="saved-context-legacy" role="status">
              <p className="eyebrow">Existing workspace format</p>
              <h3>This workspace is preserved in its original format</h3>
              <p>
                ReState found non-empty data that is not a valid SavedContext v1 document. It has not
                been changed, converted, or discarded. Editing is disabled until a safe, reviewed
                import path is available.
              </p>
              <p className="field-note">Your existing data remains available for synchronization and recovery.</p>
              <details className="saved-context-legacy-details">
                <summary>Inspect preserved data (read-only)</summary>
                <pre>{JSON.stringify(routeWorkspace?.state ?? {}, null, 2)}</pre>
              </details>
            </div>
          )}
          {savedContextDraft.status !== 'legacy' && hasUnsavedDraft && (
            <p className="field-note">Your edits are not saved yet. Save locally to make them durable on this device.</p>
          )}
          <div className="editor-actions">
            <button
              type="button"
              onClick={() => void saveLocalEdit()}
              disabled={isSavingState || savedContextDraft.status === 'legacy' || !hasUnsavedDraft}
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
          </div>        </section>
        <WorkspaceManagement
          api={services.api}
          workspaceId={routeWorkspace.id}
          workspaceName={routeWorkspace.name}
          canManage={workspaces.some((item) => item.id === routeWorkspace.id && item.role === 'owner')}
          online={isOnline && hasAccessToken}
          onRenamed={(name) => {
            setWorkspaces((current) => current.map((item) =>
              item.id === routeWorkspace.id ? { ...item, name } : item,
            ))
          }}
        />
        <WorkspaceHistoryPanel
          api={services.api}
          workspaceId={routeWorkspace.id}
          currentVersion={routeWorkspace.serverVersion}
          currentState={routeWorkspace.state}
          canRestore={workspaces.some((item) => item.id === routeWorkspace.id && item.role !== 'viewer')}
          hasUnsavedChanges={hasUnsavedDraft || hasPendingOperations}
          disabled={isSavingState}
          onRestore={restoreWorkspaceRevision}
        />        <section id="workspace-advanced-section" className="sync-diagnostics-panel" aria-labelledby="sync-diagnostics-title">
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
                  <span>Account access</span>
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
                These figures describe this browser's local JSON outbox. The saved server version remains the source of truth;
                reconnect and real-time hints trigger reconciliation rather than replacing server state.
              </p>
            </div>
          </details>
        </section>
        <section
          id="workspace-documents-section"
          className="workspace-panel collaboration-workspace"
          aria-labelledby="documents-title"
          aria-busy={isCreatingDocument || isYjsSaving}
        >
          <div className="workspace-heading collaboration-heading">
            <div>
              <p className="eyebrow">SHARED WORKSPACE</p>
              <h2 id="documents-title">Collaborative documents</h2>
              <p className="dashboard-subtitle">Work on the same document from multiple signed-in devices.</p>
            </div>
            <span className="collaboration-count">{yjsDocuments.length} {yjsDocuments.length === 1 ? 'document' : 'documents'}</span>
          </div>

          <div className="collaboration-layout">
            <aside className="collaboration-sidebar" aria-label="Document navigation">
              <div className="collaboration-sidebar-heading">
                <h3>Documents</h3>
                <span>{yjsDocuments.length}</span>
              </div>
              {yjsDocuments.length > 0 ? (
                <ul className="collaboration-document-list">
                  {yjsDocuments.map((document) => (
                    <li key={document.id}>
                      <button
                        type="button"
                        className="collaboration-document-choice"
                        aria-pressed={activeYjsDocumentId === document.id}
                        onClick={() => selectYjsDocument(document.id)}
                      >
                        <span className="collaboration-document-icon" aria-hidden="true">D</span>
                        <span className="collaboration-document-copy">
                          <strong>{document.name}</strong>
                          <small>Revision {document.latestSequence}</small>
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="collaboration-empty-list">Your workspace has no documents yet.</p>
              )}

              <form className="collaboration-create-form" onSubmit={(event) => void createYjsDocument(event)}>
                <label htmlFor="document-name">New document</label>
                <input
                  id="document-name"
                  value={documentNameInput}
                  onChange={(event) => setDocumentNameInput(event.target.value)}
                  maxLength={120}
                  placeholder="e.g. Project notes"
                  autoComplete="off"
                />
                <button
                  type="submit"
                  disabled={!hasAccessToken || !isOnline || !documentNameInput.trim() || isCreatingDocument}
                  aria-busy={isCreatingDocument}
                >
                  {isCreatingDocument ? 'Creating…' : 'Create document'}
                </button>
                {!hasAccessToken && <p className="field-note">Sign in to create a shared document.</p>}
                {hasAccessToken && !isOnline && <p className="field-note">Connect to create a shared document.</p>}
              </form>
            </aside>

            <div className="collaboration-editor-pane">
              {activeYjsDocumentId && yjsSession ? (
                <>
                  <div className="collaboration-editor-heading">
                    <div>
                      <p className="eyebrow">DOCUMENT EDITOR</p>
                      <h3>
                        {yjsDocuments.find((document) => document.id === activeYjsDocumentId)?.name ??
                          'Collaborative document'}
                      </h3>
                      <p className="collaboration-editor-hint">Edits are stored on this device first, then synchronized with the workspace.</p>
                    </div>
                    <span className={`collaboration-connection ${!isOnline ? 'is-offline' : hasAccessToken ? 'is-online' : 'is-local'}`}>
                      <span aria-hidden="true" />
                      {!isOnline ? 'Offline' : hasAccessToken ? 'Connected' : 'Local only'}
                    </span>
                  </div>

                  <label className="sr-only" htmlFor="collaborative-document">Document content</label>
                  <textarea
                    id="collaborative-document"
                    className="collaboration-editor"
                    value={yjsTextDraft}
                    onChange={(event) => yjsSession.replaceText(event.target.value)}
                    spellCheck
                    rows={18}
                    placeholder="Start writing…"
                    aria-describedby="collaboration-save-status"
                  />

                  {yjsPersistenceError && (
                    <p className="message message--error" role="alert">
                      This edit could not be saved on this device: {yjsPersistenceError}
                    </p>
                  )}

                  <div className="collaboration-editor-footer">
                    <p id="collaboration-save-status" className="field-note" role="status" aria-live="polite">
                      {isYjsSaving
                        ? 'Saving to this device…'
                        : !isOnline
                          ? 'Saved on this device. Changes are queued until you reconnect.'
                          : hasAccessToken
                            ? 'Saved on this device. Live updates synchronize with workspace members.'
                            : 'Saved on this device. Sign in to share changes with workspace members.'}
                    </p>
                    <button
                      type="button"
                      className="button-secondary"
                      disabled={!hasAccessToken || !isOnline || isYjsSaving}
                      onClick={() => void yjsSession.synchronize().catch((syncError: unknown) =>
                        setError(errorMessage(syncError)),
                      )}
                    >
                      {isYjsSaving ? 'Saving…' : 'Sync now'}
                    </button>
                  </div>
                </>
              ) : (
                <div className="collaboration-first-document" role="status">
                  <div className="collaboration-first-document-icon" aria-hidden="true">D</div>
                  <h3>{yjsDocuments.length ? 'Select a document to begin' : 'Create your first document'}</h3>
                  <p>
                    {yjsDocuments.length
                      ? 'Choose a document from the left to open its shared editor.'
                      : 'Create a document to start writing and collaborating across devices.'}
                  </p>
                </div>
              )}
            </div>
          </div>
        </section>
        </>
      ) : (
        <section className="empty-state workspace-empty-state" role="status">
          <div className="empty-state-symbol" aria-hidden="true">R</div>
          <p className="eyebrow">WORKSPACE</p>
          <h2>Opening your workspace</h2>
          <p>Loading the latest version available on this device.</p>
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
                </>
              )}

              {!isDashboardRoute && !isWorkspacesRoute && !isAccountRoute && !isWorkspaceDetailRoute && (
                <section className="empty-state not-found-card"><p className="eyebrow">PAGE NOT FOUND</p><h1>We couldn't find that page.</h1><p>It may have moved, or the address may be incorrect.</p><Link className="primary-link" to="/app/dashboard">Go to overview</Link></section>
              )}
            </main>
          </div>
        </div>
      )}
    </div>
  )

  return (
    <Routes>
      <Route path="/" element={applicationView} />
      <Route path="/login" element={applicationView} />
      <Route path="/app" element={applicationView} />
      <Route path="/app/dashboard" element={applicationView} />
      <Route path="/app/workspaces" element={applicationView} />
      <Route path="/app/workspaces/:workspaceId" element={applicationView} />
      <Route path="/app/account" element={applicationView} />
      <Route path="*" element={applicationView} />
    </Routes>
  )
}

export function App(props: AppProps): JSX.Element {
  return <BrowserRouter><WorkspaceApplication {...props} /></BrowserRouter>
}

export default App
