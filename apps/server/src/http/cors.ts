import type { RequestHandler } from 'express'

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

export function apiCorsOriginsFromEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
): string[] {
  const configured = environment.API_CORS_ORIGINS?.trim()
  if (!configured && environment.NODE_ENV === 'production') {
    throw new Error('API_CORS_ORIGINS must be configured in production.')
  }
  const origins = (configured || 'http://localhost:5173')
    .split(',')
    .map((origin) => origin.trim())
  if (origins.some((origin) => origin.length === 0 || origin === '*')) {
    throw new Error('API_CORS_ORIGINS must contain exact origins and cannot include a wildcard.')
  }
  for (const origin of origins) {
    let parsed: URL
    try {
      parsed = new URL(origin)
    } catch {
      throw new Error('API_CORS_ORIGINS contains an invalid origin.')
    }
    if (
      parsed.origin !== origin ||
      (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback(parsed.hostname)))
    ) {
      throw new Error('API_CORS_ORIGINS must contain HTTPS origins or local loopback origins.')
    }
  }
  return [...new Set(origins)]
}

export function createApiCorsMiddleware(allowedOrigins: readonly string[]): RequestHandler {
  const allowlist = new Set(allowedOrigins)
  return (request, response, next) => {
    const origin = request.get('Origin')
    if (!origin) {
      if (request.method === 'OPTIONS') {
        response.status(204).end()
        return
      }
      next()
      return
    }
    if (!allowlist.has(origin)) {
      response.status(403).json({
        code: 'ORIGIN_NOT_ALLOWED',
        message: 'This origin is not allowed to access the API.',
        requestId: request.requestId,
      })
      return
    }

    response.setHeader('Access-Control-Allow-Origin', origin)
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
    response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type')
    response.setHeader('Access-Control-Max-Age', '600')
    response.vary('Origin')
    if (request.method === 'OPTIONS') {
      response.status(204).end()
      return
    }
    next()
  }
}
