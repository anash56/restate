import { z } from 'zod'
import { LIMITS } from './limits.js'
import { TimestampSchema } from './schemas.js'

export const SAVED_CONTEXT_LIMITS = {
  purposeLength: 300,
  currentFocusLength: 300,
  notesLength: 20_000,
  resourceTitleLength: 200,
  resourceNoteLength: 1_000,
  resourceUrlLength: 2_048,
  resources: 50,
  nextActionTitleLength: 300,
  nextActions: 100,
} as const

const ResourceUrlSchema = z
  .string()
  .min(1)
  .max(SAVED_CONTEXT_LIMITS.resourceUrlLength)
  .url()
  .superRefine((value, context) => {
    let protocol = ''
    try {
      protocol = new URL(value).protocol
    } catch {
      // The URL validator above reports malformed absolute URLs.
    }

    if (protocol !== 'http:' && protocol !== 'https:') {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Only absolute HTTP and HTTPS resource URLs are supported.',
      })
    }
  })

export const SavedResourceV1Schema = z
  .object({
    title: z.string().trim().min(1).max(SAVED_CONTEXT_LIMITS.resourceTitleLength),
    url: ResourceUrlSchema,
    note: z.string().max(SAVED_CONTEXT_LIMITS.resourceNoteLength),
    createdAt: TimestampSchema,
    updatedAt: TimestampSchema,
  })
  .strict()
  .superRefine((resource, context) => {
    if (Date.parse(resource.updatedAt) < Date.parse(resource.createdAt)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['updatedAt'],
        message: 'Resource updatedAt cannot be earlier than createdAt.',
      })
    }
  })

export const SavedNextActionV1Schema = z
  .object({
    title: z.string().trim().min(1).max(SAVED_CONTEXT_LIMITS.nextActionTitleLength),
    completed: z.boolean(),
    createdAt: TimestampSchema,
    updatedAt: TimestampSchema,
    completedAt: TimestampSchema.nullable(),
  })
  .strict()
  .superRefine((action, context) => {
    if (Date.parse(action.updatedAt) < Date.parse(action.createdAt)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['updatedAt'],
        message: 'Action updatedAt cannot be earlier than createdAt.',
      })
    }

    if (action.completed !== (action.completedAt !== null)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['completedAt'],
        message: 'Completed actions require completedAt; incomplete actions must have completedAt set to null.',
      })
    }

    if (action.completedAt !== null && Date.parse(action.completedAt) > Date.parse(action.updatedAt)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['completedAt'],
        message: 'Action completedAt cannot be later than updatedAt.',
      })
    }
  })

export const SavedContextV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    purpose: z.string().max(SAVED_CONTEXT_LIMITS.purposeLength),
    currentFocus: z.string().max(SAVED_CONTEXT_LIMITS.currentFocusLength),
    notes: z.string().max(SAVED_CONTEXT_LIMITS.notesLength),
    resources: z.record(z.string().uuid(), SavedResourceV1Schema),
    nextActions: z.record(z.string().uuid(), SavedNextActionV1Schema),
  })
  .strict()
  .superRefine((contextValue, context) => {
    const resourceCount = Object.keys(contextValue.resources).length
    const actionCount = Object.keys(contextValue.nextActions).length

    if (resourceCount > SAVED_CONTEXT_LIMITS.resources) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['resources'],
        message: `A workspace can contain at most ${SAVED_CONTEXT_LIMITS.resources} resources.`,
      })
    }

    if (actionCount > SAVED_CONTEXT_LIMITS.nextActions) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['nextActions'],
        message: `A workspace can contain at most ${SAVED_CONTEXT_LIMITS.nextActions} next actions.`,
      })
    }

    const serializedBytes = new TextEncoder().encode(JSON.stringify(contextValue)).byteLength
    if (serializedBytes > LIMITS.workspaceJsonBytes) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Saved context exceeds the maximum serialized workspace size.',
      })
    }
  })

export type SavedResourceV1 = z.infer<typeof SavedResourceV1Schema>
export type SavedNextActionV1 = z.infer<typeof SavedNextActionV1Schema>
export type SavedContextV1 = z.infer<typeof SavedContextV1Schema>

export type SavedContextInspection =
  | { status: 'empty'; context: SavedContextV1 }
  | { status: 'valid'; context: SavedContextV1 }
  | {
      status: 'legacy'
      reason: 'not-an-object' | 'unsupported-version' | 'invalid-shape'
    }

export function createEmptySavedContextV1(): SavedContextV1 {
  return {
    schemaVersion: 1,
    purpose: '',
    currentFocus: '',
    notes: '',
    resources: {},
    nextActions: {},
  }
}

/**
 * Classifies existing workspace state without mutating or migrating it.
 * Only an empty object is eligible for a safe first-edit initialization.
 */
export function inspectSavedContextV1(value: unknown): SavedContextInspection {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { status: 'legacy', reason: 'not-an-object' }
  }

  const record = value as Record<string, unknown>
  const keys = Object.keys(record)

  if (keys.length === 0) {
    return { status: 'empty', context: createEmptySavedContextV1() }
  }

  if (record.schemaVersion !== undefined && record.schemaVersion !== 1) {
    return { status: 'legacy', reason: 'unsupported-version' }
  }

  const parsed = SavedContextV1Schema.safeParse(value)
  if (!parsed.success) {
    return { status: 'legacy', reason: 'invalid-shape' }
  }

  return { status: 'valid', context: parsed.data }
}
