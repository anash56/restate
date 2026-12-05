import { prisma } from './db/prisma.js'
import { queueRuntimeConfigFromEnvironment } from './queues/config.js'
import { createExportQueue } from './queues/export-queue.js'
import { createRedisConnection } from './queues/redis.js'
import { cleanupOrphanedExportArtifacts } from './services/export-artifact-cleanup.js'
import { createExportArtifactStore } from './services/export-storage.js'
import {
  OutboxDispatcher,
  outboxDispatcherOptionsFromEnvironment,
} from './services/outbox-dispatcher.js'

const config = queueRuntimeConfigFromEnvironment()
const pollMs = positiveInteger(process.env.OUTBOX_POLL_INTERVAL_MS, 1_000)
const cleanupIntervalMs = positiveInteger(
  process.env.EXPORT_ORPHAN_CLEANUP_INTERVAL_MS,
  3_600_000,
)
const orphanGraceMs = positiveInteger(process.env.EXPORT_ORPHAN_GRACE_MS, 86_400_000)
const workerLeaseMs = positiveInteger(process.env.EXPORT_WORKER_LEASE_MS, 60_000)
const artifactStore = createExportArtifactStore()
const redis = createRedisConnection(config)
const queue = createExportQueue(redis, config)
const dispatcher = new OutboxDispatcher(prisma, queue, outboxDispatcherOptionsFromEnvironment())
let stopping = false
let cleanupInFlight: Promise<void> | undefined
let signalShutdown: () => void = () => undefined
const shutdownRequested = new Promise<void>((resolve) => {
  signalShutdown = resolve
})

queue.on('error', (error: Error) => {
  console.error('BullMQ queue error', { name: error.name })
})

process.once('SIGINT', () => {
  stopping = true
  signalShutdown()
})
process.once('SIGTERM', () => {
  stopping = true
  signalShutdown()
})

const runArtifactCleanup = (): void => {
  if (cleanupInFlight) {
    return
  }
  cleanupInFlight = cleanupOrphanedExportArtifacts(prisma, artifactStore, {
    minimumAgeMs: orphanGraceMs,
    workerLeaseMs,
  })
    .then((result) => {
      if (result.deleted > 0) {
        console.log('Orphaned export artifacts removed', result)
      }
    })
    .catch((error: unknown) => {
      console.error('Orphaned export artifact cleanup failed', {
        name: error instanceof Error ? error.name : 'UnknownError',
      })
    })
    .finally(() => {
      cleanupInFlight = undefined
    })
}
const cleanupTimer = setInterval(runArtifactCleanup, cleanupIntervalMs)
cleanupTimer.unref()
runArtifactCleanup()

try {
  const ready = await Promise.race([
    queue.waitUntilReady().then(() => true),
    shutdownRequested.then(() => false),
  ])
  if (ready) {
    console.log('ReState outbox dispatcher connected')
  }
  while (!stopping) {
    try {
      const result = await dispatcher.dispatchBatch()
      if (result.claimed || result.recovered || result.failed) {
        console.log('Outbox dispatch cycle finished', result)
      }
    } catch (error) {
      console.error('Outbox dispatch cycle failed', {
        name: error instanceof Error ? error.name : 'UnknownError',
      })
    }
    if (!stopping) {
      await new Promise((resolve) => setTimeout(resolve, pollMs))
    }
  }
} finally {
  clearInterval(cleanupTimer)
  await cleanupInFlight
  await closeResource('queue', () => queue.close())
  await closeResource('artifact store', () => artifactStore.close?.() ?? Promise.resolve())
  await closeResource('Redis', () => redis.quit())
  await closeResource('PostgreSQL', () => prisma.$disconnect())
}

function positiveInteger(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') {
    return fallback
  }
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error('OUTBOX_POLL_INTERVAL_MS must be a positive safe integer')
  }
  return parsed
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
