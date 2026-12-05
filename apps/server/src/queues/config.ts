import type { DefaultJobOptions } from 'bullmq'

export interface QueueRuntimeConfig {
  redisUrl: string
  prefix: string
  attempts: number
  backoffMs: number
  completedRetentionSeconds: number
  failedRetentionSeconds: number
}

function positiveInteger(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined || value === '') {
    return fallback
  }
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive safe integer`)
  }
  return parsed
}

export function queueRuntimeConfigFromEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
): QueueRuntimeConfig {
  const redisUrl = environment.REDIS_URL
  if (!redisUrl) {
    throw new Error('REDIS_URL is required for dispatcher and worker processes')
  }
  let parsedUrl: URL
  try {
    parsedUrl = new URL(redisUrl)
  } catch {
    throw new Error('REDIS_URL must be a valid redis:// or rediss:// URL')
  }
  if (
    (parsedUrl.protocol !== 'redis:' && parsedUrl.protocol !== 'rediss:') ||
    !parsedUrl.hostname
  ) {
    throw new Error('REDIS_URL must be a valid redis:// or rediss:// URL')
  }
  const prefix = environment.QUEUE_PREFIX ?? `restate-${environment.NODE_ENV ?? 'development'}`
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(prefix)) {
    throw new Error('QUEUE_PREFIX may contain only letters, numbers, underscores, and hyphens')
  }
  return {
    redisUrl,
    prefix,
    attempts: positiveInteger(environment.QUEUE_ATTEMPTS, 'QUEUE_ATTEMPTS', 3),
    backoffMs: positiveInteger(environment.QUEUE_BACKOFF_MS, 'QUEUE_BACKOFF_MS', 1_000),
    completedRetentionSeconds: positiveInteger(
      environment.QUEUE_COMPLETED_RETENTION_SECONDS,
      'QUEUE_COMPLETED_RETENTION_SECONDS',
      86_400,
    ),
    failedRetentionSeconds: positiveInteger(
      environment.QUEUE_FAILED_RETENTION_SECONDS,
      'QUEUE_FAILED_RETENTION_SECONDS',
      604_800,
    ),
  }
}

export function exportQueueDefaults(config: QueueRuntimeConfig): DefaultJobOptions {
  return {
    attempts: config.attempts,
    backoff: { type: 'exponential', delay: config.backoffMs },
    removeOnComplete: { age: config.completedRetentionSeconds, count: 1_000 },
    removeOnFail: { age: config.failedRetentionSeconds, count: 2_000 },
  }
}
