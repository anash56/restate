import { useState, type FormEvent, type JSX } from 'react'
import {
  SAVED_CONTEXT_LIMITS,
  type SavedContextV1,
  type SavedNextActionV1,
  type SavedResourceV1,
} from '@restate/contracts'
import '../styles/saved-context-editor.css'

interface SavedContextEditorProps {
  context: SavedContextV1
  onChange(next: SavedContextV1): void
  disabled?: boolean
}

function orderedEntries<T extends { createdAt: string }>(items: Record<string, T>) {
  return Object.entries(items).sort(([leftId, left], [rightId, right]) => {
    const byCreatedAt = left.createdAt.localeCompare(right.createdAt)
    return byCreatedAt || leftId.localeCompare(rightId)
  })
}

function makeId(): string {
  if (!globalThis.crypto?.randomUUID) {
    throw new Error('A secure browser context is required to create a saved item.')
  }
  return globalThis.crypto.randomUUID()
}

function nowIso(): string {
  return new Date().toISOString()
}

function safeResourceHref(value: string): string | null {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null
  } catch {
    return null
  }
}

export function SavedContextEditor({
  context,
  onChange,
  disabled = false,
}: SavedContextEditorProps): JSX.Element {
  const [resourceTitle, setResourceTitle] = useState('')
  const [resourceUrl, setResourceUrl] = useState('')
  const [resourceNote, setResourceNote] = useState('')
  const [actionTitle, setActionTitle] = useState('')
  const [resourceError, setResourceError] = useState('')
  const [actionError, setActionError] = useState('')

  function updateResource(id: string, patch: Partial<SavedResourceV1>): void {
    const existing = context.resources[id]
    if (!existing) return
    onChange({
      ...context,
      resources: {
        ...context.resources,
        [id]: { ...existing, ...patch, updatedAt: nowIso() },
      },
    })
  }

  function updateAction(id: string, patch: Partial<SavedNextActionV1>): void {
    const existing = context.nextActions[id]
    if (!existing) return
    onChange({
      ...context,
      nextActions: {
        ...context.nextActions,
        [id]: { ...existing, ...patch, updatedAt: nowIso() },
      },
    })
  }

  function addResource(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    setResourceError('')
    if (Object.keys(context.resources).length >= SAVED_CONTEXT_LIMITS.resources) {
      setResourceError(`You can save up to ${SAVED_CONTEXT_LIMITS.resources} resources.`)
      return
    }

    const title = resourceTitle.trim()
    const url = resourceUrl.trim()
    try {
      const parsedUrl = new URL(url)
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error('Use an HTTP or HTTPS link.')
      }
      if (!title) throw new Error('Add a title for this resource.')
      if (title.length > SAVED_CONTEXT_LIMITS.resourceTitleLength) {
        throw new Error(`Resource titles must be ${SAVED_CONTEXT_LIMITS.resourceTitleLength} characters or fewer.`)
      }
      if (url.length > SAVED_CONTEXT_LIMITS.resourceUrlLength) {
        throw new Error(`Resource URLs must be ${SAVED_CONTEXT_LIMITS.resourceUrlLength} characters or fewer.`)
      }
      if (resourceNote.length > SAVED_CONTEXT_LIMITS.resourceNoteLength) {
        throw new Error(`Resource notes must be ${SAVED_CONTEXT_LIMITS.resourceNoteLength} characters or fewer.`)
      }

      const timestamp = nowIso()
      const resource: SavedResourceV1 = {
        title,
        url: parsedUrl.toString(),
        note: resourceNote,
        createdAt: timestamp,
        updatedAt: timestamp,
      }
      onChange({
        ...context,
        resources: { ...context.resources, [makeId()]: resource },
      })
      setResourceTitle('')
      setResourceUrl('')
      setResourceNote('')
    } catch (error) {
      setResourceError(error instanceof Error ? error.message : 'The resource could not be added.')
    }
  }

  function addAction(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    setActionError('')
    if (Object.keys(context.nextActions).length >= SAVED_CONTEXT_LIMITS.nextActions) {
      setActionError(`You can create up to ${SAVED_CONTEXT_LIMITS.nextActions} next actions.`)
      return
    }

    const title = actionTitle.trim()
    if (!title) {
      setActionError('Add a title for this action.')
      return
    }
    if (title.length > SAVED_CONTEXT_LIMITS.nextActionTitleLength) {
      setActionError(`Action titles must be ${SAVED_CONTEXT_LIMITS.nextActionTitleLength} characters or fewer.`)
      return
    }

    const timestamp = nowIso()
    const action: SavedNextActionV1 = {
      title,
      completed: false,
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
    }
    onChange({ ...context, nextActions: { ...context.nextActions, [makeId()]: action } })
    setActionTitle('')
  }

  return (
    <div className="saved-context-editor">
      <section className="saved-context-section" aria-labelledby="saved-context-overview-title">
        <div className="saved-context-section-heading">
          <div>
            <p className="saved-context-kicker">Workspace overview</p>
            <h3 id="saved-context-overview-title">Keep the important context close</h3>
          </div>
          <span className="saved-context-version">Saved context · v1</span>
        </div>

        <label className="saved-context-field">
          <span>Purpose</span>
          <input
            id="saved-context-purpose"
            value={context.purpose}
            maxLength={SAVED_CONTEXT_LIMITS.purposeLength}
            disabled={disabled}
            placeholder="What is this workspace for?"
            onChange={(event) => onChange({ ...context, purpose: event.target.value })}
          />
          <small>{context.purpose.length}/{SAVED_CONTEXT_LIMITS.purposeLength}</small>
        </label>

        <label className="saved-context-field">
          <span>Current focus</span>
          <textarea
            value={context.currentFocus}
            maxLength={SAVED_CONTEXT_LIMITS.currentFocusLength}
            rows={2}
            disabled={disabled}
            placeholder="What are you working on right now?"
            onChange={(event) => onChange({ ...context, currentFocus: event.target.value })}
          />
          <small>{context.currentFocus.length}/{SAVED_CONTEXT_LIMITS.currentFocusLength}</small>
        </label>

        <label className="saved-context-field">
          <span>Notes</span>
          <textarea
            value={context.notes}
            maxLength={SAVED_CONTEXT_LIMITS.notesLength}
            rows={6}
            disabled={disabled}
            placeholder="Decisions, constraints, useful context, or details you will need when you return..."
            onChange={(event) => onChange({ ...context, notes: event.target.value })}
          />
          <small>{context.notes.length.toLocaleString()}/{SAVED_CONTEXT_LIMITS.notesLength.toLocaleString()}</small>
        </label>
      </section>

      <section className="saved-context-section" aria-labelledby="saved-context-resources-title">
        <div className="saved-context-section-heading">
          <div>
            <p className="saved-context-kicker">Reference material</p>
            <h3 id="saved-context-resources-title">Resources</h3>
            <p className="saved-context-description">Keep the links and references that help you pick up where you left off.</p>
          </div>
          <span className="saved-context-count">{Object.keys(context.resources).length}/{SAVED_CONTEXT_LIMITS.resources}</span>
        </div>

        <div className="saved-context-item-list">
          {orderedEntries(context.resources).map(([id, resource]) => {
            const href = safeResourceHref(resource.url)
            return (
              <article className="saved-context-item" key={id}>
                <div className="saved-context-item-topline">
                  <span className="saved-context-item-icon" aria-hidden="true">↗</span>
                  <div className="saved-context-item-actions">
                    {href && (
                      <a
                        className="saved-context-open-link"
                        href={href}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        Open resource
                      </a>
                    )}
                    <button
                      className="saved-context-remove"
                      type="button"
                      disabled={disabled}
                      aria-label={`Remove ${resource.title}`}
                      onClick={() => {
                        const { [id]: removed, ...remaining } = context.resources
                        void removed
                        onChange({ ...context, resources: remaining })
                      }}
                    >
                      Remove
                    </button>
                  </div>
                </div>
                <label className="saved-context-field">
                  <span>Title</span>
                  <input
                    value={resource.title}
                    maxLength={SAVED_CONTEXT_LIMITS.resourceTitleLength}
                    disabled={disabled}
                    onChange={(event) => updateResource(id, { title: event.target.value })}
                  />
                </label>
                <label className="saved-context-field">
                  <span>URL</span>
                  <input
                    type="url"
                    value={resource.url}
                    maxLength={SAVED_CONTEXT_LIMITS.resourceUrlLength}
                    disabled={disabled}
                    onChange={(event) => updateResource(id, { url: event.target.value })}
                  />
                </label>
                <label className="saved-context-field">
                  <span>Why it matters</span>
                  <textarea
                    value={resource.note}
                    maxLength={SAVED_CONTEXT_LIMITS.resourceNoteLength}
                    rows={2}
                    disabled={disabled}
                    onChange={(event) => updateResource(id, { note: event.target.value })}
                  />
                </label>
              </article>
            )
          })}
          {Object.keys(context.resources).length === 0 && (
            <p className="saved-context-empty">No resources saved yet. Add a useful link below.</p>
          )}
        </div>

        <form className="saved-context-add-form" onSubmit={addResource}>
          <h4>Add a resource</h4>
          <div className="saved-context-add-grid">
            <label className="saved-context-field">
              <span>Title</span>
              <input value={resourceTitle} maxLength={SAVED_CONTEXT_LIMITS.resourceTitleLength} disabled={disabled} required placeholder="API documentation" onChange={(event) => setResourceTitle(event.target.value)} />
            </label>
            <label className="saved-context-field">
              <span>URL</span>
              <input value={resourceUrl} type="url" maxLength={SAVED_CONTEXT_LIMITS.resourceUrlLength} disabled={disabled} required placeholder="https://..." onChange={(event) => setResourceUrl(event.target.value)} />
            </label>
          </div>
          <label className="saved-context-field">
            <span>Note (optional)</span>
            <input value={resourceNote} maxLength={SAVED_CONTEXT_LIMITS.resourceNoteLength} disabled={disabled} placeholder="What should you remember about this link?" onChange={(event) => setResourceNote(event.target.value)} />
          </label>
          {resourceError && <p className="saved-context-inline-error" role="alert">{resourceError}</p>}
          <button className="saved-context-add-button" type="submit" disabled={disabled || Object.keys(context.resources).length >= SAVED_CONTEXT_LIMITS.resources}>Add resource</button>
        </form>
      </section>

      <section className="saved-context-section" aria-labelledby="saved-context-actions-title">
        <div className="saved-context-section-heading">
          <div>
            <p className="saved-context-kicker">Pick up momentum</p>
            <h3 id="saved-context-actions-title">Next actions</h3>
            <p className="saved-context-description">A small, honest list of what should happen next.</p>
          </div>
          <span className="saved-context-count">{Object.keys(context.nextActions).length}/{SAVED_CONTEXT_LIMITS.nextActions}</span>
        </div>

        <ul className="saved-context-action-list">
          {orderedEntries(context.nextActions).map(([id, action]) => (
            <li key={id} className={action.completed ? 'is-complete' : ''}>
              <input
                type="checkbox"
                checked={action.completed}
                disabled={disabled}
                aria-label={`Mark ${action.title} ${action.completed ? 'incomplete' : 'complete'}`}
                onChange={(event) => {
                  const completed = event.target.checked
                  updateAction(id, { completed, completedAt: completed ? nowIso() : null })
                }}
              />
              <input
                className="saved-context-action-title"
                value={action.title}
                maxLength={SAVED_CONTEXT_LIMITS.nextActionTitleLength}
                disabled={disabled}
                aria-label="Next action title"
                onChange={(event) => updateAction(id, { title: event.target.value })}
              />
              <button
                className="saved-context-remove"
                type="button"
                disabled={disabled}
                aria-label={`Remove action ${action.title}`}
                onClick={() => {
                  const { [id]: removed, ...remaining } = context.nextActions
                  void removed
                  onChange({ ...context, nextActions: remaining })
                }}
              >
                Remove
              </button>
            </li>
          ))}
          {Object.keys(context.nextActions).length === 0 && (
            <li className="saved-context-empty-action">No next actions yet. Add one small step.</li>
          )}
        </ul>

        <form className="saved-context-add-action" onSubmit={addAction}>
          <label className="saved-context-field">
            <span>Add a next action</span>
            <input value={actionTitle} maxLength={SAVED_CONTEXT_LIMITS.nextActionTitleLength} disabled={disabled} required placeholder="e.g. Review the API error handling" onChange={(event) => setActionTitle(event.target.value)} />
          </label>
          {actionError && <p className="saved-context-inline-error" role="alert">{actionError}</p>}
          <button className="saved-context-add-button" type="submit" disabled={disabled || Object.keys(context.nextActions).length >= SAVED_CONTEXT_LIMITS.nextActions}>Add action</button>
        </form>
      </section>
    </div>
  )
}
