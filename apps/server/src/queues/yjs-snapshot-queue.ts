import { Queue } from 'bullmq'
import type { Redis } from 'ioredis'
import { QUEUE_NAMES, type YjsSnapshotJob } from './jobs.js'
import { exportQueueDefaults, type QueueRuntimeConfig } from './config.js'

export function createYjsSnapshotQueue(
  connection: Redis,
  config: QueueRuntimeConfig,
): Queue<YjsSnapshotJob> {
  return new Queue<YjsSnapshotJob>(QUEUE_NAMES.yjsSnapshots, {
    connection,
    prefix: config.prefix,
    defaultJobOptions: exportQueueDefaults(config),
  })
}
