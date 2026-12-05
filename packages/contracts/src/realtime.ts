import { z } from 'zod'
import {
  DocumentIdSchema,
  OperationIdSchema,
  PositiveVersionSchema,
  WorkspaceIdSchema,
} from './schemas.js'

export const WorkspaceRoomRequestSchema = z
  .object({ workspaceId: WorkspaceIdSchema })
  .strict()

export const WorkspaceRoomAcknowledgementSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }).strict(),
  z
    .object({
      ok: z.literal(false),
      code: z.enum([
        'INVALID_EVENT_PAYLOAD',
        'WORKSPACE_NOT_FOUND',
        'SERVER_UNAVAILABLE',
      ]),
    })
    .strict(),
])

export const WorkspaceChangedEventSchema = z
  .object({
    eventType: z.literal('workspace:changed'),
    workspaceId: WorkspaceIdSchema,
    version: PositiveVersionSchema,
    operationId: OperationIdSchema,
  })
  .strict()

export const WorkspaceAccessRevokedEventSchema = z
  .object({
    eventType: z.literal('workspace:access-revoked'),
    workspaceId: WorkspaceIdSchema,
  })
  .strict()

export const YjsChangedEventSchema = z
  .object({
    eventType: z.literal('yjs:changed'),
    workspaceId: WorkspaceIdSchema,
    documentId: DocumentIdSchema,
    sequence: z.number().int().safe().positive(),
    clientUpdateId: OperationIdSchema,
  })
  .strict()

export type WorkspaceRoomRequest = z.infer<typeof WorkspaceRoomRequestSchema>
export type WorkspaceRoomAcknowledgement = z.infer<
  typeof WorkspaceRoomAcknowledgementSchema
>
export type WorkspaceChangedEvent = z.infer<typeof WorkspaceChangedEventSchema>
export type WorkspaceAccessRevokedEvent = z.infer<
  typeof WorkspaceAccessRevokedEventSchema
>
export type YjsChangedEvent = z.infer<typeof YjsChangedEventSchema>

export interface WorkspaceClientToServerEvents {
  'workspace:join': (
    payload: WorkspaceRoomRequest,
    acknowledge: (result: WorkspaceRoomAcknowledgement) => void,
  ) => void
  'workspace:leave': (
    payload: WorkspaceRoomRequest,
    acknowledge?: (result: WorkspaceRoomAcknowledgement) => void,
  ) => void
}

export interface WorkspaceServerToClientEvents {
  'workspace:changed': (event: WorkspaceChangedEvent) => void
  'workspace:access-revoked': (event: WorkspaceAccessRevokedEvent) => void
  'yjs:changed': (event: YjsChangedEvent) => void
}
