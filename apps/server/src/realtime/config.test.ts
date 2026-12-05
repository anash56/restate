/**
 * @jest-environment node
 */
import { workspaceRealtimeConfigFromEnvironment } from './config.js'

const baseEnvironment = {
  REDIS_URL: 'rediss://redis.example.test:6380',
  QUEUE_PREFIX: 'restate-config-test',
  NODE_ENV: 'test',
}

describe('Socket.IO runtime configuration', () => {
  test('reuses the queue Redis URL and prefix while parsing origins and transports', () => {
    expect(
      workspaceRealtimeConfigFromEnvironment({
        ...baseEnvironment,
        SOCKET_CORS_ORIGINS: 'https://app.example.test, http://localhost:5173',
        SOCKET_TRANSPORTS: 'websocket,polling',
      }),
    ).toEqual({
      redisUrl: baseEnvironment.REDIS_URL,
      redisPrefix: baseEnvironment.QUEUE_PREFIX,
      corsOrigins: ['https://app.example.test', 'http://localhost:5173'],
      transports: ['websocket', 'polling'],
    })
  })

  test('requires explicit production origins and rejects unsafe or unsupported values', () => {
    expect(() =>
      workspaceRealtimeConfigFromEnvironment({
        ...baseEnvironment,
        NODE_ENV: 'production',
      }),
    ).toThrow('SOCKET_CORS_ORIGINS is required in production')
    expect(() =>
      workspaceRealtimeConfigFromEnvironment({
        ...baseEnvironment,
        SOCKET_CORS_ORIGINS: '*',
      }),
    ).toThrow('SOCKET_CORS_ORIGINS must contain valid origins')
    expect(() =>
      workspaceRealtimeConfigFromEnvironment({
        ...baseEnvironment,
        SOCKET_CORS_ORIGINS: 'http://app.example.test',
      }),
    ).toThrow('SOCKET_CORS_ORIGINS must contain HTTPS origins or loopback HTTP origins')
    expect(() =>
      workspaceRealtimeConfigFromEnvironment({
        ...baseEnvironment,
        SOCKET_TRANSPORTS: 'webtransport',
      }),
    ).toThrow('SOCKET_TRANSPORTS must contain websocket and/or polling')
  })
})
