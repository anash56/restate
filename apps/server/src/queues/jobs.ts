import { z } from 'zod'

export const QUEUE_NAMES = {
  exports: 'restate-exports',
} as const

export const JOB_NAMES = {
  workspaceExport: 'workspace-export',
} as const

const UuidSchema = z.string().uuid()

export const WorkspaceExportOutboxPayloadSchema = z
  .object({
    exportId: UuidSchema,
    workspaceId: UuidSchema,
    revisionVersion: z.number().int().positive().safe(),
    format: z.literal('json'),
  })
  .strict()

export const WorkspaceExportJobSchema = WorkspaceExportOutboxPayloadSchema.extend({
  outboxJobId: UuidSchema,
  dispatchGeneration: z.string().regex(/^[1-9]\d*$/),
}).strict()

export type WorkspaceExportOutboxPayload = z.infer<
  typeof WorkspaceExportOutboxPayloadSchema
>
export type WorkspaceExportJob = z.infer<typeof WorkspaceExportJobSchema>
