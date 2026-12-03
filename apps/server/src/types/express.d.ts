import type { OidcIdentity } from '@restate/contracts'

declare global {
  namespace Express {
    interface Request {
      identity?: OidcIdentity
      requestId?: string
    }
  }
}

export {}
