import {
  WorkspaceAccessRevokedEventSchema,
  WorkspaceChangedEventSchema,
  WorkspaceRoomAcknowledgementSchema,
  YjsChangedEventSchema,
  type WorkspaceClientToServerEvents,
  type WorkspaceServerToClientEvents,
  type WorkspaceRoomRequest,
  type YjsChangedEvent,
} from '@restate/contracts'
import { io, type Socket } from 'socket.io-client'

type WorkspaceClientSocket = Socket<
  WorkspaceServerToClientEvents,
  WorkspaceClientToServerEvents
>

export interface WorkspaceRealtimeClientOptions {
  url: string
  workspaceId: string
  getAccessToken: () => Promise<string | null>
  synchronize: () => Promise<unknown>
  onYjsChanged?: (event: YjsChangedEvent) => void | Promise<void>
  onJoined?: () => void | Promise<void>
  transports?: Array<'websocket' | 'polling'>
  onError?: (message: string) => void
  createSocket?: typeof io
}

export class WorkspaceRealtimeClient {
  private readonly socket: WorkspaceClientSocket
  private readonly workspaceId: string
  private readonly synchronize: () => Promise<unknown>
  private readonly onError: (message: string) => void
  private readonly onYjsChanged: (event: YjsChangedEvent) => void | Promise<void>
  private readonly onJoined: () => void | Promise<void>
  private stopped = false
  private started = false
  private latestHintVersion = 0
  private reconciliationRequested = false
  private reconciliationRun: Promise<void> | undefined
  private joinRetryCount = 0
  private joinRetryTimer: ReturnType<typeof setTimeout> | undefined
  private readonly latestYjsSequences = new Map<string, number>()

  private readonly handleConnect = (): void => {
    const request: WorkspaceRoomRequest = { workspaceId: this.workspaceId }
    this.socket.emit('workspace:join', request, this.handleJoinAcknowledgement)
  }

  private readonly handleJoinAcknowledgement = (acknowledgement: unknown): void => {
    const parsed = WorkspaceRoomAcknowledgementSchema.safeParse(acknowledgement)
    if (!parsed.success) {
      this.onError('Realtime room authorization returned an invalid response.')
      this.socket.disconnect()
      return
    }
    if (!parsed.data.ok) {
      if (parsed.data.code === 'SERVER_UNAVAILABLE') {
        this.onError('Realtime authorization is temporarily unavailable.')
        this.scheduleJoinRetry()
        return
      }
      this.onError(
        parsed.data.code === 'WORKSPACE_NOT_FOUND'
          ? 'Workspace access is no longer available.'
          : 'Realtime room authorization failed.',
      )
      this.socket.disconnect()
      return
    }
    this.joinRetryCount = 0
    if (this.joinRetryTimer !== undefined) {
      clearTimeout(this.joinRetryTimer)
      this.joinRetryTimer = undefined
    }
    void Promise.resolve(this.onJoined()).catch(() => {
      this.onError('Yjs document reconciliation after reconnect failed.')
    })
    void this.requestReconciliation()
  }

  private readonly handleWorkspaceChanged = (payload: unknown): void => {
    const event = WorkspaceChangedEventSchema.safeParse(payload)
    if (
      !event.success ||
      event.data.workspaceId !== this.workspaceId ||
      event.data.version <= this.latestHintVersion
    ) {
      return
    }
    this.latestHintVersion = event.data.version
    void this.requestReconciliation()
  }

  private readonly handleAccessRevoked = (payload: unknown): void => {
    const event = WorkspaceAccessRevokedEventSchema.safeParse(payload)
    if (!event.success || event.data.workspaceId !== this.workspaceId) {
      return
    }
    this.onError('Workspace access was revoked.')
    this.socket.disconnect()
  }

  private readonly handleYjsChanged = (payload: unknown): void => {
    const event = YjsChangedEventSchema.safeParse(payload)
    if (!event.success || event.data.workspaceId !== this.workspaceId) {
      return
    }
    const previousSequence = this.latestYjsSequences.get(event.data.documentId) ?? 0
    if (event.data.sequence <= previousSequence) {
      return
    }
    this.latestYjsSequences.set(event.data.documentId, event.data.sequence)
    void Promise.resolve(this.onYjsChanged(event.data)).catch(() => {
      this.onError('Yjs document reconciliation failed.')
    })
  }

  private readonly handleConnectError = (error: Error): void => {
    if (error.message === 'UNAUTHENTICATED') {
      this.onError('Realtime authentication failed. Reconnect with a valid access token.')
      this.socket.disconnect()
      return
    }
    this.onError('Realtime connection is temporarily unavailable.')
  }

  private readonly handleDisconnect = (reason: string): void => {
    if (reason === 'io server disconnect' && !this.stopped) {
      this.onError('Realtime connection ended. Reconnect with a valid access token.')
    }
  }

  constructor(options: WorkspaceRealtimeClientOptions) {
    this.workspaceId = options.workspaceId
    this.synchronize = options.synchronize
    this.onError = options.onError ?? (() => undefined)
    this.onYjsChanged = options.onYjsChanged ?? (() => undefined)
    this.onJoined = options.onJoined ?? (() => undefined)
    const createSocket = options.createSocket ?? io
    this.socket = createSocket(options.url, {
      autoConnect: false,
      transports: options.transports ?? ['websocket'],
      auth: (callback) => {
        void options.getAccessToken().then(
          (accessToken) => callback({ accessToken: accessToken ?? '' }),
          () => callback({ accessToken: '' }),
        )
      },
    }) as WorkspaceClientSocket
  }

  start(): void {
    if (this.stopped) {
      throw new Error('A stopped realtime client cannot be restarted')
    }
    if (this.started) {
      return
    }
    this.started = true
    this.socket.on('connect', this.handleConnect)
    this.socket.on('connect_error', this.handleConnectError)
    this.socket.on('disconnect', this.handleDisconnect)
    this.socket.on('workspace:changed', this.handleWorkspaceChanged)
    this.socket.on('workspace:access-revoked', this.handleAccessRevoked)
    this.socket.on('yjs:changed', this.handleYjsChanged)
    this.socket.connect()
  }

  stop(): void {
    if (this.stopped) {
      return
    }
    this.stopped = true
    this.started = false
    if (this.joinRetryTimer !== undefined) {
      clearTimeout(this.joinRetryTimer)
      this.joinRetryTimer = undefined
    }
    this.socket.off('connect', this.handleConnect)
    this.socket.off('connect_error', this.handleConnectError)
    this.socket.off('disconnect', this.handleDisconnect)
    this.socket.off('workspace:changed', this.handleWorkspaceChanged)
    this.socket.off('workspace:access-revoked', this.handleAccessRevoked)
    this.socket.off('yjs:changed', this.handleYjsChanged)
    this.socket.disconnect()
  }

  reconnect(): void {
    if (this.stopped) {
      throw new Error('A stopped realtime client cannot reconnect')
    }
    if (!this.started) {
      this.start()
      return
    }
    this.socket.disconnect()
    this.socket.connect()
  }

  private scheduleJoinRetry(): void {
    if (this.stopped || this.joinRetryTimer !== undefined) {
      return
    }
    const delay = Math.min(1_000 * 2 ** Math.min(this.joinRetryCount, 5), 30_000)
    this.joinRetryCount += 1
    this.joinRetryTimer = setTimeout(() => {
      this.joinRetryTimer = undefined
      if (this.socket.connected) {
        this.handleConnect()
      }
    }, delay)
  }

  private requestReconciliation(): Promise<void> {
    this.reconciliationRequested = true
    if (this.reconciliationRun) {
      return this.reconciliationRun
    }

    this.reconciliationRun = this.runReconciliations().finally(() => {
      this.reconciliationRun = undefined
    })
    return this.reconciliationRun
  }

  private async runReconciliations(): Promise<void> {
    while (this.reconciliationRequested && !this.stopped) {
      this.reconciliationRequested = false
      const versionAtStart = this.latestHintVersion
      try {
        await this.synchronize()
      } catch {
        this.onError('Canonical workspace reconciliation failed.')
      }
      if (this.latestHintVersion > versionAtStart) {
        this.reconciliationRequested = true
      }
    }
  }
}
