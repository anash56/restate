import { createApp } from './app.js'
import { createOidcJwtVerifier, oidcVerifierConfigFromEnvironment } from './auth/oidc.js'
import { prisma } from './db/prisma.js'

const app = createApp({
  prisma,
  verifier: createOidcJwtVerifier(oidcVerifierConfigFromEnvironment()),
})

const port = Number(process.env.PORT ?? 3000)

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be an integer between 1 and 65535')
}

app.listen(port, '0.0.0.0', () => {
  console.log(`ReState API listening on 0.0.0.0:${port}`)
})
