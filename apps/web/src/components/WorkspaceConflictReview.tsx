import { useEffect, useState, type JSX } from 'react'
import {
  parseArrayIndex,
  parseJsonPointer,
  type JsonObject,
  type JsonValue,
} from '@restate/contracts'
import type { SyncConflictRecord } from '../persistence/database.js'
import '../styles/workspace-conflict-review.css'

type ConflictChoice = 'server' | 'local'
type MaybeJsonValue = JsonValue | typeof MISSING

const MISSING = Symbol('missing-json-value')

interface WorkspaceConflictReviewProps {
  conflict: SyncConflictRecord
  canResolve: boolean
  isResolving: boolean
  isRefreshing: boolean
  onResolve(state: JsonObject): void
  onRefresh(): void
}

function isJsonObject(value: MaybeJsonValue): value is JsonObject {
  return value !== MISSING && value !== null && typeof value === 'object' && !Array.isArray(value)
}


function sameValue(left: MaybeJsonValue, right: MaybeJsonValue): boolean {
  if (left === MISSING || right === MISSING) {
    return left === right
  }

  if (left === right) return true

  if (left === null || right === null) {
    return left === right
  }

  if (typeof left !== typeof right) return false

  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false
    if (left.length !== right.length) return false

    return left.every((value, index) =>
      sameValue(value, right[index] as JsonValue),
    )
  }

  if (typeof left === 'object' && typeof right === 'object') {
    const leftObject = left as JsonObject
    const rightObject = right as JsonObject

    const leftKeys = Object.keys(leftObject).sort()
    const rightKeys = Object.keys(rightObject).sort()

    if (leftKeys.length !== rightKeys.length) return false

    return leftKeys.every(
      (key, index) =>
        key === rightKeys[index] &&
        sameValue(leftObject[key], rightObject[key]),
    )
  }

  return left === right
}


function cloneValue(value: MaybeJsonValue): MaybeJsonValue {
  if (value === MISSING || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => cloneValue(item) as JsonValue)

  const clone: JsonObject = {}
  for (const [key, child] of Object.entries(value)) {
    Object.defineProperty(clone, key, {
      value: cloneValue(child),
      enumerable: true,
      configurable: true,
      writable: true,
    })
  }
  return clone
}

function readPointer(value: MaybeJsonValue, segments: readonly string[]): MaybeJsonValue {
  let current = value
  for (const segment of segments) {
    if (current === MISSING) return MISSING
    if (Array.isArray(current)) {
      const index = parseArrayIndex(segment)
      const child = index < current.length ? current[index] : undefined
      current = child === undefined ? MISSING : child
      continue
    }
    if (isJsonObject(current) && Object.hasOwn(current, segment)) {
      const child = current[segment]
      current = child === undefined ? MISSING : child
      continue
    }
    return MISSING
  }
  return current
}

function escapePointerSegment(value: string): string {
  return value.replace(/~/g, '~0').replace(/\//g, '~1')
}

function pointerFromSegments(segments: readonly string[]): string {
  return segments.length === 0 ? '' : `/${segments.map(escapePointerSegment).join('/')}`
}

function mergeThreeWays(
  base: MaybeJsonValue,
  server: MaybeJsonValue,
  local: MaybeJsonValue,
  segments: readonly string[],
  conflictPaths: ReadonlySet<string>,
  choices: Record<string, ConflictChoice>,
): MaybeJsonValue {
  const pointer = pointerFromSegments(segments)

  if (conflictPaths.has(pointer)) {
    const choice = choices[pointer]
    if (!choice) {
      throw new Error(`Choose either the server or local value for ${pointer}.`)
    }
    return cloneValue(choice === 'server' ? server : local)
  }

  if (sameValue(server, base)) return cloneValue(local)
  if (sameValue(local, base)) return cloneValue(server)
  if (sameValue(server, local)) return cloneValue(server)

  if (isJsonObject(base) && isJsonObject(server) && isJsonObject(local)) {
    const merged: JsonObject = {}
    const keys = new Set([
      ...Object.keys(base),
      ...Object.keys(server),
      ...Object.keys(local),
    ])
    for (const key of keys) {
      const next = mergeThreeWays(
        Object.hasOwn(base, key) && base[key] !== undefined ? base[key] : MISSING,
        Object.hasOwn(server, key) && server[key] !== undefined ? server[key] : MISSING,
        Object.hasOwn(local, key) && local[key] !== undefined ? local[key] : MISSING,
        [...segments, key],
        conflictPaths,
        choices,
      )
      if (next !== MISSING) {
        Object.defineProperty(merged, key, {
          value: next,
          enumerable: true,
          configurable: true,
          writable: true,
        })
      }
    }
    return merged
  }

  throw new Error(
    `A concurrent change at ${pointer || '/'} is not covered by the conflict list. Refresh the server candidate before resolving.`,
  )
}

/**
 * Applies a three-way merge: non-conflicting changes from either side are kept,
 * while each server-reported conflict requires an explicit server/local choice.
 */
export function buildConflictResolution(
  conflict: SyncConflictRecord,
  choices: Record<string, ConflictChoice>,
): JsonObject {
  if (!conflict.serverState) {
    throw new Error('The current server candidate is not available. Refresh it before resolving.')
  }
  if (conflict.conflictingPaths.length === 0) {
    throw new Error('This conflict has no reviewable paths. Refresh the server candidate.')
  }

  const conflictPaths = new Set(conflict.conflictingPaths)
  for (const path of conflictPaths) parseJsonPointer(path)

  const result = mergeThreeWays(
    conflict.baseState,
    conflict.serverState,
    conflict.localState,
    [],
    conflictPaths,
    choices,
  )
  if (!isJsonObject(result)) {
    throw new Error('The merged workspace must remain a JSON object.')
  }
  return result
}

function readablePath(pointer: string): string {
  return parseJsonPointer(pointer)
    .map((segment) => {
      if (segment === 'nextActions') return 'Next actions'
      if (segment === 'resources') return 'Resources'
      return segment.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/^./, (first) => first.toUpperCase())
    })
    .join(' / ')
}

function formatCandidate(value: MaybeJsonValue): string {
  if (value === MISSING) return 'Value not present'
  if (typeof value === 'string') return value.length > 0 ? value : '(empty text)'
  return JSON.stringify(value, null, 2)
}

function CandidateValue({ label, value }: { label: string; value: MaybeJsonValue }): JSX.Element {
  return (
    <div className="workspace-conflict-candidate-value">
      <strong>{label}</strong>
      <pre>{formatCandidate(value)}</pre>
    </div>
  )
}

export function WorkspaceConflictReview({
  conflict,
  canResolve,
  isResolving,
  isRefreshing,
  onResolve,
  onRefresh,
}: WorkspaceConflictReviewProps): JSX.Element {
  const [choices, setChoices] = useState<Record<string, ConflictChoice>>({})
  const [error, setError] = useState('')
  const disabled = isResolving || isRefreshing
  const allConflictsReviewed = conflict.conflictingPaths.every((path) => choices[path] !== undefined)

  useEffect(() => {
    setChoices({})
    setError('')
  }, [conflict.operationId, conflict.serverVersion])

  function submitResolution(): void {
  setError('')
  try {
    const proposedState = buildConflictResolution(conflict, choices)
    onResolve(proposedState)
  } catch (resolutionError) {
    console.error('CONFLICT RESOLUTION ERROR:', resolutionError)
    console.error('CONFLICT DATA:', conflict)
    console.error('CONFLICT CHOICES:', choices)

    setError(
      resolutionError instanceof Error
        ? resolutionError.message
        : 'The conflict could not be prepared.',
    )
  }
}

  return (
    <section
      className="conflict-panel workspace-conflict-review"
      aria-labelledby={`conflict-${conflict.operationId}`}
      aria-busy={disabled}
      role="region"
    >
      <p className="eyebrow">Synchronization paused</p>
      <h2 id={`conflict-${conflict.operationId}`}>Review and resolve this conflict</h2>
      <p>
        ReState kept the starting, server, and local candidates. Non-conflicting edits are merged automatically.
        Choose which value to keep for every overlapping field. Your resolution is submitted as a new operation;
        the original operation is not overwritten.
      </p>

      <div className="workspace-conflict-version-summary">
        <span>Starting version <strong>v{conflict.baseVersion}</strong></span>
        <span>Server candidate <strong>v{conflict.serverVersion}</strong></span>
        <span>Conflicts <strong>{conflict.conflictingPaths.length}</strong></span>
      </div>

      <div className="workspace-conflict-fields">
        {conflict.conflictingPaths.map((path, index) => {
          const segments = parseJsonPointer(path)
          const choiceName = `conflict-choice-${conflict.operationId}-${index}`
          const baseValue = readPointer(conflict.baseState, segments)
          const serverValue = conflict.serverState
            ? readPointer(conflict.serverState, segments)
            : MISSING
          const localValue = readPointer(conflict.localState, segments)
          return (
            <fieldset className="workspace-conflict-field" key={path} disabled={disabled || !conflict.serverState}>
              <legend>{readablePath(path)}</legend>
              <code className="workspace-conflict-pointer">{path}</code>
              <div className="workspace-conflict-candidate-grid">
                <CandidateValue label={`Starting · v${conflict.baseVersion}`} value={baseValue} />
                <CandidateValue label={`Server · v${conflict.serverVersion}`} value={serverValue} />
                <CandidateValue label="Local candidate" value={localValue} />
              </div>
              <div className="workspace-conflict-choice-row" role="radiogroup" aria-label={`Choose a value for ${path}`}>
                <label>
                  <input
                    type="radio"
                    name={choiceName}
                    value="server"
                    checked={choices[path] === 'server'}
                    aria-label={`Use server value for ${path}`}
                    onChange={() => setChoices((current) => ({ ...current, [path]: 'server' }))}
                  />
                  Use server value
                </label>
                <label>
                  <input
                    type="radio"
                    name={choiceName}
                    value="local"
                    checked={choices[path] === 'local'}
                    aria-label={`Use local value for ${path}`}
                    onChange={() => setChoices((current) => ({ ...current, [path]: 'local' }))}
                  />
                  Use local value
                </label>
              </div>
            </fieldset>
          )
        })}
      </div>

      {!conflict.serverState && (
        <p className="field-note" role="status">The current server candidate is unavailable. Refresh it before resolving.</p>
      )}
      {error && <p className="message message--error" role="alert">{error}</p>}
      <p className="field-note">
        {allConflictsReviewed
          ? 'All overlapping fields have a selected value. Review the candidates above before saving.'
          : `Choose a server or local value for ${conflict.conflictingPaths.length - Object.keys(choices).length} remaining conflict(s).`}
      </p>

      <div className="editor-actions conflict-resolution-actions">
        <button
          type="button"
          disabled={!canResolve || !allConflictsReviewed || disabled}
          onClick={submitResolution}
        >
          {isResolving ? 'Resolving…' : 'Save merged version and resume sync'}
        </button>
        <button
          type="button"
          className="button-secondary"
          disabled={disabled || !canResolve}
          onClick={onRefresh}
        >
          {isRefreshing ? 'Refreshing…' : 'Refresh server candidate'}
        </button>
        <button
          type="button"
          className="button-secondary"
          disabled={disabled || Object.keys(choices).length === 0}
          onClick={() => {
            setChoices({})
            setError('')
          }}
        >
          Clear choices
        </button>
      </div>
    </section>
  )
}
