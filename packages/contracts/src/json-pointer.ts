import { LIMITS } from './limits.js'

export class JsonPointerError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'JsonPointerError'
  }
}

export function parseJsonPointer(pointer: string): string[] {
  if (pointer.length > LIMITS.maxJsonPointerLength) {
    throw new JsonPointerError('JSON Pointer exceeds the maximum length')
  }

  if (pointer === '') {
    return []
  }

  if (!pointer.startsWith('/')) {
    throw new JsonPointerError('JSON Pointer must be empty or start with "/"')
  }

  const rawSegments = pointer.slice(1).split('/')

  if (rawSegments.length > LIMITS.maxJsonPointerSegments) {
    throw new JsonPointerError('JSON Pointer exceeds the maximum depth')
  }

  return rawSegments.map((segment) => {
    if (/~(?![01])/.test(segment)) {
      throw new JsonPointerError('JSON Pointer contains an invalid escape sequence')
    }

    return segment.replace(/~1/g, '/').replace(/~0/g, '~')
  })
}

export function formatJsonPointer(segments: readonly string[]): string {
  if (segments.length > LIMITS.maxJsonPointerSegments) {
    throw new JsonPointerError('JSON Pointer exceeds the maximum depth')
  }

  const pointer = segments
    .map((segment) => `/${segment.replace(/~/g, '~0').replace(/\//g, '~1')}`)
    .join('')

  if (pointer.length > LIMITS.maxJsonPointerLength) {
    throw new JsonPointerError('JSON Pointer exceeds the maximum length')
  }

  return pointer
}

export function parseArrayIndex(segment: string): number {
  if (!/^(0|[1-9]\d*)$/.test(segment)) {
    throw new JsonPointerError('Array index must be a non-negative integer without leading zeros')
  }

  const index = Number(segment)

  if (!Number.isSafeInteger(index)) {
    throw new JsonPointerError('Array index exceeds the safe integer range')
  }

  return index
}

export function validateJsonPointerAgainstValue(
  pointer: string,
  value: unknown,
  allowMissingFinalSegment = false,
): void {
  const segments = parseJsonPointer(pointer)
  let current = value

  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]

    if (segment === undefined) {
      throw new JsonPointerError('JSON Pointer segment is missing')
    }

    const isFinal = index === segments.length - 1

    if (Array.isArray(current)) {
      const arrayIndex = parseArrayIndex(segment)

      if (arrayIndex >= current.length) {
        if (isFinal && allowMissingFinalSegment && arrayIndex === current.length) {
          return
        }

        throw new JsonPointerError('Array index is outside the array bounds')
      }

      current = current[arrayIndex]
      continue
    }

    if (current !== null && typeof current === 'object') {
      if (!Object.hasOwn(current, segment)) {
        if (isFinal && allowMissingFinalSegment) {
          return
        }

        throw new JsonPointerError('JSON Pointer does not exist in the supplied value')
      }

      current = (current as Record<string, unknown>)[segment]
      continue
    }

    throw new JsonPointerError('JSON Pointer traverses a non-container value')
  }
}
