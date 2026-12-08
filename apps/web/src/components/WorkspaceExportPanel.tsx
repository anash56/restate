import { useEffect, useState, type JSX } from 'react'
import type { WorkspaceApiClient, WorkspaceExportStatus } from '../api/client.js'
import '../styles/workspace-export.css'

interface WorkspaceExportPanelProps {
  api: WorkspaceApiClient
  workspaceId: string
  selectedVersion: number | null
  disabled?: boolean
}

function readableError(error: unknown): string {
  return error instanceof Error ? error.message : 'The export could not be completed.'
}

export function WorkspaceExportPanel({
  api,
  workspaceId,
  selectedVersion,
  disabled = false,
}: WorkspaceExportPanelProps): JSX.Element {
  const [exportStatus, setExportStatus] = useState<WorkspaceExportStatus | null>(null)
  const [isStarting, setIsStarting] = useState(false)
  const [isDownloading, setIsDownloading] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!exportStatus || exportStatus.status !== 'pending') return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const poll = async (): Promise<void> => {
      try {
        const next = await api.getWorkspaceExport(exportStatus.exportId)
        if (cancelled) return
        setExportStatus(next)
        if (next.status === 'pending') {
          timer = setTimeout(() => void poll(), 1500)
        }
      } catch (pollError) {
        if (cancelled) return
        setError(readableError(pollError))
        timer = setTimeout(() => void poll(), 3000)
      }
    }

    timer = setTimeout(() => void poll(), 1000)
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [api, exportStatus])

  async function startExport(): Promise<void> {
    if (selectedVersion === null || disabled || isStarting) return
    setIsStarting(true)
    setError('')
    setExportStatus(null)
    try {
      const created = await api.createWorkspaceExport(workspaceId, selectedVersion)
      const status = await api.getWorkspaceExport(created.exportId)
      setExportStatus(status)
    } catch (startError) {
      setError(readableError(startError))
    } finally {
      setIsStarting(false)
    }
  }

  async function downloadExport(): Promise<void> {
    if (!exportStatus || exportStatus.status !== 'completed' || isDownloading) return
    setIsDownloading(true)
    setError('')
    try {
      const blob = await api.downloadWorkspaceExport(exportStatus.exportId)
      const objectUrl = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = objectUrl
      anchor.download = `${exportStatus.exportId}.json`
      anchor.style.display = 'none'
      document.body.append(anchor)
      anchor.click()
      anchor.remove()
      URL.revokeObjectURL(objectUrl)
    } catch (downloadError) {
      setError(readableError(downloadError))
    } finally {
      setIsDownloading(false)
    }
  }

  return (
    <section className="workspace-export-panel" aria-labelledby="workspace-export-title" aria-busy={isStarting || isDownloading}>
      <div className="workspace-export-copy">
        <p className="eyebrow">PORTABLE BACKUP</p>
        <h3 id="workspace-export-title">Export saved revision</h3>
        <p>
          {selectedVersion === null
            ? 'Preview a saved version to enable its export.'
            : `Create a JSON backup of saved revision v${selectedVersion}.`}
        </p>
      </div>
      <div className="workspace-export-actions">
        <button
          type="button"
          className="workspace-export-start"
          disabled={selectedVersion === null || disabled || isStarting}
          onClick={() => void startExport()}
        >
          {isStarting ? 'Starting export…' : 'Export this revision'}
        </button>
        {exportStatus && (
          <div className="workspace-export-status" role="status" aria-live="polite">
            <span className={`workspace-export-indicator is-${exportStatus.status}`} aria-hidden="true" />
            <span>
              {exportStatus.status === 'pending' && 'Preparing your JSON export…'}
              {exportStatus.status === 'completed' && `Revision v${exportStatus.revisionVersion} is ready to download.`}
              {exportStatus.status === 'failed' && `Export failed${exportStatus.errorCode ? ` (${exportStatus.errorCode})` : ''}.`}
            </span>
            {exportStatus.status === 'completed' && exportStatus.downloadUrl && (
              <button
                type="button"
                className="workspace-export-download"
                disabled={isDownloading}
                onClick={() => void downloadExport()}
              >
                {isDownloading ? 'Downloading…' : 'Download JSON'}
              </button>
            )}
            {exportStatus.status === 'failed' && (
              <button type="button" className="workspace-export-retry" onClick={() => void startExport()}>
                Try again
              </button>
            )}
          </div>
        )}
      </div>
      {error && <p className="workspace-export-error" role="alert">{error}</p>}
      {disabled && selectedVersion !== null && (
        <p className="workspace-export-note">Save or discard local edits before exporting a saved revision.</p>
      )}
    </section>
  )
}
