import { z } from 'zod'

export const QUEUE_NAMES = {
  exports: 'restate-exports',
  yjsSnapshots: 'restate-yjs-snapshots',
} as const

export const JOB_NAMES = {
  workspaceExport: 'workspace-export',
  yjsSnapshot: 'yjs-snapshot',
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

export const YjsSnapshotOutboxPayloadSchema = z
  .object({
    documentId: UuidSchema,
    throughSequence: z.number().int().positive().safe(),
  })
  .strict()

export const YjsSnapshotJobSchema = YjsSnapshotOutboxPayloadSchema.extend({
  outboxJobId: UuidSchema,
  dispatchGeneration: z.string().regex(/^[1-9]\d*$/),
}).strict()

export type YjsSnapshotOutboxPayload = z.infer<typeof YjsSnapshotOutboxPayloadSchema>
export type YjsSnapshotJob = z.infer<typeof YjsSnapshotJobSchema>
