import { prisma } from './db/prisma.js'
import { queueRuntimeConfigFromEnvironment } from './queues/config.js'
import { createRedisConnection } from './queues/redis.js'
import { createExportArtifactStore } from './services/export-storage.js'
import { createWorkspaceExportWorker } from './services/export-worker.js'
import { createYjsSnapshotWorker } from './services/yjs-snapshot-worker.js'

const config = queueRuntimeConfigFromEnvironment()
const artifactStore = createExportArtifactStore()
const redis = createRedisConnection(config)
const worker = createWorkspaceExportWorker(prisma, artifactStore, redis, config)
const yjsSnapshotWorker = createYjsSnapshotWorker(prisma, redis, config)

worker.on('error', (error: Error) => {
  console.error('BullMQ worker error', { name: error.name })
})
worker.on('failed', (job, error) => {
  console.error('Export job attempt failed', {
    jobId: job?.id,
    name: error.name,
  })
})
worker.on('completed', (job) => {
  console.log('Export job finished', { jobId: job.id })
})
yjsSnapshotWorker.on('error', (error: Error) => {
  console.error('Yjs snapshot worker error', { name: error.name })
})
yjsSnapshotWorker.on('failed', (job, error) => {
  console.error('Yjs snapshot job attempt failed', {
    jobId: job?.id,
    name: error.name,
  })
})
yjsSnapshotWorker.on('completed', (job) => {
  console.log('Yjs snapshot job finished', { jobId: job.id })
})

const shutdownRequested = new Promise<void>((resolve) => {
  process.once('SIGINT', resolve)
  process.once('SIGTERM', resolve)
})

try {
  const ready = await Promise.race([
    Promise.all([worker.waitUntilReady(), yjsSnapshotWorker.waitUntilReady()]).then(() => true),
    shutdownRequested.then(() => false),
  ])
  if (ready) {
    console.log('ReState export worker connected')
  }
  await shutdownRequested
} finally {
  await closeResource('worker', () => worker.close())
  await closeResource('Yjs snapshot worker', () => yjsSnapshotWorker.close())
  await closeResource('artifact store', () => artifactStore.close?.() ?? Promise.resolve())
  await closeResource('Redis', () => redis.quit())
  await closeResource('PostgreSQL', () => prisma.$disconnect())
}

async function closeResource(name: string, close: () => Promise<unknown>): Promise<void> {
  try {
    await close()
  } catch (error) {
    console.error(`Failed to close ${name}`, {
      name: error instanceof Error ? error.name : 'UnknownError',
    })
    process.exitCode = 1
  }
}
