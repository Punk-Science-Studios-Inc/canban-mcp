import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import type { Server } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import express from 'express'
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js'
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { OwnerAuth } from './oauth'

export interface HttpOptions {
  // The public address of the MCP endpoint, exactly as entered in Claude.
  url: URL
  password: string
  stateFile: string
  // Called for each request: every one is answered by its own server over the shared board.
  createServer: () => McpServer
  status: () => string
}

export function createApp({ url, password, stateFile, createServer, status }: HttpOptions): express.Express {
  const provider = new OwnerAuth(stateFile, password, url)
  const app = express()
  app.disable('x-powered-by')
  // The proxy in front is on this machine or a Docker bridge; its X-Forwarded-For feeds the rate limits.
  app.set('trust proxy', 'loopback, uniquelocal')
  app.get('/health', (_req, res) => void res.json({ status: 'ok', relay: status() }))
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: new URL(url.origin),
      resourceServerUrl: url,
      resourceName: 'Canban',
      authorizationOptions: { rateLimit: { max: 30 } },
    }),
  )
  app.use(url.pathname, requireBearerAuth({ verifier: provider, expectedResource: url, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(url) }))
  // Parsed only once signed in.
  app.post(url.pathname, express.json({ limit: '1mb' }), async (req, res) => {
    const server = createServer()
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.on('close', () => void server.close())
    await server.connect(transport)
    await transport.handleRequest(req, res, req.body)
  })
  app.all(url.pathname, (_req, res) => void res.status(405).set('Allow', 'POST').end())
  return app
}

// CANBAN_HTTP_PASSWORD, or a file created on first run like the agent's key.
function loadPassword(env: NodeJS.ProcessEnv, file: string): string {
  if (env.CANBAN_HTTP_PASSWORD) return env.CANBAN_HTTP_PASSWORD.trim()
  if (existsSync(file)) return readFileSync(file, 'utf8').trim()
  const password = randomBytes(24).toString('base64url')
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, password + '\n', { mode: 0o600 })
  chmodSync(file, 0o600)
  console.error(`canban-mcp: new connection password saved to ${file}. Enter it when Claude opens the sign-in page.`)
  return password
}

export async function serveHttp(createServer: () => McpServer, status: () => string, env = process.env): Promise<Server> {
  if (!env.CANBAN_HTTP_URL) throw new Error('Set CANBAN_HTTP_URL to the public address of the MCP endpoint, for example https://mcp.example.com/mcp.')
  const url = new URL(env.CANBAN_HTTP_URL)
  if (url.pathname === '/' || url.search || url.hash) throw new Error('CANBAN_HTTP_URL needs a path and no query, for example https://mcp.example.com/mcp.')
  const dir = env.CANBAN_HTTP_DIR ?? join(env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'canban', 'http')
  const app = createApp({ url, password: loadPassword(env, join(dir, 'password')), stateFile: join(dir, 'oauth.json'), createServer, status })
  const port = Number(env.CANBAN_HTTP_PORT ?? 8086)
  const host = env.CANBAN_HTTP_HOST ?? '127.0.0.1'
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host, (error?: Error) => {
      if (error) return reject(error)
      console.error(`canban-mcp: serving ${url.href} on ${host}:${port}`)
      resolve(server)
    })
  })
}
