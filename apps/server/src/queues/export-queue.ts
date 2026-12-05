import { Queue } from 'bullmq'
import type { Redis } from 'ioredis'
import { QUEUE_NAMES, type WorkspaceExportJob } from './jobs.js'
import { exportQueueDefaults, type QueueRuntimeConfig } from './config.js'

export function createExportQueue(
  connection: Redis,
  config: QueueRuntimeConfig,
): Queue<WorkspaceExportJob> {
  return new Queue<WorkspaceExportJob>(QUEUE_NAMES.exports, {
    connection,
    prefix: config.prefix,
    defaultJobOptions: exportQueueDefaults(config),
  })
}
