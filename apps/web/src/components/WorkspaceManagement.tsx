import { useCallback, useEffect, useRef, useState, type JSX } from 'react'
import type { WorkspaceApiClient } from '../api/client.js'
import '../styles/workspace-management.css'

interface WorkspaceManagementProps {
  api: WorkspaceApiClient
  workspaceId: string
  workspaceName: string
  canManage: boolean
  online: boolean
  onRenamed(name: string): void
}

export function WorkspaceManagement({
  api,
  workspaceId,
  workspaceName,
  canManage,
  online,
  onRenamed,
}: WorkspaceManagementProps): JSX.Element | null {
  const [name, setName] = useState(workspaceName)
  const [members, setMembers] = useState<
    Awaited<ReturnType<WorkspaceApiClient['listWorkspaceMembers']>>
  >([])
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [removing, setRemoving] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const requestSequence = useRef(0)

  const refresh = useCallback(async () => {
    if (!online || !canManage) {
      requestSequence.current += 1
      setMembers([])
      setLoading(false)
      return
    }

    const sequence = ++requestSequence.current
    setMembers([])
    setLoading(true)
    setError('')
    try {
      const nextMembers = await api.listWorkspaceMembers(workspaceId)
      if (sequence === requestSequence.current) {
        setMembers(nextMembers)
      }
    } catch (cause) {
      if (sequence === requestSequence.current) {
        setError(cause instanceof Error ? cause.message : 'Could not load workspace members.')
      }
    } finally {
      if (sequence === requestSequence.current) {
        setLoading(false)
      }
    }
  }, [api, canManage, online, workspaceId])

  useEffect(() => {
    setName(workspaceName)
  }, [workspaceId, workspaceName])

  useEffect(() => {
    void refresh()
    return () => {
      requestSequence.current += 1
    }
  }, [refresh])

  async function rename(): Promise<void> {
    const nextName = name.trim()
    if (!nextName || nextName === workspaceName || !online || saving) return

    setSaving(true)
    setError('')
    setNotice('')
    try {
      const result = await api.renameWorkspace(workspaceId, nextName)
      onRenamed(result.name)
      setName(result.name)
      setNotice('Workspace name updated.')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not rename workspace.')
    } finally {
      setSaving(false)
    }
  }

  async function removeMember(userId: string): Promise<void> {
    if (!online || removing !== null || !canManage) return
    if (!window.confirm('Remove this member from the workspace? They will lose access immediately.')) {
      return
    }

    setRemoving(userId)
    setError('')
    setNotice('')
    try {
      await api.removeWorkspaceMember(workspaceId, userId)
      setMembers((current) => current.filter((member) => member.userId !== userId))
      setNotice('Member removed. Their access has been revoked.')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not remove workspace member.')
    } finally {
      setRemoving(null)
    }
  }

  if (!canManage) return null

  return (
    <section className="workspace-management" aria-labelledby="workspace-management-title">
      <div className="workspace-management-heading">
        <div>
          <p className="eyebrow">OWNER CONTROLS</p>
          <h2 id="workspace-management-title">Workspace management</h2>
          <p className="field-note">Manage the workspace name and the people who can access it.</p>
        </div>
        <span className="workspace-management-count" aria-live="polite">
          {members.length} {members.length === 1 ? 'member' : 'members'}
        </span>
      </div>

      <form
        className="workspace-management-rename"
        onSubmit={(event) => {
          event.preventDefault()
          void rename()
        }}
      >
        <label htmlFor="workspace-management-name">Workspace name</label>
        <div className="form-row">
          <input
            id="workspace-management-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={120}
            required
            disabled={!online || saving}
          />
          <button
            type="submit"
            disabled={!online || saving || !name.trim() || name.trim() === workspaceName}
            aria-busy={saving}
          >
            {saving ? 'Saving…' : 'Save name'}
          </button>
        </div>
      </form>

      <div className="workspace-management-members">
        <div className="workspace-management-subheading">
          <h3>Members</h3>
          <button
            type="button"
            className="button-secondary"
            onClick={() => void refresh()}
            disabled={!online || loading}
          >
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>

        {!online && <p className="offline-note">Connect to manage workspace membership.</p>}
        {loading && <p className="field-note" role="status">Loading workspace members…</p>}
        {!loading && members.length === 0 && online && (
          <p className="field-note">No member records were returned.</p>
        )}
        {members.length > 0 && (
          <ul>
            {members.map((member) => (
              <li key={member.userId}>
                <div>
                  <strong>{member.userId}</strong>
                  <span>{member.role}</span>
                </div>
                {member.role !== 'owner' && (
                  <button
                    type="button"
                    className="button-danger"
                    onClick={() => void removeMember(member.userId)}
                    disabled={!online || removing !== null}
                    aria-busy={removing === member.userId}
                  >
                    {removing === member.userId ? 'Removing…' : 'Remove'}
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      {error && <p className="message message--error" role="alert">{error}</p>}
      {notice && <p className="message" role="status">{notice}</p>}
    </section>
  )
}
