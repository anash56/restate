import { createRemoteJWKSet, jwtVerify } from 'jose'
import { OidcIdentitySchema, type OidcIdentity } from '@restate/contracts'

export interface TokenVerifier {
  verify(token: string): Promise<OidcIdentity>
}

export interface OidcVerifierConfig {
  issuer: string
  audience: string
  jwksUrl: string
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

function assertSecureUrl(value: string, label: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${label} must be a valid URL`)
  }

  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHostname(url.hostname))) {
    throw new Error(`${label} must use HTTPS`)
  }

  return url
}

export function oidcVerifierConfigFromEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
): OidcVerifierConfig {
  const issuer = environment.OIDC_ISSUER
  const audience = environment.OIDC_AUDIENCE
  const jwksUrl = environment.OIDC_JWKS_URL

  if (!issuer || !audience || !jwksUrl) {
    throw new Error('OIDC_ISSUER, OIDC_AUDIENCE and OIDC_JWKS_URL must be configured')
  }

  assertSecureUrl(issuer, 'OIDC_ISSUER')
  assertSecureUrl(jwksUrl, 'OIDC_JWKS_URL')

  return { issuer, audience, jwksUrl }
}

export function createOidcJwtVerifier(config: OidcVerifierConfig): TokenVerifier {
  assertSecureUrl(config.issuer, 'OIDC_ISSUER')
  const jwksUrl = assertSecureUrl(config.jwksUrl, 'OIDC_JWKS_URL')
  const jwks = createRemoteJWKSet(jwksUrl, { timeoutDuration: 5_000 })

  return {
    async verify(token: string): Promise<OidcIdentity> {
      const { payload } = await jwtVerify(token, jwks, {
        issuer: config.issuer,
        audience: config.audience,
        algorithms: ['RS256'],
      })

      if (
        typeof payload.sub !== 'string' ||
        typeof payload.iss !== 'string' ||
        typeof payload.exp !== 'number' ||
        typeof payload.iat !== 'number' ||
        payload.aud === undefined
      ) {
        throw new Error('JWT is missing required identity claims')
      }

      return OidcIdentitySchema.parse({
        subject: payload.sub,
        issuer: payload.iss,
        audience: payload.aud,
        issuedAt: payload.iat,
        expiresAt: payload.exp,
      })
    },
  }
}
