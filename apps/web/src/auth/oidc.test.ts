
import { jest } from '@jest/globals'
import { webcrypto } from 'node:crypto'
import { OidcBrowserClient } from './oidc.js'

function jsonResponse(data: unknown, ok = true): Response {
  return {
    ok,
    json: async () => data,
  } as Response
}

describe('browser OIDC authorization-code flow', () => {
  const originalCrypto = globalThis.crypto
  let storage: Storage
  let location: {
    origin: string
    pathname: string
    search: string
    assign: jest.Mock<void, [string]>
  }
  let replaceState: jest.Mock<void, [unknown, string, string]>

  beforeEach(() => {
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: webcrypto,
    })
    storage = window.sessionStorage
    storage.clear()
    location = {
      origin: 'https://app.example.test',
      pathname: '/callback',
      search: '',
      assign: jest.fn(),
    }
    replaceState = jest.fn()
  })

  afterEach(() => {
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: originalCrypto,
    })
    storage.clear()
  })

  test('uses issuer discovery and PKCE, then exchanges a validated state callback', async () => {
    const fetchImplementation: jest.MockedFunction<typeof fetch> = jest.fn(
      async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
        if (String(input).includes('openid-configuration')) {
          return jsonResponse({
            issuer: 'https://issuer.example.test/',
            authorization_endpoint: 'https://issuer.example.test/authorize',
            token_endpoint: 'https://issuer.example.test/token',
          })
        }

        return jsonResponse({
          access_token: 'access-token',
          token_type: 'Bearer',
          expires_in: 300,
        })
      },
    )

    const client = new OidcBrowserClient(
      {
        issuer: 'https://issuer.example.test/',
        clientId: 'public-client',
        resource: 'restate-api',
      },
      {
        fetchImplementation,
        location,
        history: { replaceState },
        storage,
      },
    )

    await client.beginSignIn()

    const authorization = new URL(location.assign.mock.calls[0]?.[0] ?? '')

    expect(authorization.origin).toBe('https://issuer.example.test')
    expect(authorization.searchParams.get('response_type')).toBe('code')
    expect(authorization.searchParams.get('code_challenge_method')).toBe('S256')
    expect(authorization.searchParams.get('resource')).toBe('restate-api')

    const login = JSON.parse(storage.getItem('restate:oidc:pkce') ?? '{}') as {
      state: string
      verifier: string
    }

    expect(login.verifier.length).toBeGreaterThan(40)

    location.search = `?code=auth-code&state=${encodeURIComponent(login.state)}`

    await expect(client.completeRedirect()).resolves.toBe('access-token')

    expect(replaceState).toHaveBeenCalledWith({}, '', '/callback')

    const tokenRequest = fetchImplementation.mock.calls.find(
      ([input]) => String(input).endsWith('/token'),
    )?.[1]

    expect(String(tokenRequest?.body)).toContain('code_verifier=')
    expect(storage.getItem('restate:oidc:pkce')).toBeNull()
  })

  test('rejects a mismatched OAuth state before sending the authorization code', async () => {
  const fetchImplementation: jest.MockedFunction<typeof fetch> = jest.fn(
    async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
      void input

      return jsonResponse({
        issuer: 'https://issuer.example.test/',
        authorization_endpoint: 'https://issuer.example.test/authorize',
        token_endpoint: 'https://issuer.example.test/token',
      })
    },
  )

    storage.setItem(
      'restate:oidc:pkce',
      JSON.stringify({
        state: 'expected',
        verifier: 'verifier',
        redirectUri: 'https://app.example.test/callback',
      }),
    )

    location.search = '?code=auth-code&state=attacker'

    const client = new OidcBrowserClient(
      { issuer: 'https://issuer.example.test/', clientId: 'public-client' },
      { fetchImplementation, location, history: { replaceState }, storage },
    )

    await expect(client.completeRedirect()).rejects.toThrow('could not validate')

    expect(fetchImplementation).toHaveBeenCalledTimes(0)
    expect(storage.getItem('restate:oidc:pkce')).toBeNull()
  })

  test('rejects provider metadata that does not match the configured issuer', async () => {
  const fetchImplementation: jest.MockedFunction<typeof fetch> = jest.fn(
    async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
      void input

      return jsonResponse({
        issuer: 'https://attacker.example.test/',
        authorization_endpoint: 'https://attacker.example.test/authorize',
        token_endpoint: 'https://attacker.example.test/token',
      })
    },
  )

    const client = new OidcBrowserClient(
      { issuer: 'https://issuer.example.test/', clientId: 'public-client' },
      { fetchImplementation, location, history: { replaceState }, storage },
    )

    await expect(client.beginSignIn()).rejects.toThrow('does not match')

    expect(location.assign).not.toHaveBeenCalled()
  })
})
