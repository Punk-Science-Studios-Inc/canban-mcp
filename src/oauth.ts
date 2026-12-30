import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Response } from 'express'
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js'
import { InvalidClientMetadataError, InvalidGrantError, InvalidTargetError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js'
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js'
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js'
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js'

const CODE_MS = 5 * 60_000
const ACCESS_MS = 60 * 60_000
const REFRESH_MS = 90 * 24 * 60 * 60_000
// A client that lost the reply to a refresh, or sent it twice, gets the same reply again for this
// long; after that, the old token turning up means it leaked, and the connection is revoked.
const REUSE_GRACE_MS = 60_000
export const MIN_PASSWORD = 20

const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback'
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

interface Grant {
  clientId: string
  // Hashes only: the state file holds nothing that works as a token.
  access: { hash: string; expires: number }[]
  refresh: string
  refreshExpires: number
  // Every retired refresh token's hash still inside its lifetime, to recognize a leaked one.
  retired: { hash: string; expires: number }[]
}

interface State {
  signingKey: string
  password: string
  grants: Grant[]
}

interface Code {
  clientId: string
  redirectUri: string
  challenge: string
  expires: number
}

const token = () => randomBytes(32).toString('base64url')
const sha256 = (value: string) => createHash('sha256').update(value).digest('base64url')
const same = (a: string, b: string) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest())

// Only Claude's hosted callback and apps on the user's own computer, so a stranger who registers
// a client can't have an authorization code sent to a site of theirs.
export function redirectAllowed(uri: string): boolean {
  if (uri === CLAUDE_CALLBACK) return true
  const url = URL.canParse(uri) ? new URL(uri) : undefined
  return url?.protocol === 'http:' && LOOPBACK.has(url.hostname)
}

// An authorization server for one person: whoever knows the connection password.
export class OwnerAuth implements OAuthServerProvider {
  private state: State
  private codes = new Map<string, Code>()
  private replies = new Map<string, { tokens: OAuthTokens; until: number }>()

  constructor(
    private file: string,
    private password: string,
    private resource: URL,
    private now: () => number = Date.now,
  ) {
    if (password.length < MIN_PASSWORD) throw new Error(`The connection password must be at least ${MIN_PASSWORD} characters.`)
    const saved = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as State) : undefined
    const signingKey = saved?.signingKey ?? token()
    const fingerprint = createHmac('sha256', signingKey).update(`password:${password}`).digest('base64url')
    // A new password signs everyone out.
    this.state = { signingKey, password: fingerprint, grants: saved?.password === fingerprint ? saved.grants : [] }
    this.save()
  }

  // A client id carries its own signed redirect URIs, so open registration stores nothing.
  readonly clientsStore: OAuthRegisteredClientsStore = {
    registerClient: (client) => {
      const uris = client.redirect_uris
      if (!uris.length || !uris.every(redirectAllowed)) throw new InvalidClientMetadataError('Only Claude and apps on this computer can connect.')
      const payload = Buffer.from(JSON.stringify(uris)).toString('base64url')
      if (payload.length > 1000) throw new InvalidClientMetadataError('Too many redirect URIs.')
      return this.client(`${payload}.${this.sign(payload)}`, uris, client.client_name)
    },
    getClient: (id) => {
      const [payload, signature, extra] = id.split('.')
      if (!payload || !signature || extra !== undefined || !same(signature, this.sign(payload))) return undefined
      return this.client(id, JSON.parse(Buffer.from(payload, 'base64url').toString()) as string[])
    },
  }

  private client(id: string, redirectUris: string[], name?: string): OAuthClientInformationFull {
    return {
      client_id: id,
      client_name: name,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }
  }

  private sign(payload: string): string {
    return createHmac('sha256', this.state.signingKey).update(`client:${payload}`).digest('base64url')
  }

  // GET shows the sign-in page; the page posts the same request back with the password.
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.checkResource(params.resource)
    const attempt: unknown = res.req.method === 'POST' ? res.req.body?.password : undefined
    if (typeof attempt !== 'string' || !same(attempt.trim(), this.password)) {
      const html = signInPage(client, params, attempt !== undefined)
      // No form-action: browsers apply it to the redirect that follows, which would block the return to Claude.
      res.set({
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
      })
      res.status(attempt === undefined ? 200 : 401).type('html').send(html)
      return
    }
    for (const [hash, code] of this.codes) if (code.expires <= this.now()) this.codes.delete(hash)
    const code = token()
    this.codes.set(sha256(code), { clientId: client.client_id, redirectUri: params.redirectUri, challenge: params.codeChallenge, expires: this.now() + CODE_MS })
    const back = new URL(params.redirectUri)
    back.searchParams.set('code', code)
    if (params.state !== undefined) back.searchParams.set('state', params.state)
    res.redirect(302, back.href)
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    return this.code(client, code).challenge
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, code: string, _verifier?: string, redirectUri?: string, resource?: URL): Promise<OAuthTokens> {
    this.checkResource(resource)
    const issued = this.code(client, code)
    this.codes.delete(sha256(code))
    if (redirectUri !== undefined && redirectUri !== issued.redirectUri) throw new InvalidGrantError('redirect_uri does not match')
    const grant: Grant = { clientId: client.client_id, access: [], refresh: '', refreshExpires: 0, retired: [] }
    this.state.grants.push(grant)
    return this.issue(grant)
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, _scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    this.checkResource(resource)
    const hash = sha256(refreshToken)
    const now = this.now()
    const grant = this.state.grants.find((g) => g.clientId === client.client_id && (g.refresh === hash || g.retired.some((r) => r.hash === hash)))
    if (!grant || grant.refreshExpires <= now) throw new InvalidGrantError('Sign in again.')
    if (grant.refresh === hash) return this.issue(grant)
    const reply = this.replies.get(hash)
    if (reply && reply.until > now) return reply.tokens
    this.drop(grant)
    throw new InvalidGrantError('Sign in again.')
  }

  async verifyAccessToken(accessToken: string): Promise<AuthInfo> {
    const hash = sha256(accessToken)
    for (const grant of this.state.grants) {
      const access = grant.access.find((a) => a.hash === hash && a.expires > this.now())
      if (access) return { token: accessToken, clientId: grant.clientId, scopes: [], expiresAt: Math.floor(access.expires / 1000), resource: this.resource }
    }
    throw new InvalidTokenError('Token is invalid or has expired')
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const hash = sha256(request.token)
    const grant = this.state.grants.find((g) => g.clientId === client.client_id && (g.refresh === hash || g.access.some((a) => a.hash === hash)))
    if (grant) this.drop(grant)
  }

  private code(client: OAuthClientInformationFull, code: string): Code {
    const issued = this.codes.get(sha256(code))
    if (!issued || issued.expires <= this.now() || issued.clientId !== client.client_id) throw new InvalidGrantError('The authorization code is invalid or has expired')
    return issued
  }

  private checkResource(resource?: URL): void {
    if (resource && resource.href.replace(/\/$/, '') !== this.resource.href.replace(/\/$/, '')) throw new InvalidTargetError('Unknown resource')
  }

  private issue(grant: Grant): OAuthTokens {
    const now = this.now()
    const access = token()
    const refresh = token()
    const tokens: OAuthTokens = { access_token: access, token_type: 'Bearer', expires_in: ACCESS_MS / 1000, refresh_token: refresh }
    for (const [hash, reply] of this.replies) if (reply.until <= now) this.replies.delete(hash)
    if (grant.refresh) {
      grant.retired = [...grant.retired.filter((r) => r.expires > now), { hash: grant.refresh, expires: grant.refreshExpires }]
      this.replies.set(grant.refresh, { tokens, until: now + REUSE_GRACE_MS })
    }
    grant.access = [...grant.access.filter((a) => a.expires > now), { hash: sha256(access), expires: now + ACCESS_MS }]
    grant.refresh = sha256(refresh)
    grant.refreshExpires = now + REFRESH_MS
    this.state.grants = this.state.grants.filter((g) => g.refreshExpires > now)
    this.save()
    return tokens
  }

  private drop(grant: Grant): void {
    this.state.grants = this.state.grants.filter((g) => g !== grant)
    this.save()
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.state), { mode: 0o600 })
    renameSync(`${this.file}.tmp`, this.file)
  }
}

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

function signInPage(client: OAuthClientInformationFull, params: AuthorizationParams, wrong: boolean): string {
  const host = new URL(params.redirectUri).hostname
  const fields: Record<string, string | undefined> = {
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: params.redirectUri,
    code_challenge: params.codeChallenge,
    code_challenge_method: 'S256',
    state: params.state,
    resource: params.resource?.href,
  }
  const hidden = Object.entries(fields)
    .filter((f): f is [string, string] => f[1] !== undefined)
    .map(([name, value]) => `<input type="hidden" name="${name}" value="${escape(value)}">`)
    .join('')
  const who = LOOPBACK.has(host) ? `an app on this computer (${host})` : host
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Connect to Canban</title>
<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:26rem;margin:12vh auto;padding:0 1.25rem}h1{font-size:1.4rem}label{display:block;margin-bottom:.35rem}input,button{font:inherit;width:100%;box-sizing:border-box;padding:.6rem}button{margin-top:1rem}.wrong{color:#c62828}</style></head>
<body><h1>Connect to Canban</h1>
<p>This lets <strong>${escape(who)}</strong> read and change every board this server's agent is on. Only continue if you just started this yourself.</p>
<form method="post" action="/authorize">${hidden}
<label for="password">Connection password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
${wrong ? '<p class="wrong" role="alert">That password is not right.</p>' : ''}
<button>Connect</button></form></body></html>`
}
