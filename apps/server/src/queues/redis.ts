import { Redis } from 'ioredis'
import {
  queueRuntimeConfigFromEnvironment,
  type QueueRuntimeConfig,
} from './config.js'

export function createRedisConnection(
  config: Pick<QueueRuntimeConfig, 'redisUrl'> = queueRuntimeConfigFromEnvironment(),
): Redis {
  const connection = new Redis(config.redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    connectTimeout: 5_000,
    retryStrategy: (attempt: number) => Math.min(attempt * 250, 10_000),
  })
  connection.on('error', (error: Error) => {
    console.error('Redis connection error', { name: error.name })
  })
  return connection
}
