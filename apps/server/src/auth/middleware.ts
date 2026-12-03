import type { RequestHandler } from 'express'
import type { PrismaClient } from '@prisma/client'
import type { OidcIdentity } from '@restate/contracts'
import { ApiError } from '../http/errors.js'
import type { TokenVerifier } from './oidc.js'

export function createAuthenticationMiddleware(
  prisma: PrismaClient,
  verifier: TokenVerifier,
): RequestHandler {
  return async (request, _response, next) => {
    const authorization = request.get('authorization')
    const match = authorization?.match(/^Bearer ([^\s]+)$/i)

    if (!match?.[1]) {
      next(new ApiError(401, 'UNAUTHENTICATED', 'A valid bearer token is required.'))
      return
    }

    let identity: OidcIdentity
    try {
      identity = await verifier.verify(match[1])
    } catch {
      next(new ApiError(401, 'UNAUTHENTICATED', 'The bearer token is invalid or expired.'))
      return
    }

    try {
      await prisma.user.upsert({
        where: { id: identity.subject },
        create: { id: identity.subject },
        update: {},
      })
    } catch (error) {
      next(error)
      return
    }

    request.identity = identity
    next()
  }
}

export function requireIdentity(request: Express.Request): OidcIdentity {
  if (!request.identity) {
    throw new ApiError(401, 'UNAUTHENTICATED', 'Authentication is required.')
  }
  return request.identity
}
