import {
  JsonPointerError,
  parseArrayIndex,
  parseJsonPointer,
  validateJsonPointerAgainstValue,
} from './json-pointer.js'
import { canonicalJsonStringify } from './canonical-hash.js'
import {
  WorkspaceStateSchema,
  type JsonChange,
  type JsonObject,
  type JsonValue,
} from './schemas.js'

const MISSING = Symbol('missing')
type MaybeValue = JsonValue | typeof MISSING

export class InvalidChangeError extends Error {}

export class InvalidWorkspaceStateError extends Error {}

export interface MergeConflict {
  conflictingPaths: string[]
  baseValues: Record<string, JsonValue>
  currentValues: Record<string, JsonValue>
  proposedValues: Record<string, JsonValue>
}

export type MergeResult =
  | { kind: 'merged'; state: JsonObject }
  | { kind: 'conflict'; conflict: MergeConflict }

function isObject(value: JsonValue): value is { [key: string]: JsonValue } {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sameValue(left: JsonValue, right: JsonValue): boolean {
  return canonicalJsonStringify(left) === canonicalJsonStringify(right)
}

function cloneJsonValue(value: JsonValue): JsonValue {
  if (Array.isArray(value)) {
    return value.map(cloneJsonValue)
  }

  if (isObject(value)) {
    const clone: JsonObject = {}
    for (const [key, child] of Object.entries(value)) {
      Object.defineProperty(clone, key, {
        value: cloneJsonValue(child),
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
    return clone
  }

  return value
}

function readPath(value: JsonValue, segments: readonly string[]): MaybeValue {
  let current: MaybeValue = value

  for (const segment of segments) {
    if (current === MISSING) {
      return MISSING
    }

    if (Array.isArray(current)) {
      const index = parseArrayIndex(segment)
      const child: JsonValue | undefined = index < current.length ? current[index] : undefined
      current = child === undefined ? MISSING : child
      continue
    }

    if (isObject(current) && Object.hasOwn(current, segment)) {
      const child = current[segment]
      current = child === undefined ? MISSING : child
      continue
    }

    return MISSING
  }

  return current
}

function setOrRemove(
  root: JsonObject,
  segments: readonly string[],
  change: JsonChange,
): void {
  let parent: JsonValue = root

  for (const segment of segments.slice(0, -1)) {
    if (Array.isArray(parent)) {
      const index = parseArrayIndex(segment)

      if (index >= parent.length) {
        throw new InvalidChangeError('JSON Pointer does not exist in the base state')
      }

      const child: JsonValue | undefined = parent[index]
      if (child === undefined) {
        throw new InvalidChangeError('JSON Pointer does not exist in the base state')
      }
      parent = child
      continue
    }

    if (!isObject(parent) || !Object.hasOwn(parent, segment)) {
      throw new InvalidChangeError('JSON Pointer does not exist in the base state')
    }

    const child: JsonValue | undefined = parent[segment]
    if (child === undefined) {
      throw new InvalidChangeError('JSON Pointer does not exist in the base state')
    }
    parent = child
  }

  const finalSegment = segments[segments.length - 1]
  if (finalSegment === undefined) {
    throw new InvalidChangeError('Root replacement is not supported')
  }

  if (Array.isArray(parent)) {
    const index = parseArrayIndex(finalSegment)

    if (change.op === 'set') {
      if (index > parent.length) {
        throw new InvalidChangeError('Array index is outside the array bounds')
      }

      if (index === parent.length) {
        parent.push(change.value)
      } else {
        parent[index] = change.value
      }
      return
    }

    if (index >= parent.length) {
      throw new InvalidChangeError('Array index is outside the array bounds')
    }

    parent.splice(index, 1)
    return
  }

  if (!isObject(parent)) {
    throw new InvalidChangeError('JSON Pointer traverses a non-container value')
  }

  if (change.op === 'set') {
    Object.defineProperty(parent, finalSegment, {
      value: change.value,
      enumerable: true,
      configurable: true,
      writable: true,
    })
  } else {
    if (!Object.hasOwn(parent, finalSegment)) {
      throw new InvalidChangeError('JSON Pointer does not exist in the base state')
    }
    delete parent[finalSegment]
  }
}

function applyChanges(base: JsonObject, changes: readonly JsonChange[]): JsonObject {
  const state = cloneJsonValue(base)
  if (!isObject(state)) {
    throw new InvalidChangeError('Workspace state must be a JSON object')
  }

  for (const change of changes) {
    try {
      validateJsonPointerAgainstValue(change.path, state, change.op === 'set')
      setOrRemove(state, parseJsonPointer(change.path), change)
    } catch (error) {
      if (error instanceof InvalidChangeError) {
        throw error
      }

      if (error instanceof JsonPointerError) {
        throw new InvalidChangeError(error.message)
      }

      throw error
    }
  }

  return state
}

function changedPaths(base: JsonValue, current: JsonValue): string[][] {
  const changes: string[][] = []

  function visit(left: MaybeValue, right: MaybeValue, path: string[]): void {
    if (left === MISSING && right === MISSING) {
      return
    }

    if (left !== MISSING && right !== MISSING && sameValue(left, right)) {
      return
    }

    if (left !== MISSING && right !== MISSING && isObject(left) && isObject(right)) {
      const keys = new Set([...Object.keys(left), ...Object.keys(right)])
      for (const key of keys) {
        const leftValue = left[key]
        const rightValue = right[key]
        visit(
          leftValue === undefined ? MISSING : leftValue,
          rightValue === undefined ? MISSING : rightValue,
          [...path, key],
        )
      }
      return
    }

    changes.push(path)
  }

  visit(base, current, [])
  return changes
}

function pathsOverlap(left: readonly string[], right: readonly string[]): boolean {
  const commonLength = Math.min(left.length, right.length)
  for (let index = 0; index < commonLength; index += 1) {
    if (left[index] !== right[index]) {
      return false
    }
  }
  return true
}

function validateState(state: JsonObject): JsonObject {
  const parsed = WorkspaceStateSchema.safeParse(state)
  if (!parsed.success) {
    throw new InvalidWorkspaceStateError('The resulting workspace state is invalid or too large')
  }
  return parsed.data
}

export function mergeWorkspaceChanges(
  base: JsonObject,
  current: JsonObject,
  changes: readonly JsonChange[],
): MergeResult {
  const proposed = validateState(applyChanges(base, changes))

  const remotelyChangedPaths = changedPaths(base, current)
  const proposedPaths = changes.map((change) => ({
    pointer: change.path,
    segments: parseJsonPointer(change.path),
  }))
  const conflicting = proposedPaths.filter(({ segments }) =>
    remotelyChangedPaths.some((remotePath) => pathsOverlap(segments, remotePath)),
  )

  if (conflicting.length > 0) {
    const conflictingPaths = [...new Set(conflicting.map(({ pointer }) => pointer))].sort()
    const baseValues: Record<string, JsonValue> = {}
    const currentValues: Record<string, JsonValue> = {}
    const proposedValues: Record<string, JsonValue> = {}

    for (const { pointer, segments } of conflicting) {
      const baseValue = readPath(base, segments)
      const currentValue = readPath(current, segments)
      const proposedValue = readPath(proposed, segments)
      if (baseValue !== MISSING) {
        baseValues[pointer] = baseValue
      }
      if (currentValue !== MISSING) {
        currentValues[pointer] = currentValue
      }
      if (proposedValue !== MISSING) {
        proposedValues[pointer] = proposedValue
      }
    }

    return {
      kind: 'conflict',
      conflict: { conflictingPaths, baseValues, currentValues, proposedValues },
    }
  }

  const merged = validateState(applyChanges(current, changes))
  return { kind: 'merged', state: merged }
}
