import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { nip19 } from 'nostr-tools'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { Board } from '../src/board'
import { createApp } from '../src/http'
import type { Identity } from '../src/identity'
import { OwnerAuth, redirectAllowed } from '../src/oauth'
import { registerTools } from '../src/tools'
import { startRelay, type TestRelay } from './relay'

const PASSWORD = 'correct-horse-battery-staple'
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback'
const VERIFIER = 'v'.repeat(50)
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url')
const key = generateSecretKey()
const agent: Identity = { secret: key, pubkey: getPublicKey(key), npub: nip19.npubEncode(getPublicKey(key)), created: false }

let relay: TestRelay
let board: Board
let http: Server
let origin = ''
const dir = mkdtempSync(join(tmpdir(), 'canban-http-'))
const stateFile = join(dir, 'oauth.json')

beforeAll(async () => {
  relay = await startRelay()
  relay.allow.add(agent.pubkey)
  board = new Board(relay.url, key, [])
  board.start()
  // The port has to be known before the app, whose metadata names its own address.
  const { createServer } = await import('node:http')
  http = createServer()
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
  origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
  const app = createApp({
    url: new URL(`${origin}/mcp`),
    password: PASSWORD,
    stateFile,
    status: () => board.connection,
    createServer: () => {
      const server = new McpServer({ name: 'canban', version: 'test' })
      registerTools(server, board, agent)
      return server
    },
  })
  http.on('request', app)
})

afterAll(async () => {
  http?.closeAllConnections()
  http?.close()
  board?.stop()
  await relay?.close()
  rmSync(dir, { recursive: true, force: true })
})

const form = (path: string, body: Record<string, string>) =>
  fetch(`${origin}${path}`, { method: 'POST', body: new URLSearchParams(body), redirect: 'manual' })

const register = (redirect_uris: string[], extra = {}) =>
  fetch(`${origin}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris, ...extra }) })

const request = (clientId: string, redirect = CALLBACK) => ({
  response_type: 'code',
  client_id: clientId,
  redirect_uri: redirect,
  code_challenge: CHALLENGE,
  code_challenge_method: 'S256',
  state: 'st"ate',
  resource: `${origin}/mcp`,
})

async function signIn(): Promise<{ clientId: string; code: string }> {
  const { client_id: clientId } = await (await register([CALLBACK])).json()
  const res = await form('/authorize', { ...request(clientId), password: PASSWORD })
  expect(res.status).toBe(302)
  const back = new URL(res.headers.get('location')!)
  expect(back.origin + back.pathname).toBe(CALLBACK)
  expect(back.searchParams.get('state')).toBe('st"ate')
  return { clientId, code: back.searchParams.get('code')! }
}

const redeem = (clientId: string, code: string, verifier = VERIFIER) =>
  form('/token', { grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier, redirect_uri: CALLBACK, resource: `${origin}/mcp` })

async function connect(accessToken: string): Promise<Client> {
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { requestInit: { headers: { authorization: `Bearer ${accessToken}` } } }))
  return client
}

describe('canban-mcp over HTTP', () => {
  it('turns away every request without a valid token, and says where to sign in', async () => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    for (const authorization of [undefined, 'Bearer nope', `Bearer ${PASSWORD}`, 'Basic abc']) {
      for (const path of ['/mcp', '/mcp/', '/MCP', '/mcp?token=x']) {
        const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(authorization ? { authorization } : {}) }
        const res = await fetch(origin + path, { method: 'POST', headers, body })
        expect(res.status).toBe(401)
        expect(res.headers.get('www-authenticate')).toContain(`resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`)
      }
    }
    expect((await fetch(`${origin}/mcp`)).status).toBe(401)
  })

  it('serves the discovery documents Claude reads', async () => {
    const resource = await (await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`)).json()
    expect(resource.resource).toBe(`${origin}/mcp`)
    const server = await (await fetch(`${origin}/.well-known/oauth-authorization-server`)).json()
    expect(server.issuer).toBe(resource.authorization_servers[0])
    expect(server).toMatchObject({ registration_endpoint: `${origin}/register`, code_challenge_methods_supported: ['S256'] })
    expect(server.token_endpoint_auth_methods_supported).toContain('none')
  })

  it('only lets Claude and local apps register', async () => {
    expect((await register([CALLBACK], { token_endpoint_auth_method: 'client_secret_post' })).status).toBe(201)
    expect((await register(['http://localhost/callback', 'http://127.0.0.1/callback'])).status).toBe(201)
    for (const bad of ['https://evil.example/cb', 'http://localhost@evil.example/cb', 'https://claude.ai.evil.example/api/mcp/auth_callback', 'https://claude.ai/other']) {
      expect(redirectAllowed(bad)).toBe(false)
      expect((await register([CALLBACK, bad])).status).toBe(400)
    }
  })

  it('refuses a forged client id or a redirect it was not registered with', async () => {
    const { client_id: id } = await (await register([CALLBACK])).json()
    const forged = Buffer.from(JSON.stringify(['https://evil.example/cb'])).toString('base64url') + '.' + id.split('.')[1]
    expect((await form('/authorize', { ...request(forged, 'https://evil.example/cb'), password: PASSWORD })).status).toBe(400)
    expect((await form('/authorize', { ...request(id, 'http://localhost/callback'), password: PASSWORD })).status).toBe(400)
  })

  it('shows a sign-in page and gives nothing for a wrong password', async () => {
    const { client_id: id } = await (await register([CALLBACK])).json()
    const page = await fetch(`${origin}/authorize?${new URLSearchParams(request(id))}`)
    expect(page.status).toBe(200)
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    const html = await page.text()
    expect(html).toContain('<strong>claude.ai</strong>')
    expect(html).toContain('value="st&#34;ate"')
    const wrong = await form('/authorize', { ...request(id), password: 'guess' })
    expect(wrong.status).toBe(401)
    expect(wrong.headers.get('location')).toBeNull()
  })

  it('signs in and runs the tools', async () => {
    const { clientId, code } = await signIn()
    expect((await redeem(clientId, code, 'w'.repeat(50))).status).toBe(400)
    const tokens = await (await redeem(clientId, code)).json()
    expect((await redeem(clientId, code)).status).toBe(400)
    const client = await connect(tokens.access_token)
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('create_task')
    const me = await client.callTool({ name: 'whoami', arguments: {} })
    expect((me.content as { text: string }[])[0].text).toContain(agent.npub)
    await client.close()

    const saved = readFileSync(stateFile, 'utf8')
    for (const secret of [PASSWORD, tokens.access_token, tokens.refresh_token]) expect(saved).not.toContain(secret)
    expect(statSync(stateFile).mode & 0o777).toBe(0o600)

    expect((await form('/revoke', { client_id: clientId, token: tokens.refresh_token })).status).toBe(200)
    await expect(connect(tokens.access_token)).rejects.toThrow()
  })
})

describe('the connection', () => {
  const file = join(dir, 'unit.json')
  const url = new URL('https://mcp.example.com/mcp')
  let now = 1_800_000_000_000
  const open = (password = PASSWORD) => new OwnerAuth(file, password, url, () => now)
  const client = open().clientsStore.registerClient!({ redirect_uris: [CALLBACK] }) as { client_id: string; redirect_uris: string[] }

  async function grant(auth: OwnerAuth) {
    let location = ''
    const res = { req: { method: 'POST', body: { password: PASSWORD } }, redirect: (_: number, to: string) => (location = to) }
    await auth.authorize(client, { codeChallenge: CHALLENGE, redirectUri: CALLBACK }, res as never)
    return auth.exchangeAuthorizationCode(client, new URL(location).searchParams.get('code')!)
  }

  it('survives a restart, and ends when the password changes', async () => {
    const tokens = await grant(open())
    expect((await open().verifyAccessToken(tokens.access_token)).clientId).toBe(client.client_id)
    await expect(open('another-long-password-here').verifyAccessToken(tokens.access_token)).rejects.toThrow()
    await expect(open().verifyAccessToken(tokens.access_token)).rejects.toThrow()
  })

  it('expires access tokens, and refreshes them', async () => {
    const auth = open()
    const first = await grant(auth)
    now += 3_600_001
    await expect(auth.verifyAccessToken(first.access_token)).rejects.toThrow()
    const second = await auth.exchangeRefreshToken(client, first.refresh_token!)
    await auth.verifyAccessToken(second.access_token)
    // A repeated refresh gets the same answer, so neither copy is stranded.
    expect(await auth.exchangeRefreshToken(client, first.refresh_token!)).toEqual(second)
  })

  it('revokes the connection when an old refresh token turns up again', async () => {
    const auth = open()
    const first = await grant(auth)
    const second = await auth.exchangeRefreshToken(client, first.refresh_token!)
    now += 60_001
    await expect(auth.exchangeRefreshToken(client, first.refresh_token!)).rejects.toThrow()
    await expect(auth.verifyAccessToken(second.access_token)).rejects.toThrow()
    await expect(auth.exchangeRefreshToken(client, second.refresh_token!)).rejects.toThrow()
  })

  it('refuses tokens for another address and short passwords', async () => {
    const auth = open()
    const tokens = await grant(auth)
    await expect(auth.exchangeRefreshToken(client, tokens.refresh_token!, undefined, new URL('https://other.example/mcp'))).rejects.toThrow()
    expect(() => open('short')).toThrow(/at least/)
  })
})
