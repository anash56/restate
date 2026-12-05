import type { PrismaClient } from '@prisma/client'
import type { ExportArtifactStore } from './export-storage.js'

const CLEANUP_BATCH_SIZE = 100
const EXPORT_ARTIFACT_KEY =
  /^exports\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/g-([1-9]\d*)\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.json$/

export async function cleanupOrphanedExportArtifacts(
  prisma: PrismaClient,
  storage: ExportArtifactStore,
  options: { minimumAgeMs?: number; workerLeaseMs?: number; now?: () => number } = {},
): Promise<{ scanned: number; deleted: number }> {
  const now = options.now ?? Date.now
  const minimumAgeMs = options.minimumAgeMs ?? 86_400_000
  const workerLeaseMs = options.workerLeaseMs ?? 60_000
  if (
    !Number.isSafeInteger(minimumAgeMs) ||
    minimumAgeMs < 1 ||
    !Number.isSafeInteger(workerLeaseMs) ||
    workerLeaseMs < 1
  ) {
    throw new Error('Artifact cleanup durations must be positive safe integers')
  }
  const cutoff = now() - Math.max(minimumAgeMs, workerLeaseMs * 2)
  let scanned = 0
  let deleted = 0
  let batch: Array<{ key: string; exportId: string; lastModified: Date }> = []

  const processBatch = async (): Promise<void> => {
    if (batch.length === 0) {
      return
    }
    const candidates = batch
    batch = []
    const exportIds = [...new Set(candidates.map((candidate) => candidate.exportId))]
    const [referenced, activeLeases] = await Promise.all([
      prisma.workspaceExport.findMany({
        where: { artifactKey: { in: candidates.map((candidate) => candidate.key) } },
        select: { artifactKey: true, expiresAt: true },
      }),
      prisma.outboxJob.findMany({
        where: {
          jobType: 'workspace_export',
          aggregateType: 'workspace_export',
          aggregateId: { in: exportIds },
          status: { in: ['LEASED', 'DISPATCHED'] },
          workerLeaseToken: { not: null },
          workerLeaseExpiresAt: { gt: new Date(now()) },
        },
        select: {
          aggregateId: true,
          dispatchGeneration: true,
          workerLeaseToken: true,
        },
      }),
    ])
    const protectedKeys = new Set<string>()
    const expiredKeys = new Set<string>()
    for (const row of referenced) {
      if (!row.artifactKey) {
        continue
      }
      if (row.expiresAt && row.expiresAt.getTime() <= now()) {
        expiredKeys.add(row.artifactKey)
      } else {
        protectedKeys.add(row.artifactKey)
      }
    }
    for (const lease of activeLeases) {
      if (lease.workerLeaseToken) {
        protectedKeys.add(
          `exports/${lease.aggregateId}/g-${lease.dispatchGeneration.toString()}/${lease.workerLeaseToken}.json`,
        )
      }
    }
    for (const candidate of candidates) {
      if (expiredKeys.has(candidate.key) || !protectedKeys.has(candidate.key)) {
        await storage.delete(candidate.key)
        deleted += 1
      }
    }
  }

  for await (const artifact of storage.list('exports/')) {
    scanned += 1
    if (artifact.lastModified.getTime() > cutoff) {
      continue
    }
    const match = EXPORT_ARTIFACT_KEY.exec(artifact.key)
    const exportId = match?.[1]
    if (!match || !exportId) {
      continue
    }
    batch.push({ key: artifact.key, exportId, lastModified: artifact.lastModified })
    if (batch.length === CLEANUP_BATCH_SIZE) {
      await processBatch()
    }
  }
  await processBatch()
  return { scanned, deleted }
}
