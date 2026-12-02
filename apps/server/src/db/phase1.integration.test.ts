/**
 * @jest-environment node
 */
import { randomUUID } from 'node:crypto'
import { prisma } from './prisma.js'

const userIds: string[] = []
const workspaceIds: string[] = []
const operationIds: string[] = []
const documentIds: string[] = []
const outboxIds: string[] = []

let ownerId: string
let actorId: string
let workspaceId: string
let documentId: string

const state = { draft: { title: 'Initial' } }
const checksum = 'a'.repeat(64)

async function createOperation(
  id: string,
  targetWorkspaceId = workspaceId,
  status: 'ACCEPTED' | 'CONFLICT' = 'ACCEPTED',
) {
  operationIds.push(id)
  return prisma.operation.create({
    data: {
      id,
      workspaceId: targetWorkspaceId,
      actorId,
      scope: 'workspace_json',
      baseVersion: 1n,
      requestHash: checksum,
      status,
      resultVersion: status === 'ACCEPTED' ? 1n : null,
      responseData: { result: true },
    },
  })
}

beforeAll(async () => {
  await prisma.$connect()
})

beforeEach(async () => {
  ownerId = `phase1-owner-${randomUUID()}`
  actorId = `phase1-actor-${randomUUID()}`
  userIds.push(ownerId, actorId)

  await prisma.user.createMany({
    data: [{ id: ownerId }, { id: actorId }],
  })

  const workspace = await prisma.workspace.create({
    data: {
      ownerId,
      name: 'Persistence test',
      state,
      members: {
        create: [
          { userId: ownerId, role: 'OWNER' },
          { userId: actorId, role: 'EDITOR' },
        ],
      },
      revisions: {
        create: {
          version: 1n,
          actorId: ownerId,
          state,
          checksum,
        },
      },
    },
  })
  workspaceId = workspace.id
  workspaceIds.push(workspaceId)

  const document = await prisma.yjsDocument.create({
    data: { workspaceId, name: 'Design notes' },
  })
  documentId = document.id
  documentIds.push(documentId)
})

afterEach(async () => {
  await prisma.$transaction(async (transaction) => {
    await transaction.workspaceExport.deleteMany({ where: { workspaceId: { in: workspaceIds } } })
    await transaction.yjsSnapshot.deleteMany({ where: { documentId: { in: documentIds } } })
    await transaction.yjsUpdateReceipt.deleteMany({ where: { documentId: { in: documentIds } } })
    await transaction.yjsUpdate.deleteMany({ where: { documentId: { in: documentIds } } })
    await transaction.yjsDocument.deleteMany({ where: { id: { in: documentIds } } })
    await transaction.conflict.deleteMany({ where: { operationId: { in: operationIds } } })
    await transaction.operation.deleteMany({ where: { id: { in: operationIds } } })
    await transaction.workspaceRevision.deleteMany({ where: { workspaceId: { in: workspaceIds } } })
    await transaction.workspaceMember.deleteMany({ where: { workspaceId: { in: workspaceIds } } })
    await transaction.workspace.deleteMany({ where: { id: { in: workspaceIds } } })
    await transaction.outboxJob.deleteMany({ where: { id: { in: outboxIds } } })
    await transaction.user.deleteMany({ where: { id: { in: userIds } } })
  })

  userIds.length = 0
  workspaceIds.length = 0
  operationIds.length = 0
  documentIds.length = 0
  outboxIds.length = 0
})

afterAll(async () => {
  await prisma.$disconnect()
})

describe('Phase 1 PostgreSQL constraints', () => {
  test('persists workspace, immutable revision, export/outbox, and Yjs relationships', async () => {
    const operationId = randomUUID()
    await createOperation(operationId, workspaceId, 'CONFLICT')

    await prisma.conflict.create({
      data: {
        operationId,
        baseVersion: 1n,
        currentVersion: 2n,
        conflictingPaths: ['/draft/title'],
        baseValues: { '/draft/title': 'Initial' },
        currentValues: { '/draft/title': 'Current' },
        proposedValues: { '/draft/title': 'Proposed' },
      },
    })

    const outboxJob = await prisma.outboxJob.create({
      data: {
        jobType: 'workspace_export',
        aggregateType: 'workspace_export',
        aggregateId: randomUUID(),
        payload: { revisionVersion: 1 },
      },
    })
    outboxIds.push(outboxJob.id)
    const workspaceExport = await prisma.workspaceExport.create({
      data: {
        workspaceId,
        requestedBy: ownerId,
        revisionVersion: 1n,
        format: 'json',
        outboxJobId: outboxJob.id,
      },
      include: { workspace: true, revision: true, outboxJob: true },
    })

    const updateId = randomUUID()
    await prisma.yjsUpdate.create({
      data: {
        documentId,
        sequence: 1n,
        actorId,
        clientUpdateId: updateId,
        updateHash: checksum,
        updateBytes: new Uint8Array([1, 2, 255]),
      },
    })
    await prisma.yjsUpdateReceipt.create({
      data: {
        documentId,
        clientUpdateId: updateId,
        actorId,
        requestHash: checksum,
        updateHash: checksum,
        resultSequence: 1n,
      },
    })
    await prisma.yjsSnapshot.create({
      data: {
        documentId,
        throughSequence: 1n,
        snapshotBytes: new Uint8Array([1, 2]),
        stateVector: new Uint8Array(),
        snapshotHash: checksum,
      },
    })

    expect(workspaceExport.workspace.id).toBe(workspaceId)
    expect(workspaceExport.revision.version).toBe(1n)
    expect(workspaceExport.outboxJob.id).toBe(outboxJob.id)
  })

  test('enforces revision, global operation, membership, Yjs sequence, and receipt uniqueness', async () => {
    await expect(
      prisma.workspaceRevision.create({
        data: {
          workspaceId,
          version: 1n,
          actorId: ownerId,
          state,
          checksum,
        },
      }),
    ).rejects.toMatchObject({ code: 'P2002' })

    await expect(
      prisma.workspaceMember.create({
        data: { workspaceId, userId: ownerId, role: 'OWNER' },
      }),
    ).rejects.toMatchObject({ code: 'P2002' })

    const conflictOperationId = randomUUID()
    await createOperation(conflictOperationId, workspaceId, 'CONFLICT')
    const conflict = {
      operationId: conflictOperationId,
      baseVersion: 1n,
      currentVersion: 2n,
      conflictingPaths: ['/draft/title'],
      baseValues: { '/draft/title': 'Initial' },
      currentValues: { '/draft/title': 'Current' },
      proposedValues: { '/draft/title': 'Proposed' },
    }
    await prisma.conflict.create({ data: conflict })
    await expect(prisma.conflict.create({ data: conflict })).rejects.toMatchObject({
      code: 'P2002',
    })

    const operationId = randomUUID()
    await createOperation(operationId)
    const otherWorkspace = await prisma.workspace.create({
      data: { ownerId, name: 'Second workspace', state },
    })
    workspaceIds.push(otherWorkspace.id)
    await expect(createOperation(operationId, otherWorkspace.id)).rejects.toMatchObject({
      code: 'P2002',
    })

    const updateFields = {
      documentId,
      actorId,
      updateHash: checksum,
      updateBytes: new Uint8Array([1]),
    }
    await prisma.yjsUpdate.create({
      data: {
        ...updateFields,
        sequence: 1n,
        clientUpdateId: randomUUID(),
      },
    })
    await expect(
      prisma.yjsUpdate.create({
        data: {
          ...updateFields,
          sequence: 1n,
          clientUpdateId: randomUUID(),
        },
      }),
    ).rejects.toMatchObject({ code: 'P2002' })

    const clientUpdateId = randomUUID()
    const receipt = {
      documentId,
      clientUpdateId,
      actorId,
      requestHash: checksum,
      updateHash: checksum,
      resultSequence: 1n,
    }
    await prisma.yjsUpdateReceipt.create({ data: receipt })
    await expect(prisma.yjsUpdateReceipt.create({ data: receipt })).rejects.toMatchObject({
      code: 'P2002',
    })

    await expect(
      prisma.$executeRaw`
        INSERT INTO "yjs_update_receipts" (
          "id",
          "document_id",
          "client_update_id",
          "actor_id",
          "request_hash",
          "update_hash",
          "result_sequence",
          "status",
          "created_at"
        ) VALUES (
          ${randomUUID()}::uuid,
          ${documentId}::uuid,
          ${randomUUID()}::uuid,
          ${actorId},
          ${checksum},
          ${checksum},
          NULL,
          'accepted'::"yjs_update_status",
          NOW()
        )
      `,
    ).rejects.toThrow()

    const snapshot = {
      documentId,
      throughSequence: 1n,
      snapshotBytes: new Uint8Array([1]),
      stateVector: new Uint8Array(),
      snapshotHash: checksum,
    }
    await prisma.yjsSnapshot.create({ data: snapshot })
    await expect(prisma.yjsSnapshot.create({ data: snapshot })).rejects.toMatchObject({
      code: 'P2002',
    })

    const outboxJob = await prisma.outboxJob.create({
      data: {
        jobType: 'workspace_export',
        aggregateType: 'workspace_export',
        aggregateId: randomUUID(),
        payload: {},
      },
    })
    outboxIds.push(outboxJob.id)
    const exported = {
      workspaceId,
      requestedBy: ownerId,
      revisionVersion: 1n,
      format: 'json',
      outboxJobId: outboxJob.id,
    }
    await prisma.workspaceExport.create({ data: exported })
    await expect(prisma.workspaceExport.create({ data: exported })).rejects.toMatchObject({
      code: 'P2002',
    })
  })

  test('enforces workspace, actor, exact revision, and outbox foreign keys', async () => {
    await expect(
      prisma.workspace.create({
        data: {
          ownerId: `missing-${randomUUID()}`,
          name: 'Invalid owner',
          state,
        },
      }),
    ).rejects.toMatchObject({ code: 'P2003' })

    await expect(
      prisma.workspaceRevision.create({
        data: {
          workspaceId,
          version: 2n,
          actorId: `missing-${randomUUID()}`,
          state,
          checksum,
        },
      }),
    ).rejects.toMatchObject({ code: 'P2003' })

    const outboxJob = await prisma.outboxJob.create({
      data: {
        jobType: 'workspace_export',
        aggregateType: 'workspace_export',
        aggregateId: randomUUID(),
        payload: {},
      },
    })
    outboxIds.push(outboxJob.id)

    await expect(
      prisma.workspaceExport.create({
        data: {
          workspaceId,
          requestedBy: ownerId,
          revisionVersion: 1n,
          format: 'json',
          outboxJobId: randomUUID(),
        },
      }),
    ).rejects.toMatchObject({ code: 'P2003' })

    await expect(
      prisma.workspaceExport.create({
        data: {
          workspaceId,
          requestedBy: ownerId,
          revisionVersion: 99n,
          format: 'json',
          outboxJobId: outboxJob.id,
        },
      }),
    ).rejects.toMatchObject({ code: 'P2003' })
  })
})
