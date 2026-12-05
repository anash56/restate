import { createHash } from 'node:crypto'
import { Prisma, type PrismaClient } from '@prisma/client'
import {
  DocumentIdSchema,
  LIMITS,
  WorkspaceIdSchema,
  YjsDocumentCreationSchema,
  YjsDocumentMetadataSchema,
  YjsStateVectorRequestSchema,
  YjsSyncResponseSchema,
  YjsUpdatePayloadSchema,
  type YjsChangedEvent,
  type YjsDocumentMetadata,
  type YjsSyncResponse,
  type YjsUpdateReceipt,
} from '@restate/contracts'
import * as Y from 'yjs'
import { ApiError } from '../http/errors.js'
import { lockAuthorizedWorkspace } from './workspace-access.js'

function toSafeSequence(value: bigint): number {
  const sequence = Number(value)
  if (!Number.isSafeInteger(sequence) || sequence < 0) {
    throw new Error('Stored Yjs sequence is outside the safe integer range')
  }
  return sequence
}

function hash(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

function requestHash(actorId: string, documentId: string, updateHash: string): string {
  return createHash('sha256')
    .update(`${actorId}\n${documentId}\n${updateHash}`, 'utf8')
    .digest('hex')
}

function invalidDocumentUpdate(): ApiError {
  return new ApiError(400, 'INVALID_DOCUMENT_UPDATE', 'The document update is invalid.')
}

function parseDocumentId(value: string): string {
  const parsed = DocumentIdSchema.safeParse(value)
  if (!parsed.success) {
    throw invalidDocumentUpdate()
  }
  return parsed.data
}

async function lockDocument(
  transaction: Prisma.TransactionClient,
  workspaceId: string,
  documentId: string,
  mode: 'share' | 'update',
): Promise<{ id: string; latestSequence: bigint; latestSnapshotSequence: bigint }> {
  const documents =
    mode === 'update'
      ? await transaction.$queryRaw<Array<{
          id: string
          latestSequence: bigint
          latestSnapshotSequence: bigint
        }>>`
          SELECT "id", "latest_sequence" AS "latestSequence",
            "latest_snapshot_sequence" AS "latestSnapshotSequence"
          FROM "yjs_documents"
          WHERE "id" = ${documentId}::uuid AND "workspace_id" = ${workspaceId}::uuid
          FOR UPDATE
        `
      : await transaction.$queryRaw<Array<{
          id: string
          latestSequence: bigint
          latestSnapshotSequence: bigint
        }>>`
          SELECT "id", "latest_sequence" AS "latestSequence",
            "latest_snapshot_sequence" AS "latestSnapshotSequence"
          FROM "yjs_documents"
          WHERE "id" = ${documentId}::uuid AND "workspace_id" = ${workspaceId}::uuid
          FOR SHARE
        `
  const document = documents[0]
  if (!document) {
    throw new ApiError(404, 'DOCUMENT_NOT_FOUND', 'Collaborative document was not found.')
  }
  return document
}

function documentMetadata(document: {
  id: string
  workspaceId: string
  name: string
  latestSequence: bigint
  latestSnapshotSequence: bigint
}): YjsDocumentMetadata {
  return YjsDocumentMetadataSchema.parse({
    id: document.id,
    workspaceId: document.workspaceId,
    name: document.name,
    latestSequence: toSafeSequence(document.latestSequence),
    latestSnapshotSequence: toSafeSequence(document.latestSnapshotSequence),
  })
}

export async function createYjsDocument(
  prisma: PrismaClient,
  workspaceId: string,
  actorId: string,
  input: unknown,
): Promise<YjsDocumentMetadata> {
  const parsedWorkspaceId = WorkspaceIdSchema.parse(workspaceId)
  const creation = YjsDocumentCreationSchema.safeParse(input)
  if (!creation.success) {
    throw new ApiError(400, 'INVALID_DOCUMENT', 'The collaborative document name is invalid.')
  }

  const document = await prisma.$transaction(async (transaction) => {
    await lockAuthorizedWorkspace(transaction, parsedWorkspaceId, actorId, 'edit', 'share')
    return transaction.yjsDocument.create({
      data: {
        workspaceId: parsedWorkspaceId,
        name: creation.data.name,
      },
    })
  })
  return documentMetadata(document)
}

export async function listYjsDocuments(
  prisma: PrismaClient,
  workspaceId: string,
  actorId: string,
): Promise<YjsDocumentMetadata[]> {
  const parsedWorkspaceId = WorkspaceIdSchema.parse(workspaceId)
  return prisma.$transaction(async (transaction) => {
    await lockAuthorizedWorkspace(transaction, parsedWorkspaceId, actorId, 'read', 'share')
    const documents = await transaction.yjsDocument.findMany({
      where: { workspaceId: parsedWorkspaceId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })
    return documents.map(documentMetadata)
  })
}

export async function synchronizeYjsDocument(
  prisma: PrismaClient,
  workspaceId: string,
  documentId: string,
  actorId: string,
  input: unknown,
): Promise<YjsSyncResponse> {
  const parsedWorkspaceId = WorkspaceIdSchema.parse(workspaceId)
  const parsedDocumentId = parseDocumentId(documentId)
  const request = YjsStateVectorRequestSchema.safeParse(input)
  if (!request.success || request.data.documentId !== parsedDocumentId) {
    throw invalidDocumentUpdate()
  }

  return prisma.$transaction(async (transaction) => {
    await lockAuthorizedWorkspace(transaction, parsedWorkspaceId, actorId, 'read', 'share')
    const document = await lockDocument(
      transaction,
      parsedWorkspaceId,
      parsedDocumentId,
      'share',
    )
    const snapshot = await transaction.yjsSnapshot.findFirst({
      where: {
        documentId: parsedDocumentId,
        throughSequence: { lte: document.latestSequence },
      },
      orderBy: { throughSequence: 'desc' },
    })
    const updates = await transaction.yjsUpdate.findMany({
      where: {
        documentId: parsedDocumentId,
        sequence: {
          gt: snapshot?.throughSequence ?? 0n,
          lte: document.latestSequence,
        },
      },
      orderBy: { sequence: 'asc' },
    })

    const serverDocument = new Y.Doc()
    if (snapshot) {
      Y.applyUpdate(serverDocument, snapshot.snapshotBytes)
    }
    for (const update of updates) {
      Y.applyUpdate(serverDocument, update.updateBytes)
    }

    const clientStateVector = new Uint8Array(Buffer.from(request.data.stateVector, 'base64'))
    const missingUpdate = Y.encodeStateAsUpdate(
      serverDocument,
      clientStateVector.byteLength === 0 ? new Uint8Array([0]) : clientStateVector,
    )
    if (missingUpdate.byteLength > LIMITS.maxYjsSyncResponseBytes) {
      throw new ApiError(
        413,
        'YJS_SYNC_TOO_LARGE',
        'The missing document state exceeds the synchronization response limit.',
      )
    }
    return YjsSyncResponseSchema.parse({
      documentId: parsedDocumentId,
      sequence: toSafeSequence(document.latestSequence),
      stateVector: Buffer.from(Y.encodeStateVector(serverDocument)).toString('base64'),
      update: Buffer.from(missingUpdate).toString('base64'),
    })
  })
}

export async function submitYjsUpdate(
  prisma: PrismaClient,
  workspaceId: string,
  documentId: string,
  actorId: string,
  input: unknown,
): Promise<{ receipt: YjsUpdateReceipt; event: YjsChangedEvent | null }> {
  const parsedWorkspaceId = WorkspaceIdSchema.parse(workspaceId)
  const parsedDocumentId = parseDocumentId(documentId)
  const parsed = YjsUpdatePayloadSchema.safeParse(input)
  if (!parsed.success || parsed.data.documentId !== parsedDocumentId) {
    throw invalidDocumentUpdate()
  }

  const updateBytes = new Uint8Array(Buffer.from(parsed.data.update, 'base64'))
  const updateHash = hash(updateBytes)
  const requestHashValue = requestHash(actorId, parsedDocumentId, updateHash)
  const snapshotInterval = Number(process.env.YJS_SNAPSHOT_INTERVAL ?? 100)
  if (!Number.isSafeInteger(snapshotInterval) || snapshotInterval < 1) {
    throw new Error('YJS_SNAPSHOT_INTERVAL must be a positive safe integer')
  }
  const validationDocument = new Y.Doc()
  try {
    Y.applyUpdate(validationDocument, updateBytes)
  } catch {
    throw invalidDocumentUpdate()
  } finally {
    validationDocument.destroy()
  }

  const result = await prisma.$transaction(async (transaction) => {
    await lockAuthorizedWorkspace(transaction, parsedWorkspaceId, actorId, 'edit', 'share')
    const document = await lockDocument(
      transaction,
      parsedWorkspaceId,
      parsedDocumentId,
      'update',
    )
    const existing = await transaction.yjsUpdateReceipt.findUnique({
      where: {
        documentId_clientUpdateId: {
          documentId: parsedDocumentId,
          clientUpdateId: parsed.data.clientUpdateId,
        },
      },
    })

    if (existing) {
      if (existing.actorId !== actorId || existing.requestHash !== requestHashValue) {
        throw new ApiError(
          409,
          'IDEMPOTENCY_KEY_REUSE',
          'The update ID was already used with a different document update.',
        )
      }
      return {
        receipt: {
          documentId: parsedDocumentId,
          clientUpdateId: parsed.data.clientUpdateId,
          sequence: toSafeSequence(existing.resultSequence),
          replayed: true,
        },
        event: null,
      }
    }

    const sequence = document.latestSequence + 1n
    const apiSequence = toSafeSequence(sequence)
    await transaction.yjsUpdate.create({
      data: {
        documentId: parsedDocumentId,
        sequence,
        actorId,
        clientUpdateId: parsed.data.clientUpdateId,
        updateHash,
        updateBytes,
      },
    })
    await transaction.yjsUpdateReceipt.create({
      data: {
        documentId: parsedDocumentId,
        clientUpdateId: parsed.data.clientUpdateId,
        actorId,
        requestHash: requestHashValue,
        updateHash,
        resultSequence: sequence,
      },
    })
    await transaction.yjsDocument.update({
      where: { id: parsedDocumentId },
      data: { latestSequence: sequence },
    })

    if (sequence - document.latestSnapshotSequence >= BigInt(snapshotInterval)) {
      const activeSnapshot = await transaction.outboxJob.findFirst({
        where: {
          jobType: 'yjs_snapshot',
          aggregateType: 'yjs_document',
          aggregateId: parsedDocumentId,
          status: { in: ['PENDING', 'LEASED', 'DISPATCHED'] },
        },
        select: { id: true },
      })
      if (!activeSnapshot) {
        await transaction.outboxJob.create({
          data: {
            jobType: 'yjs_snapshot',
            aggregateType: 'yjs_document',
            aggregateId: parsedDocumentId,
            payload: {
              documentId: parsedDocumentId,
              throughSequence: apiSequence,
            },
          },
        })
      }
    }

    return {
      receipt: {
        documentId: parsedDocumentId,
        clientUpdateId: parsed.data.clientUpdateId,
        sequence: apiSequence,
        replayed: false,
      },
      event: {
        eventType: 'yjs:changed' as const,
        workspaceId: parsedWorkspaceId,
        documentId: parsedDocumentId,
        sequence: apiSequence,
        clientUpdateId: parsed.data.clientUpdateId,
      },
    }
  }, {
    isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
  })

  return {
    receipt: result.receipt,
    event: result.event,
  }
}
