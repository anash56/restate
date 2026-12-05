import { queueRuntimeConfigFromEnvironment } from '../queues/config.js'

export type SocketTransport = 'websocket' | 'polling'

export interface WorkspaceRealtimeConfig {
  redisUrl: string
  redisPrefix: string
  corsOrigins: string[]
  transports: SocketTransport[]
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

function parseOrigin(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('SOCKET_CORS_ORIGINS must contain valid origins')
  }

  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHostname(url.hostname))) ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    url.origin === 'null'
  ) {
    throw new Error('SOCKET_CORS_ORIGINS must contain HTTPS origins or loopback HTTP origins')
  }
  return url.origin
}

function parseOrigins(
  value: string | undefined,
  environment: NodeJS.ProcessEnv,
): string[] {
  if ((!value || value.trim() === '') && environment.NODE_ENV === 'production') {
    throw new Error('SOCKET_CORS_ORIGINS is required in production')
  }
  const entries = (value || 'http://localhost:5173')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)
  if (entries.length === 0) {
    throw new Error('SOCKET_CORS_ORIGINS must contain at least one origin')
  }
  return [...new Set(entries.map(parseOrigin))]
}

function parseTransports(value: string | undefined): SocketTransport[] {
  const transports = (value || 'websocket')
    .split(',')
    .map((transport) => transport.trim())
    .filter(Boolean)
  const parsed = transports.filter(isSocketTransport)
  if (transports.length === 0 || parsed.length !== transports.length) {
    throw new Error('SOCKET_TRANSPORTS must contain websocket and/or polling')
  }
  return [...new Set(parsed)]
}

function isSocketTransport(value: string): value is SocketTransport {
  return value === 'websocket' || value === 'polling'
}

export function workspaceRealtimeConfigFromEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
): WorkspaceRealtimeConfig {
  const queueConfig = queueRuntimeConfigFromEnvironment(environment)
  return {
    redisUrl: queueConfig.redisUrl,
    redisPrefix: queueConfig.prefix,
    corsOrigins: parseOrigins(environment.SOCKET_CORS_ORIGINS, environment),
    transports: parseTransports(environment.SOCKET_TRANSPORTS),
  }
}

export function isAllowedSocketOrigin(origin: string, allowedOrigins: string[]): boolean {
  try {
    return allowedOrigins.includes(new URL(origin).origin)
  } catch {
    return false
  }
}
