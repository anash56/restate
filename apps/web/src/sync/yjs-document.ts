import * as Y from 'yjs'
import type { WorkspaceApiClient } from '../api/client.js'
import {
  getYjsDocumentSnapshot,
  listYjsUpdates,
  persistYjsSnapshotAndPruneAcknowledged,
  persistYjsUpdate,
  acknowledgeYjsUpdate,
  type ReStateDatabase,
} from '../persistence/database.js'

const REMOTE_ORIGIN = Symbol('remote-yjs-update')

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return btoa(binary)
}

function base64ToBytes(encoded: string): Uint8Array {
  const binary = atob(encoded)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

export interface YjsDocumentSessionOptions {
  database: ReStateDatabase
  api: WorkspaceApiClient
  workspaceId: string
  documentId: string
  onPersistenceChange?: (saving: boolean, error?: Error) => void
}

export class YjsDocumentSession {
  readonly document: Y.Doc
  readonly text: Y.Text
  readonly id: string

  private readonly database: ReStateDatabase
  private readonly api: WorkspaceApiClient
  private readonly workspaceId: string
  private readonly documentId: string
  private readonly onPersistenceChange: (saving: boolean, error?: Error) => void
  private readonly pendingWrites = new Set<Promise<void>>()
  private readonly textListeners = new Set<(value: string) => void>()
  private persistenceError: Error | undefined
  private syncRun: Promise<number> | undefined
  private syncRequested = false
  private closed = false

  private readonly handleUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === REMOTE_ORIGIN || this.closed) {
      return
    }

    const write = persistYjsUpdate(
      this.database,
      this.documentId,
      crypto.randomUUID(),
      update,
    )
      .then(() => undefined)
      .catch((error: unknown) => {
        this.persistenceError =
          error instanceof Error ? error : new Error('Could not persist the local Yjs update.')
        this.onPersistenceChange(false, this.persistenceError)
        throw this.persistenceError
      })
    this.pendingWrites.add(write)
    this.onPersistenceChange(true)
    void write
      .catch(() => undefined)
      .finally(() => {
        this.pendingWrites.delete(write)
        if (this.pendingWrites.size === 0 && !this.persistenceError) {
          this.onPersistenceChange(false)
        }
      })
  }

  private readonly handleTextChange = (): void => {
    const value = this.text.toString()
    for (const listener of this.textListeners) {
      listener(value)
    }
  }

  private constructor(options: YjsDocumentSessionOptions) {
    this.database = options.database
    this.api = options.api
    this.workspaceId = options.workspaceId
    this.documentId = options.documentId
    this.id = options.documentId
    this.onPersistenceChange = options.onPersistenceChange ?? (() => undefined)
    this.document = new Y.Doc()
    this.text = this.document.getText('body')
    this.text.observe(this.handleTextChange)
  }

  static async open(options: YjsDocumentSessionOptions): Promise<YjsDocumentSession> {
    const session = new YjsDocumentSession(options)
    const snapshot = await getYjsDocumentSnapshot(options.database, options.documentId)
    if (snapshot) {
      Y.applyUpdate(session.document, snapshot.stateBytes, REMOTE_ORIGIN)
    }
    const localUpdates = await listYjsUpdates(options.database, options.documentId)
    for (const localUpdate of localUpdates) {
      Y.applyUpdate(session.document, localUpdate.updateBytes, REMOTE_ORIGIN)
    }
    session.document.on('update', session.handleUpdate)
    return session
  }

  subscribeText(listener: (value: string) => void): () => void {
    this.textListeners.add(listener)
    listener(this.text.toString())
    return () => this.textListeners.delete(listener)
  }

  replaceText(value: string): void {
    if (this.closed) {
      throw new Error('Cannot edit a closed Yjs document session')
    }

    const current = this.text.toString()
    let prefix = 0
    while (
      prefix < current.length &&
      prefix < value.length &&
      current[prefix] === value[prefix]
    ) {
      prefix += 1
    }
    let suffix = 0
    while (
      suffix < current.length - prefix &&
      suffix < value.length - prefix &&
      current[current.length - 1 - suffix] === value[value.length - 1 - suffix]
    ) {
      suffix += 1
    }
    if (prefix === current.length && prefix === value.length) {
      return
    }

    this.document.transact(() => {
      const deleteLength = current.length - prefix - suffix
      if (deleteLength > 0) {
        this.text.delete(prefix, deleteLength)
      }
      const insertion = value.slice(prefix, value.length - suffix)
      if (insertion.length > 0) {
        this.text.insert(prefix, insertion)
      }
    })
  }

  synchronize(): Promise<number> {
    if (this.closed) {
      return Promise.reject(new Error('Cannot synchronize a closed Yjs document session'))
    }
    this.syncRequested = true
    if (this.syncRun) {
      return this.syncRun
    }
    this.syncRun = this.runSynchronization().finally(() => {
      this.syncRun = undefined
    })
    return this.syncRun
  }

  waitForLocalPersistence(): Promise<void> {
    return this.flushLocalWrites()
  }

  async close(): Promise<void> {
    if (this.closed) {
      return
    }
    this.closed = true
    this.document.off('update', this.handleUpdate)
    this.text.unobserve(this.handleTextChange)
    this.textListeners.clear()
    await Promise.all([...this.pendingWrites].map((write) => write.catch(() => undefined)))
    this.document.destroy()
  }

  private async flushLocalWrites(): Promise<void> {
    while (this.pendingWrites.size > 0) {
      await Promise.all([...this.pendingWrites])
    }
    if (this.persistenceError) {
      throw this.persistenceError
    }
  }

  private async applyServerSync(): Promise<number> {
    const result = await this.api.synchronizeYjsDocument(
      this.workspaceId,
      this.documentId,
      bytesToBase64(Y.encodeStateVector(this.document)),
    )
    const missingUpdate = base64ToBytes(result.update)
    if (missingUpdate.byteLength > 0) {
      Y.applyUpdate(this.document, missingUpdate, REMOTE_ORIGIN)
    }
    return result.sequence
  }

  private async runSynchronization(): Promise<number> {
    let latestSequence: number
    do {
      this.syncRequested = false
      await this.flushLocalWrites()
      await this.applyServerSync()

      while (true) {
        const queuedUpdates = (await listYjsUpdates(this.database, this.documentId)).filter(
          (update) => update.deliveryStatus !== 'acknowledged',
        )
        if (queuedUpdates.length === 0) {
          break
        }
        for (const update of queuedUpdates) {
          const receipt = await this.api.submitYjsUpdate(
            this.workspaceId,
            this.documentId,
            update.clientUpdateId,
            update.updateBytes,
          )
          if (
            receipt.documentId !== this.documentId ||
            receipt.clientUpdateId !== update.clientUpdateId
          ) {
            throw new Error('Yjs API returned a receipt for a different local update')
          }
          await acknowledgeYjsUpdate(
            this.database,
            this.documentId,
            update.clientUpdateId,
            receipt.sequence,
          )
        }
      }

      await this.flushLocalWrites()
      latestSequence = await this.applyServerSync()
      await persistYjsSnapshotAndPruneAcknowledged(
        this.database,
        this.documentId,
        Y.encodeStateAsUpdate(this.document),
        latestSequence,
      )
    } while (this.syncRequested && !this.closed)
    return latestSequence
  }
}
