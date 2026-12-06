import { z } from 'zod'

const DiscoverySchema = z
  .object({
    issuer: z.string().url(),
    authorization_endpoint: z.string().url(),
    token_endpoint: z.string().url(),
  })
  .passthrough()

const TokenResponseSchema = z
  .object({
    access_token: z.string().min(1),
    token_type: z.string().min(1),
    expires_in: z.number().positive().optional(),
  })
  .passthrough()

interface LoginState {
  state: string
  verifier: string
  redirectUri: string
}

export interface OidcBrowserConfig {
  issuer: string
  clientId: string
  resource?: string
  scopes?: string
  redirectUri?: string
}

interface BrowserLocation {
  origin: string
  pathname: string
  search: string
  assign(url: string): void
}

export interface OidcBrowserClientOptions {
  fetchImplementation?: typeof fetch
  location?: BrowserLocation
  history?: Pick<History, 'replaceState'>
  storage?: Storage
}

const LOGIN_STATE_KEY = 'restate:oidc:pkce'

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function normalizeIssuer(value: string): string {
  const issuer = new URL(value)
  if (issuer.protocol !== 'https:' && issuer.hostname !== 'localhost' && issuer.hostname !== '127.0.0.1') {
    throw new Error('OIDC issuer must use HTTPS outside local development.')
  }
  return issuer.href.replace(/\/?$/, '/')
}

function validateEndpoint(value: string): string {
  const endpoint = new URL(value)
  if (
    endpoint.protocol !== 'https:' &&
    endpoint.hostname !== 'localhost' &&
    endpoint.hostname !== '127.0.0.1'
  ) {
    throw new Error('OIDC discovery endpoints must use HTTPS outside local development.')
  }
  return endpoint.href
}

export class OidcBrowserClient {
  private readonly config: OidcBrowserConfig
  private readonly fetchImplementation: typeof fetch
  private readonly location: BrowserLocation
  private readonly history: Pick<History, 'replaceState'>
  private readonly storage: Storage
  private discovery: z.infer<typeof DiscoverySchema> | undefined

  constructor(config: OidcBrowserConfig, options: OidcBrowserClientOptions = {}) {
    this.config = config
    const defaultFetch: typeof fetch =
  typeof globalThis.fetch === 'function'
    ? globalThis.fetch.bind(globalThis)
    : async () => {
        throw new Error('Fetch API is unavailable in this environment.')
      }

this.fetchImplementation = options.fetchImplementation ?? defaultFetch
    this.location = options.location ?? window.location
    this.history = options.history ?? window.history
    this.storage = options.storage ?? window.sessionStorage
  }

  get isConfigured(): boolean {
    return this.config.issuer.length > 0 && this.config.clientId.length > 0
  }

  async beginSignIn(): Promise<void> {
    if (!this.isConfigured) {
      throw new Error('OIDC sign-in is not configured for this deployment.')
    }

    const discovery = await this.getDiscovery()
    const state = randomToken()
    const verifier = randomToken()
    const challenge = await this.createChallenge(verifier)
    const redirectUri =
      this.config.redirectUri ?? `${this.location.origin}${this.location.pathname}`
    this.storage.setItem(
      LOGIN_STATE_KEY,
      JSON.stringify({ state, verifier, redirectUri } satisfies LoginState),
    )
    const authorization = new URL(discovery.authorization_endpoint)
    authorization.searchParams.set('client_id', this.config.clientId)
    authorization.searchParams.set('redirect_uri', redirectUri)
    authorization.searchParams.set('response_type', 'code')
    authorization.searchParams.set('scope', this.config.scopes ?? 'openid profile email')
    authorization.searchParams.set('state', state)
    authorization.searchParams.set('code_challenge', challenge)
    authorization.searchParams.set('code_challenge_method', 'S256')
    if (this.config.resource) {
      authorization.searchParams.set('resource', this.config.resource)
    }
    this.location.assign(authorization.href)
  }

  async completeRedirect(): Promise<string | null> {
    const callbackUrl = new URL(
      `${this.location.origin}${this.location.pathname}${this.location.search}`,
    )
    const code = callbackUrl.searchParams.get('code')
    const state = callbackUrl.searchParams.get('state')
    const providerError = callbackUrl.searchParams.get('error')
    if (!code && !providerError) {
      return null
    }

    const stored = this.readLoginState()
    this.cleanCallbackUrl(callbackUrl)
    if (providerError) {
      throw new Error('OIDC sign-in was not completed by the identity provider.')
    }
    if (!code || !state || !stored || state !== stored.state) {
      throw new Error('OIDC sign-in could not validate the authorization response.')
    }

    const discovery = await this.getDiscovery()
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: this.config.clientId,
      code,
      redirect_uri: stored.redirectUri,
      code_verifier: stored.verifier,
    })
    let response: Response
    try {
      response = await this.fetchImplementation(discovery.token_endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      })
    } catch (error) {
      throw new Error('Could not exchange the OIDC authorization code.', { cause: error })
    }
    if (!response.ok) {
      throw new Error('The identity provider rejected the OIDC authorization code.')
    }
    const token = TokenResponseSchema.safeParse(await response.json())
    if (!token.success || token.data.token_type.toLowerCase() !== 'bearer') {
      throw new Error('The identity provider returned an invalid access token response.')
    }
    return token.data.access_token
  }

  private async getDiscovery(): Promise<z.infer<typeof DiscoverySchema>> {
    if (this.discovery) {
      return this.discovery
    }
    const issuer = normalizeIssuer(this.config.issuer)
    const discoveryUrl = new URL('.well-known/openid-configuration', issuer)
    let response: Response
    try {
      response = await this.fetchImplementation(discoveryUrl.href)
    } catch (error) {
      throw new Error('Could not load OIDC provider metadata.', { cause: error })
    }
    if (!response.ok) {
      throw new Error('The OIDC provider metadata endpoint returned an error.')
    }
    const discovery = DiscoverySchema.parse(await response.json())
    if (normalizeIssuer(discovery.issuer) !== issuer) {
      throw new Error('OIDC provider metadata does not match the configured issuer.')
    }
    this.discovery = {
      ...discovery,
      authorization_endpoint: validateEndpoint(discovery.authorization_endpoint),
      token_endpoint: validateEndpoint(discovery.token_endpoint),
    }
    return this.discovery
  }

  private async createChallenge(verifier: string): Promise<string> {
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(verifier),
    )
    let binary = ''
    for (const byte of new Uint8Array(digest)) {
      binary += String.fromCharCode(byte)
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
  }

  private readLoginState(): LoginState | null {
    const raw = this.storage.getItem(LOGIN_STATE_KEY)
    this.storage.removeItem(LOGIN_STATE_KEY)
    if (!raw) {
      return null
    }
    try {
      const parsed = JSON.parse(raw) as Partial<LoginState>
      if (
        typeof parsed.state === 'string' &&
        typeof parsed.verifier === 'string' &&
        typeof parsed.redirectUri === 'string'
      ) {
        return {
          state: parsed.state,
          verifier: parsed.verifier,
          redirectUri: parsed.redirectUri,
        }
      }
    } catch {
      return null
    }
    return null
  }

  private cleanCallbackUrl(callbackUrl: URL): void {
    callbackUrl.searchParams.delete('code')
    callbackUrl.searchParams.delete('state')
    callbackUrl.searchParams.delete('error')
    callbackUrl.searchParams.delete('error_description')
    this.history.replaceState({}, '', `${callbackUrl.pathname}${callbackUrl.search}${callbackUrl.hash}`)
  }
}
