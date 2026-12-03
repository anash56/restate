/**
 * @jest-environment node
 */
import { execFileSync } from 'node:child_process'

describe('OIDC JWT verification with a controlled JWKS key', () => {
  test(
    'accepts a valid signed identity and rejects invalid signatures and claims',
    () => {
      const script = String.raw`
        import assert from 'node:assert/strict'
        import { createServer } from 'node:http'
        import { exportJWK, generateKeyPair, SignJWT } from 'jose'
        import { createOidcJwtVerifier } from './apps/server/src/auth/oidc.ts'

        const issuer = 'https://issuer.example.test/'
        const audience = 'restate-controlled-test'
        const keys = await generateKeyPair('RS256', { modulusLength: 2048 })
        const wrongKeys = await generateKeyPair('RS256', { modulusLength: 2048 })
        const publicJwk = {
          ...(await exportJWK(keys.publicKey)),
          kid: 'controlled-key',
          use: 'sig',
          alg: 'RS256',
        }
        const server = createServer((_request, response) => {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ keys: [publicJwk] }))
        })
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
        const address = server.address()
        assert.ok(address && typeof address !== 'string')
        const verifier = createOidcJwtVerifier({
          issuer,
          audience,
          jwksUrl: 'http://127.0.0.1:' + address.port + '/jwks',
        })
        const now = Math.floor(Date.now() / 1000)

        async function token(options = {}) {
          let jwt = new SignJWT({})
            .setProtectedHeader({ alg: 'RS256', kid: 'controlled-key' })
          if (options.issuer !== false) jwt = jwt.setIssuer(options.issuer ?? issuer)
          if (options.audience !== false) jwt = jwt.setAudience(options.audience ?? audience)
          if (options.subject !== false) jwt = jwt.setSubject(options.subject ?? 'verified-subject')
          if (options.issuedAt !== false) jwt = jwt.setIssuedAt(now - 1)
          if (options.expiresAt !== false) jwt = jwt.setExpirationTime(options.expiresAt ?? now + 60)
          return jwt.sign(options.key ?? keys.privateKey)
        }

        async function rejected(jwt) {
          await assert.rejects(() => verifier.verify(jwt))
        }

        try {
          const identity = await verifier.verify(await token())
          assert.equal(identity.subject, 'verified-subject')
          assert.equal(identity.issuer, issuer)
          await rejected(await token({ key: wrongKeys.privateKey }))
          await rejected(await token({ issuer: 'https://attacker.example.test/' }))
          await rejected(await token({ audience: 'another-service' }))
          await rejected(await token({ expiresAt: now - 1 }))
          await rejected(await token({ subject: '' }))
          await rejected(await token({ expiresAt: false }))
          await rejected(await token({ issuedAt: false }))
          process.stdout.write(JSON.stringify({ valid: true, rejected: 7 }))
        } finally {
          await new Promise((resolve, reject) =>
            server.close((error) => error ? reject(error) : resolve()),
          )
        }
      `

      const output = execFileSync(
        process.execPath,
        ['--import', 'tsx/esm', '--input-type=module', '-e', script],
        { cwd: process.cwd(), encoding: 'utf8', timeout: 30_000 },
      )

      expect(JSON.parse(output)).toEqual({ valid: true, rejected: 7 })
    },
    35_000,
  )
})
