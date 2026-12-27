/** End-to-end tests for the authenticated desktop-win7 local model tunnel, loopback bridge, and custom-fetch integration. */
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer as createHttpServer, createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { createRequire } from 'node:module'
import { connect as netConnect, Server as NetServer } from 'node:net'
import { Duplex } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { hashPassword } from '../src/crypto/password.ts'
import { openEnterpriseDb } from '../src/db/schema.ts'
import EnterpriseServer, {
  type HostedWebLaunchContext,
  type HostedWebLaunchedProcess,
  type HostedWebLauncher,
} from '../src/index.ts'
import { localLlmTunnelUpgradeRoute } from '../src/http/local-llm-tunnel-routes.ts'
import { LocalLlmBridge, type LocalLlmBridgeOptions } from '../src/services/local-llm-bridge.ts'
import { HostedWebManager } from '../src/services/hosted-web-manager.ts'
import {
  LocalLlmTunnelRegistry,
  parseLocalLlmTunnelMessage,
  type LocalLlmDispatchRequest,
  type LocalLlmDispatchResult,
  type LocalLlmResponseHandlers,
  type LocalLlmTunnelConnection,
  type LocalLlmTunnelMessage,
} from '../src/services/local-llm-tunnel.ts'
import { createCustomProviderFetch, KEYLESS_API_KEY_PLACEHOLDER } from '../../../llm/llm-pi-ai/src/custom-fetch.ts'

const START = 1_763_600_000_000
const selfSignedCert = readFileSync(fileURLToPath(new URL('../../../llm/llm-pi-ai/tests/fixtures/self-signed-cert.pem', import.meta.url)), 'utf8')
const selfSignedKey = readFileSync(fileURLToPath(new URL('../../../llm/llm-pi-ai/tests/fixtures/self-signed-key.pem', import.meta.url)), 'utf8')

interface TunnelClientOptions {
  getServerUrl: () => string
  getCookie: () => Promise<string> | string
  getCaPem?: () => string | null
  pingIntervalMs?: number
  pongTimeoutMs?: number
  minReconnectDelayMs?: number
  maxReconnectDelayMs?: number
  autoReconnect?: boolean
  authorizeTargetOrigin?: (request: { origin: string; url: string; tlsInsecureSkipVerify: boolean }) => Promise<{ allowed: boolean }>
  logger?: { info?: (message: string) => void; warn?: (message: string) => void }
}

interface TunnelClientLike {
  readonly connected: boolean
  syncSession(): Promise<void>
  stop(): void
  on(event: string, listener: (...args: unknown[]) => void): void
}

interface TunnelClientModule {
  LocalLlmTunnelClient: new (options: TunnelClientOptions) => TunnelClientLike
}

const requireCjs = createRequire(import.meta.url)
const { LocalLlmTunnelClient } = requireCjs('../../../../apps/desktop-win7/src/local-llm-tunnel.js') as TunnelClientModule

afterEach(() => {
  vi.unstubAllEnvs()
})

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await delay(10)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function listenServer(server: Server): Promise<number> {
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Server has no TCP port')
  return address.port
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolveClose) => {
    server.close(() => { resolveClose() })
    server.closeAllConnections()
  })
}

interface StubRecord {
  readonly userId: string
  readonly port: number
  readonly launchToken: string
  readonly internalCookie: string
  readonly context: HostedWebLaunchContext
  stopped: boolean
}

function createStubLauncher(): { launcher: HostedWebLauncher; records: StubRecord[] } {
  const records: StubRecord[] = []
  const launcher: HostedWebLauncher = async (context) => {
    const launchToken = 'lt_' + randomBytes(8).toString('hex')
    const internalCookie = `dsh-auth-${context.userId}=secret_${randomBytes(8).toString('hex')}`
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const target = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (target.pathname === '/' && target.searchParams.get('token') === launchToken) {
        res.writeHead(302, {
          location: '/',
          'set-cookie': `${internalCookie}; Path=/; HttpOnly; SameSite=Strict`,
        })
        res.end()
        return
      }
      res.writeHead(404)
      res.end()
    })
    const port = await listenServer(server)
    const record: StubRecord = {
      userId: context.userId,
      port,
      launchToken,
      internalCookie,
      context,
      stopped: false,
    }
    records.push(record)
    const launched: HostedWebLaunchedProcess = {
      port,
      launchToken,
      async stop() {
        if (record.stopped) return
        record.stopped = true
        await closeServer(server)
      },
    }
    return launched
  }
  return { launcher, records }
}

interface PreparedUser {
  readonly userId: string
  readonly accessToken: string
  readonly refreshToken: string
  readonly cookiePair: string
  readonly cookieValue: string
  readonly bridgeUrl: string
  readonly bridgeToken: string
}

async function createTunnelFixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-local-llm-tunnel-'))
  const ctx = new Context()
  const stub = createStubLauncher()
  const clients: TunnelClientLike[] = []
  onTestFinished(async () => {
    for (const client of clients) client.stop()
    try {
      await ctx.fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  const bootstrapPassword = randomBytes(24).toString('base64url')
  const clientKey = randomBytes(32).toString('base64url')
  const dbPath = join(root, 'enterprise.sqlite')
  const dbConfig = { dbPath, bootstrapAdminUsername: 'u1', bootstrapAdminPassword: bootstrapPassword }
  const users: Record<string, { id: string; username: string; password: string }> = {}
  let companyId = ''

  const db = await openEnterpriseDb(dbConfig)
  try {
    db.prepare("UPDATE users SET role = 'user', must_change_password = 0 WHERE username = 'u1'").run()
    const row = db.prepare("SELECT id, company_id, department_id FROM users WHERE username = 'u1'").get() as {
      id: string
      company_id: string
      department_id: string
    }
    companyId = row.company_id
    users['u1'] = { id: row.id, username: 'u1', password: bootstrapPassword }
    const insertUser = db.prepare(`
      INSERT INTO users (
        id, username, display_name, employee_no, company_id, company, department_id, department,
        password_hash, role, status, must_change_password, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, '默认单位', ?, '默认部门', ?, 'user', ?, ?, ?, ?)
    `)
    const addUser = (name: string): void => {
      const id = 'usr_' + randomBytes(16).toString('hex')
      const password = randomBytes(18).toString('base64url')
      insertUser.run(id, name, name, name, companyId, row.department_id, hashPassword(password), 'active', 0, START, START)
      users[name] = { id, username: name, password }
    }
    addUser('u2')
    addUser('u3')
    addUser('u4')
    db.prepare(`
      INSERT INTO client_keys (id, name, key_hash, last4, status, created_at)
      VALUES ('ck_local_llm_01', 'Local LLM test key', ?, ?, 'active', ?)
    `).run(createHash('sha256').update(clientKey).digest('hex'), clientKey.slice(-4), START)
  } finally {
    db.close()
  }

  let now = START
  await ctx.plugin(Timer)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(EnterpriseServer, EnterpriseServer.Config({
    ...dbConfig,
    upstreamTimeoutMs: 30_000,
    maxJsonBodyBytes: 2_097_152,
    maxCsvBodyBytes: 10_485_760,
    cleanupIntervalMs: 3_600_000,
    clock: () => now,
    hostedWeb: {
      enabled: true,
      dataDir: root,
      maxInstances: 20,
      idleTimeoutMs: 1_800_000,
      sessionTtlSeconds: 90 * 86_400 + 60,
      startupTimeoutMs: 10_000,
      gatewayBaseUrl: 'https://harness.jz',
      launcher: stub.launcher,
    },
  }))
  const origin = ctx.webServer.getOrigin()
  const port = Number(new URL(origin).port)

  async function loginUser(name: string): Promise<{ accessToken: string; refreshToken: string; userId: string }> {
    const user = users[name]
    if (user === undefined) throw new Error(`Unknown test user ${name}`)
    const res = await fetch(origin + '/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: user.username, password: user.password, companyId }),
    })
    expect(res.status).toBe(200)
    const body = await res.json() as { accessToken: string; refreshToken?: string; userId: string }
    return {
      accessToken: body.accessToken,
      refreshToken: body.refreshToken ?? 'dummy-refresh-token',
      userId: body.userId,
    }
  }

  async function prepareUser(name: string): Promise<PreparedUser> {
    const login = await loginUser(name)
    const res = await fetch(origin + '/app/session', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${login.accessToken}`,
        'x-dsh-client-key': clientKey,
      },
      body: JSON.stringify({ refreshToken: login.refreshToken }),
    })
    expect(res.status).toBe(200)
    const setCookie = res.headers.get('set-cookie')
    if (setCookie === null) throw new Error('Missing hosted session cookie')
    const cookiePair = setCookie.split(';', 1)[0]?.trim() ?? ''
    const cookieValue = cookiePair.slice(cookiePair.indexOf('=') + 1)
    const record = stub.records.find(item => item.userId === login.userId)
    if (record === undefined) throw new Error(`Missing hosted launcher record for ${login.userId}`)
    const bridgeUrl = record.context.env['DSH_LOCAL_LLM_BRIDGE_URL'] ?? ''
    const bridgeToken = record.context.env['DSH_LOCAL_LLM_BRIDGE_TOKEN'] ?? ''
    return {
      userId: login.userId,
      accessToken: login.accessToken,
      refreshToken: login.refreshToken,
      cookiePair,
      cookieValue,
      bridgeUrl,
      bridgeToken,
    }
  }

  async function connectTunnel(cookieValue: string, options: Partial<TunnelClientOptions> = {}): Promise<TunnelClientLike> {
    const client = new LocalLlmTunnelClient({
      getServerUrl: () => origin,
      getCookie: async () => cookieValue,
      getCaPem: () => null,
      authorizeTargetOrigin: async () => ({ allowed: true }),
      pingIntervalMs: 60_000,
      pongTimeoutMs: 120_000,
      minReconnectDelayMs: 30,
      maxReconnectDelayMs: 240,
      ...options,
    })
    clients.push(client)
    await client.syncSession()
    await waitFor(() => client.connected, 4_000, 'desktop tunnel connection')
    return client
  }

  return {
    root,
    dbPath,
    origin,
    port,
    clientKey,
    stub,
    users,
    prepareUser,
    connectTunnel,
    execSql(sql: string): void {
      const admin = new DatabaseSync(dbPath, { timeout: 5_000 })
      try { admin.exec(sql) } finally { admin.close() }
    },
    advance(ms: number): void { now += ms },
  }
}

async function rawUpgrade(port: number, path: string, headers: Record<string, string> = {}): Promise<{
  statusLine: string
  headersText: string
  socket: import('node:net').Socket
  rest: Buffer
}> {
  return new Promise((resolveUpgrade, rejectUpgrade) => {
    const socket = netConnect({ host: '127.0.0.1', port })
    socket.once('error', rejectUpgrade)
    socket.once('connect', () => {
      const wsKey = randomBytes(16).toString('base64')
      const reqLines = [
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${String(port)}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
        ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`),
        '',
        '',
      ]
      socket.write(reqLines.join('\r\n'))
    })
    let buffered = Buffer.alloc(0)
    const onData = (chunk: Buffer): void => {
      buffered = Buffer.concat([buffered, chunk])
      const index = buffered.indexOf('\r\n\r\n')
      if (index === -1) return
      socket.off('data', onData)
      const headText = buffered.subarray(0, index).toString('utf8')
      const rest = buffered.subarray(index + 4)
      const [statusLine = '', ...restLines] = headText.split('\r\n')
      resolveUpgrade({ statusLine, headersText: restLines.join('\r\n'), socket, rest })
    }
    socket.on('data', onData)
  })
}

async function postBridge(bridgeUrl: string, token: string | undefined, payload: Record<string, unknown>): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (token !== undefined) headers.authorization = `Bearer ${token}`
  return fetch(bridgeUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  })
}

function bridgePayload(url: string, headers: Record<string, string> = {}, body = ''): Record<string, unknown> {
  return {
    url,
    method: 'POST',
    headers,
    body: Buffer.from(body, 'utf8').toString('base64'),
    tlsInsecureSkipVerify: false,
  }
}

async function readResponseText(response: Response): Promise<string> {
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    text += decoder.decode(value, { stream: true })
  }
  text += decoder.decode()
  return text
}

describe('local model tunnel (way B)', () => {
  it('streams SSE chunks incrementally through desktop tunnel and strips keyless auth headers', async () => {
    const fixture = await createTunnelFixture()
    const alice = await fixture.prepareUser('u1')
    expect(alice.bridgeUrl.startsWith('http://127.0.0.1:')).toBe(true)
    expect(alice.bridgeToken).toMatch(/^[0-9a-f]{64}$/u)
    await fixture.connectTunnel(alice.cookieValue)

    let releaseFirst = (): void => {}
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    let firstReceivedAt = 0
    let thirdWrittenAt = 0
    let capturedHeaders: IncomingHttpHeaders = {}
    const upstream = createHttpServer((req, res) => {
      capturedHeaders = req.headers
      req.resume()
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.write('data: chunk-1\n\n')
      void firstGate.then(() => {
        res.write('data: chunk-2\n\n')
        res.write('data: chunk-3\n\n')
        thirdWrittenAt = Date.now()
        res.end()
      })
    })
    const upstreamPort = await listenServer(upstream)
    onTestFinished(() => closeServer(upstream))

    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_URL', alice.bridgeUrl)
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_TOKEN', alice.bridgeToken)
    const customFetch = createCustomProviderFetch({ allowLocalBridge: true, stripAuthHeaders: true })
    onTestFinished(() => { customFetch.close() })
    const response = await customFetch(`http://127.0.0.1:${String(upstreamPort)}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${KEYLESS_API_KEY_PLACEHOLDER}`,
        'x-api-key': KEYLESS_API_KEY_PLACEHOLDER,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'local-model', stream: true }),
    })
    expect(response.status).toBe(200)
    const reader = response.body?.getReader()
    expect(reader).toBeDefined()
    if (reader === undefined) throw new Error('Missing response body reader')
    let firstText = ''
    let restText = ''
    try {
      const first = await Promise.race([
        reader.read().then(value => ({ ok: true as const, value })),
        delay(2_000).then(() => ({ ok: false as const })),
      ])
      firstReceivedAt = Date.now()
      expect(first.ok, 'first SSE chunk was buffered until stream end').toBe(true)
      if (!first.ok || first.value.done) throw new Error('Expected first SSE chunk')
      firstText = Buffer.from(first.value.value).toString('utf8')
      releaseFirst()
      const decoder = new TextDecoder()
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        restText += decoder.decode(chunk.value, { stream: true })
      }
      restText += decoder.decode()
    } finally {
      releaseFirst()
      await reader.cancel().catch(() => {})
    }
    expect(firstText).toContain('data: chunk-1')
    expect(firstText).not.toContain('chunk-3')
    expect(firstText + restText).toContain('data: chunk-2')
    expect(firstText + restText).toContain('data: chunk-3')
    expect(thirdWrittenAt).toBeGreaterThanOrEqual(firstReceivedAt)
    expect(capturedHeaders.authorization).toBeUndefined()
    expect(capturedHeaders['x-api-key']).toBeUndefined()
  })

  it('passes per-request tlsInsecureSkipVerify through without weakening global TLS', async () => {
    const fixture = await createTunnelFixture()
    const alice = await fixture.prepareUser('u1')
    await fixture.connectTunnel(alice.cookieValue)
    const upstream = createHttpsServer({ cert: selfSignedCert, key: selfSignedKey }, (req, res) => {
      req.resume()
      const body = JSON.stringify({ ok: true })
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) })
      res.end(body)
    })
    const upstreamPort = await listenServer(upstream)
    onTestFinished(() => closeServer(upstream))
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_URL', alice.bridgeUrl)
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_TOKEN', alice.bridgeToken)

    const targetUrl = `https://127.0.0.1:${String(upstreamPort)}/v1/models`
    const strict = createCustomProviderFetch({ allowLocalBridge: true, stripAuthHeaders: true, tlsInsecureSkipVerify: false })
    onTestFinished(() => { strict.close() })
    const rejected = await strict(targetUrl)
    expect(rejected.status).toBe(502)

    const insecure = createCustomProviderFetch({ allowLocalBridge: true, stripAuthHeaders: true, tlsInsecureSkipVerify: true })
    onTestFinished(() => { insecure.close() })
    const accepted = await insecure(targetUrl)
    expect(accepted.status).toBe(200)
    expect(await accepted.json()).toEqual({ ok: true })

    // Global fetch still refuses the same self-signed endpoint.
    await expect(globalThis.fetch(targetUrl)).rejects.toThrow()
    expect(process.env['NODE_TLS_REJECT_UNAUTHORIZED']).toBeUndefined()
  })

  it('aborts the local upstream request immediately when the consumer AbortSignal fires', async () => {
    const fixture = await createTunnelFixture()
    const alice = await fixture.prepareUser('u1')
    await fixture.connectTunnel(alice.cookieValue)
    let requestStarted = false
    let resolveClosed = (): void => {}
    const upstreamClosed = new Promise<void>((resolve) => { resolveClosed = resolve })
    const upstream = createHttpServer((req, res) => {
      requestStarted = true
      req.resume()
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: start\n\n')
      res.on('close', () => { resolveClosed() })
      req.socket.on('close', () => { resolveClosed() })
    })
    const upstreamPort = await listenServer(upstream)
    onTestFinished(() => closeServer(upstream))
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_URL', alice.bridgeUrl)
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_TOKEN', alice.bridgeToken)
    const customFetch = createCustomProviderFetch({ allowLocalBridge: true, stripAuthHeaders: true })
    onTestFinished(() => { customFetch.close() })
    const controller = new AbortController()
    const response = await customFetch(`http://127.0.0.1:${String(upstreamPort)}/v1/chat/completions`, {
      method: 'POST',
      body: '{"stream":true}',
      signal: controller.signal,
    })
    expect(response.status).toBe(200)
    await waitFor(() => requestStarted, 2_000, 'upstream request start')
    const reader = response.body?.getReader()
    expect(reader).toBeDefined()
    if (reader !== undefined) {
      const first = await reader.read()
      expect(Buffer.from(first.value ?? []).toString('utf8')).toContain('data: start')
      controller.abort()
      await reader.read().catch(() => undefined)
    } else {
      controller.abort()
    }
    const closedBeforeTimeout = await Promise.race([
      upstreamClosed.then(() => true),
      delay(2_000).then(() => false),
    ])
    expect(closedBeforeTimeout, 'upstream socket was not aborted').toBe(true)
  })

  it('replaces the old tunnel connection, aborts its pending request, and recovers after reconnect', async () => {
    const fixture = await createTunnelFixture()
    const alice = await fixture.prepareUser('u1')
    let hangClosed = false
    let resolveHangClosed = (): void => {}
    const hangClosedPromise = new Promise<void>((resolve) => { resolveHangClosed = resolve })
    const upstream = createHttpServer((req, res) => {
      const target = new URL(req.url ?? '/', 'http://127.0.0.1')
      req.resume()
      if (target.pathname === '/hang') {
        res.on('close', () => { hangClosed = true; resolveHangClosed() })
        req.socket.on('close', () => { hangClosed = true; resolveHangClosed() })
        return
      }
      const body = JSON.stringify({ ok: true })
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) })
      res.end(body)
    })
    const upstreamPort = await listenServer(upstream)
    onTestFinished(() => closeServer(upstream))
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_URL', alice.bridgeUrl)
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_TOKEN', alice.bridgeToken)
    const customFetch = createCustomProviderFetch({ allowLocalBridge: true, stripAuthHeaders: true })
    onTestFinished(() => { customFetch.close() })

    let firstConnectedCount = 0
    const clientA = await fixture.connectTunnel(alice.cookieValue, { autoReconnect: false })
    clientA.on('connected', () => { firstConnectedCount += 1 })
    expect(firstConnectedCount).toBe(0)
    const pending = customFetch(`http://127.0.0.1:${String(upstreamPort)}/hang`, { method: 'GET' })
    await delay(100)
    const clientB = await fixture.connectTunnel(alice.cookieValue, { autoReconnect: false })
    expect(clientB.connected).toBe(true)
    const pendingResponse = await pending
    expect(pendingResponse.status).toBe(502)
    const closedBeforeTimeout = await Promise.race([
      hangClosedPromise.then(() => true),
      delay(2_000).then(() => false),
    ])
    expect(closedBeforeTimeout, 'old tunnel pending upstream request was not aborted').toBe(true)
    expect(hangClosed).toBe(true)
    const recovered = await customFetch(`http://127.0.0.1:${String(upstreamPort)}/ok`, { method: 'GET' })
    expect(recovered.status).toBe(200)

    // Auto-reconnect client replaces the newer connection after the server closes it.
    let connectedCount = 0
    const autoClient = new LocalLlmTunnelClient({
      getServerUrl: () => fixture.origin,
      getCookie: async () => alice.cookieValue,
      getCaPem: () => null,
      authorizeTargetOrigin: async () => ({ allowed: true }),
      pingIntervalMs: 60_000,
      pongTimeoutMs: 120_000,
      minReconnectDelayMs: 30,
      maxReconnectDelayMs: 120,
      autoReconnect: true,
    })
    onTestFinished(() => { autoClient.stop() })
    autoClient.on('connected', () => { connectedCount += 1 })
    await autoClient.syncSession()
    await waitFor(() => connectedCount >= 1 && autoClient.connected, 3_000, 'auto client initial connect')
    const displacer = await fixture.connectTunnel(alice.cookieValue, { autoReconnect: false })
    expect(displacer.connected).toBe(true)
    await waitFor(() => connectedCount >= 2 && autoClient.connected, 3_000, 'auto client reconnect after disconnect')
    expect(autoClient.connected).toBe(true)
    const afterReconnect = await customFetch(`http://127.0.0.1:${String(upstreamPort)}/ok`, { method: 'GET' })
    expect(afterReconnect.status).toBe(200)
  })

  it('backs off exponentially when the tunnel endpoint repeatedly rejects connections', async () => {
    const server = createServer((req, res) => {
      req.resume()
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end('{}')
    })
    const port = await listenServer(server)
    onTestFinished(() => closeServer(server))
    const client = new LocalLlmTunnelClient({
      getServerUrl: () => `http://127.0.0.1:${String(port)}`,
      getCookie: async () => 'cookie-value',
      getCaPem: () => null,
      authorizeTargetOrigin: async () => ({ allowed: true }),
      minReconnectDelayMs: 40,
      maxReconnectDelayMs: 160,
      autoReconnect: true,
    })
    onTestFinished(() => { client.stop() })
    const delays: number[] = []
    client.on('reconnect_scheduled', (value) => { delays.push(Number(value)) })
    await client.syncSession()
    await waitFor(() => delays.length >= 3, 3_000, 'three reconnect backoff steps')
    expect(delays.slice(0, 3)).toEqual([40, 80, 160])
  })

  it('isolates users, rejects unauthenticated or disabled sessions, and blocks non-http protocols', async () => {
    const fixture = await createTunnelFixture()
    const alice = await fixture.prepareUser('u1')
    const bob = await fixture.prepareUser('u2')
    const disabled = await fixture.prepareUser('u3')
    const logoutUser = await fixture.prepareUser('u4')

    // Missing cookie and tampered cookie are rejected during upgrade.
    const noCookie = await rawUpgrade(fixture.port, '/app/__local-llm-tunnel')
    noCookie.socket.destroy()
    expect(noCookie.statusLine).toContain('401')
    const tamperIndex = Math.floor(alice.cookieValue.length / 2)
    const tamperChar = alice.cookieValue[tamperIndex] === 'A' ? 'B' : 'A'
    const tamperedValue = alice.cookieValue.slice(0, tamperIndex) + tamperChar + alice.cookieValue.slice(tamperIndex + 1)
    const tampered = await rawUpgrade(fixture.port, '/app/__local-llm-tunnel', {
      Cookie: `dsh_hosted_session=${tamperedValue}`,
    })
    tampered.socket.destroy()
    expect(tampered.statusLine).toContain('401')

    // Disabled account with a previously issued valid cookie is forbidden.
    fixture.execSql("UPDATE users SET status = 'disabled' WHERE username = 'u3'")
    const disabledUpgrade = await rawUpgrade(fixture.port, '/app/__local-llm-tunnel', {
      Cookie: disabled.cookiePair,
    })
    disabledUpgrade.socket.destroy()
    expect(disabledUpgrade.statusLine).toContain('403')

    const fakeToken = randomBytes(32).toString('hex')
    const unauthorizedBridge = await postBridge(alice.bridgeUrl, fakeToken, bridgePayload('http://127.0.0.1:1/x'))
    expect(unauthorizedBridge.status).toBe(401)

    // Only connect Bob's tunnel; Alice's bridge token must not reach it.
    await fixture.connectTunnel(bob.cookieValue)
    let upstreamHits = 0
    let lastHeaders: IncomingHttpHeaders = {}
    const upstream = createHttpServer((req, res) => {
      upstreamHits += 1
      lastHeaders = req.headers
      req.resume()
      const body = JSON.stringify({ ok: true })
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) })
      res.end(body)
    })
    const upstreamPort = await listenServer(upstream)
    onTestFinished(() => closeServer(upstream))
    const targetUrl = `http://127.0.0.1:${String(upstreamPort)}/probe`
    const aliceOffline = await postBridge(alice.bridgeUrl, alice.bridgeToken, bridgePayload(targetUrl))
    expect(aliceOffline.status).toBe(503)
    expect(aliceOffline.headers.get('x-dsh-bridge-fallback')).toBeNull()
    const aliceOfflineBody = await aliceOffline.json() as { error?: { code?: string; message?: string } }
    expect(aliceOfflineBody.error?.code).toBe('local_llm_tunnel_offline')
    expect(aliceOfflineBody.error?.message).toContain('桌面端本地模型隧道未连接')
    expect(upstreamHits).toBe(0)

    // Bob's tunnel forwards normally and rejects file:// before any upstream call.
    const bobOnline = await postBridge(bob.bridgeUrl, bob.bridgeToken, bridgePayload(targetUrl, {
      Authorization: 'Bearer real-secret-key',
    }))
    expect(bobOnline.status).toBe(200)
    expect(upstreamHits).toBe(1)
    expect(lastHeaders.authorization).toBe('Bearer real-secret-key')
    const blockedProtocol = await postBridge(bob.bridgeUrl, bob.bridgeToken, bridgePayload('file:///etc/hosts'))
    expect(blockedProtocol.status).toBe(502)
    const blockedBody = await blockedProtocol.json() as { error?: { message?: string } }
    expect(blockedBody.error?.message ?? '').toContain('Only http and https')

    // Logout revokes the child's one-time bridge token.
    const logoutRes = await fetch(fixture.origin + '/app/session', {
      method: 'DELETE',
      headers: { cookie: logoutUser.cookiePair, origin: fixture.origin },
    })
    expect(logoutRes.status).toBe(200)
    const revoked = await postBridge(logoutUser.bridgeUrl, logoutUser.bridgeToken, bridgePayload(targetUrl))
    expect(revoked.status).toBe(401)

    // Logs from the desktop tunnel never contain cookies, bridge tokens, or API keys.
    const logMessages: string[] = []
    const loggingClient = await fixture.connectTunnel(bob.cookieValue, {
      logger: {
        info: (message: string) => { logMessages.push(message) },
        warn: (message: string) => { logMessages.push(message) },
      },
    })
    expect(loggingClient.connected).toBe(true)
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_URL', bob.bridgeUrl)
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_TOKEN', bob.bridgeToken)
    const customFetch = createCustomProviderFetch({ allowLocalBridge: true, stripAuthHeaders: false })
    onTestFinished(() => { customFetch.close() })
    const loggedRequest = await customFetch(targetUrl, {
      method: 'POST',
      headers: { authorization: 'Bearer super-secret-api-key', 'x-api-key': 'secret-x-api-key' },
      body: '{}',
    })
    expect(loggedRequest.status).toBe(200)
    await readResponseText(loggedRequest)
    const combinedLogs = logMessages.join('\n')
    expect(combinedLogs).not.toContain(bob.cookieValue)
    expect(combinedLogs).not.toContain(bob.bridgeToken)
    expect(combinedLogs).not.toContain('super-secret-api-key')
    expect(combinedLogs).not.toContain('secret-x-api-key')
  })

  it('returns 503 without a fallback header when no tunnel exists and custom-fetch never reaches upstream directly', async () => {
    const fixture = await createTunnelFixture()
    const alice = await fixture.prepareUser('u1')
    let upstreamHits = 0
    const upstream = createHttpServer((req, res) => {
      upstreamHits += 1
      req.resume()
      const body = JSON.stringify({ source: 'direct-server-fetch' })
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) })
      res.end(body)
    })
    const upstreamPort = await listenServer(upstream)
    onTestFinished(() => closeServer(upstream))
    const targetUrl = `http://127.0.0.1:${String(upstreamPort)}/v1/chat/completions`

    const bridgeResponse = await postBridge(alice.bridgeUrl, alice.bridgeToken, bridgePayload(targetUrl))
    expect(bridgeResponse.status).toBe(503)
    expect(bridgeResponse.headers.get('x-dsh-bridge-fallback')).toBeNull()
    const bridgeBody = await bridgeResponse.json() as { error?: { code?: string; message?: string } }
    expect(bridgeBody.error?.code).toBe('local_llm_tunnel_offline')
    expect(bridgeBody.error?.message).toContain('桌面端本地模型隧道未连接')
    expect(upstreamHits).toBe(0)

    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_URL', alice.bridgeUrl)
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_TOKEN', alice.bridgeToken)
    const customFetch = createCustomProviderFetch({ allowLocalBridge: true, stripAuthHeaders: true })
    onTestFinished(() => { customFetch.close() })
    const response = await customFetch(targetUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${KEYLESS_API_KEY_PLACEHOLDER}`,
        'x-api-key': KEYLESS_API_KEY_PLACEHOLDER,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'local-model' }),
    })
    expect(response.status).toBe(503)
    expect(response.headers.get('x-dsh-bridge-fallback')).toBeNull()
    const body = await response.json() as { error?: { code?: string; message?: string } }
    expect(body.error?.code).toBe('local_llm_tunnel_offline')
    expect(body.error?.message).toContain('桌面端本地模型隧道未连接')
    expect(upstreamHits).toBe(0)
  })

  it('forwards a request body larger than 3.5 MiB through chunked tunnel frames intact', async () => {
    const fixture = await createTunnelFixture()
    const alice = await fixture.prepareUser('u1')
    await fixture.connectTunnel(alice.cookieValue)
    const body = Buffer.alloc(3_932_160, 0x61)
    const expectedHash = createHash('sha256').update(body).digest('hex')
    let receivedBytes = 0
    let receivedHash = ''
    const upstream = createHttpServer((req, res) => {
      const hash = createHash('sha256')
      let total = 0
      req.on('data', (chunk: Buffer) => {
        total += chunk.byteLength
        hash.update(chunk)
      })
      req.on('end', () => {
        receivedBytes = total
        receivedHash = hash.digest('hex')
        const reply = JSON.stringify({ receivedBytes: total, receivedHash })
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(reply)) })
        res.end(reply)
      })
    })
    const upstreamPort = await listenServer(upstream)
    onTestFinished(() => closeServer(upstream))
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_URL', alice.bridgeUrl)
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_TOKEN', alice.bridgeToken)

    const customFetch = createCustomProviderFetch({ allowLocalBridge: true, stripAuthHeaders: true })
    onTestFinished(() => { customFetch.close() })
    const response = await customFetch(`http://127.0.0.1:${String(upstreamPort)}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ receivedBytes: body.byteLength, receivedHash: expectedHash })
    expect(receivedBytes).toBe(body.byteLength)
    expect(receivedHash).toBe(expectedHash)
  })

  it('rejects a hosted session cookie and local LLM tunnel upgrade once the password reaches 90 days', async () => {
    const fixture = await createTunnelFixture()
    fixture.execSql("UPDATE users SET created_at = 1763600000000, updated_at = 1763600000000, password_changed_at = 1763600000000 WHERE username = 'u1'")
    const alice = await fixture.prepareUser('u1')
    fixture.advance(90 * 86_400_000)

    const status = await fetch(fixture.origin + '/app/session/status', { headers: { cookie: alice.cookiePair } })
    expect(status.status).toBe(401)
    expect(status.headers.get('x-dsh-hosted-auth')).toBe('required')

    const upgrade = await rawUpgrade(fixture.port, '/app/__local-llm-tunnel', { cookie: alice.cookiePair })
    upgrade.socket.destroy()
    expect(upgrade.statusLine).toContain('403')
  })

  it('forwards a request body larger than 100 KiB and larger than 4 MiB intact with drain-aware dispatch', async () => {
    const fixture = await createTunnelFixture()
    const alice = await fixture.prepareUser('u1')
    await fixture.connectTunnel(alice.cookieValue)
    for (const size of [320 * 1024, 4 * 1024 * 1024 + 4096]) {
      const body = Buffer.alloc(size, 0x62)
      const expectedHash = createHash('sha256').update(body).digest('hex')
      let seenBytes = 0
      let seenHash = ''
      const upstream = createHttpServer((req, res) => {
        const hash = createHash('sha256')
        let total = 0
        req.on('data', (chunk: Buffer) => { total += chunk.byteLength; hash.update(chunk) })
        req.on('end', () => {
          seenBytes = total
          seenHash = hash.digest('hex')
          const payload = JSON.stringify({ receivedBytes: total, receivedHash: seenHash })
          res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) })
          res.end(payload)
        })
      })
      const upstreamPort = await listenServer(upstream)
      try {
        vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_URL', alice.bridgeUrl)
        vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_TOKEN', alice.bridgeToken)
        const customFetch = createCustomProviderFetch({ allowLocalBridge: true, stripAuthHeaders: true })
        try {
          const response = await customFetch(`http://127.0.0.1:${String(upstreamPort)}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
          })
          expect(response.status).toBe(200)
          expect(await response.json()).toEqual({ receivedBytes: size, receivedHash: expectedHash })
          expect(seenBytes).toBe(size)
          expect(seenHash).toBe(expectedHash)
        } finally {
          customFetch.close()
        }
      } finally {
        await closeServer(upstream)
      }
    }
  })

  it('enforces Origin validation on /app/__local-llm-tunnel upgrades', async () => {
    const fixture = await createTunnelFixture()
    const alice = await fixture.prepareUser('u1')

    const evil = await rawUpgrade(fixture.port, '/app/__local-llm-tunnel', {
      Cookie: alice.cookiePair,
      Origin: 'https://evil.example',
    })
    evil.socket.destroy()
    expect(evil.statusLine).toContain('403')

    const sameOrigin = await rawUpgrade(fixture.port, '/app/__local-llm-tunnel', {
      Cookie: alice.cookiePair,
      Origin: fixture.origin,
    })
    sameOrigin.socket.destroy()
    expect(sameOrigin.statusLine).toContain('101')

    const publicOrigin = await rawUpgrade(fixture.port, '/app/__local-llm-tunnel', {
      Cookie: alice.cookiePair,
      Origin: 'https://harness.jz',
    })
    publicOrigin.socket.destroy()
    expect(publicOrigin.statusLine).toContain('101')
  })
})

function createHandlers(): LocalLlmResponseHandlers & {
  heads: Array<{ status: number; statusText: string; headers: Record<string, string> }>
  chunks: Buffer[]
  ends: number
  errors: Error[]
} {
  const sink = {
    heads: [] as Array<{ status: number; statusText: string; headers: Record<string, string> }>,
    chunks: [] as Buffer[],
    ends: 0,
    errors: [] as Error[],
    onHead(head: { status: number; statusText: string; headers: Record<string, string> }): void {
      sink.heads.push(head)
    },
    onChunk(chunk: Buffer): void {
      sink.chunks.push(chunk)
    },
    onEnd(): void {
      sink.ends += 1
    },
    onError(error: Error): void {
      sink.errors.push(error)
    },
  }
  return sink
}

interface FakeConnection extends LocalLlmTunnelConnection {
  readonly sent: LocalLlmTunnelMessage[]
  readonly closes: Array<{ code?: number | undefined; reason?: string | undefined }>
  open: boolean
}

function createFakeConnection(options: {
  open?: boolean
  send?: (message: LocalLlmTunnelMessage) => boolean
  waitForDrain?: () => Promise<boolean>
} = {}): FakeConnection {
  const sent: LocalLlmTunnelMessage[] = []
  const closes: Array<{ code?: number | undefined; reason?: string | undefined }> = []
  const connection: FakeConnection = {
    transport: 'fake',
    sent,
    closes,
    open: options.open ?? true,
    send(message: LocalLlmTunnelMessage): boolean {
      sent.push(message)
      if (options.send !== undefined) return options.send(message)
      return connection.open
    },
    close(code?: number, reason?: string): void {
      closes.push({ code, reason })
      connection.open = false
    },
    isOpen(): boolean {
      return connection.open
    },
    ...(options.waitForDrain === undefined ? {} : { waitForDrain: options.waitForDrain }),
  }
  return connection
}

function dispatchRequest(body?: Buffer): LocalLlmDispatchRequest {
  return {
    url: 'http://127.0.0.1:11434/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    tlsInsecureSkipVerify: false,
  }
}

describe('local model tunnel protocol unit coverage', () => {
  it('parses every valid and invalid tunnel message shape', () => {
    expect(parseLocalLlmTunnelMessage(Buffer.from('{"type":"req_end","requestId":"r1"}', 'utf8')))
      .toEqual({ type: 'req_end', requestId: 'r1' })
    expect(parseLocalLlmTunnelMessage('not-json')).toBeUndefined()
    for (const invalid of ['null', '[]', '"text"', '42']) {
      expect(parseLocalLlmTunnelMessage(invalid)).toBeUndefined()
    }
    expect(parseLocalLlmTunnelMessage(JSON.stringify({ requestId: 'r1' }))).toBeUndefined()
    expect(parseLocalLlmTunnelMessage(JSON.stringify({ type: 1, requestId: 'r1' }))).toBeUndefined()
    expect(parseLocalLlmTunnelMessage(JSON.stringify({ type: 'req_end', requestId: '' }))).toBeUndefined()
    expect(parseLocalLlmTunnelMessage(JSON.stringify({ type: 'req_end', requestId: 'x'.repeat(129) }))).toBeUndefined()

    expect(parseLocalLlmTunnelMessage(JSON.stringify({
      type: 'req_start',
      requestId: 'r1',
      url: 'http://x',
      method: 'POST',
      headers: { a: 'b' },
      tlsInsecureSkipVerify: true,
      hasBody: true,
    }))).toEqual({
      type: 'req_start',
      requestId: 'r1',
      url: 'http://x',
      method: 'POST',
      headers: { a: 'b' },
      tlsInsecureSkipVerify: true,
      hasBody: true,
    })
    expect(parseLocalLlmTunnelMessage(JSON.stringify({
      type: 'req_start', requestId: 'r2', url: 'http://x', method: 'GET', headers: {},
    }))).toMatchObject({ tlsInsecureSkipVerify: false, hasBody: false })
    expect(parseLocalLlmTunnelMessage(JSON.stringify({
      type: 'req_start', requestId: 'r3', url: 1, method: 'GET', headers: {},
    }))).toBeUndefined()
    expect(parseLocalLlmTunnelMessage(JSON.stringify({
      type: 'req_start', requestId: 'r3', url: 'http://x', method: 1, headers: {},
    }))).toBeUndefined()
    expect(parseLocalLlmTunnelMessage(JSON.stringify({
      type: 'req_start', requestId: 'r3', url: 'http://x', method: 'GET', headers: { a: 1 },
    }))).toBeUndefined()
    expect(parseLocalLlmTunnelMessage(JSON.stringify({
      type: 'req_start', requestId: 'r3', url: 'http://x', method: 'GET', headers: [],
    }))).toBeUndefined()
    expect(parseLocalLlmTunnelMessage(JSON.stringify({
      type: 'req_start', requestId: 'r3', url: 'http://x', method: 'GET', headers: null,
    }))).toBeUndefined()

    expect(parseLocalLlmTunnelMessage(JSON.stringify({ type: 'req_body', requestId: 'r1', data: '' })))
      .toEqual({ type: 'req_body', requestId: 'r1', data: '' })
    expect(parseLocalLlmTunnelMessage(JSON.stringify({ type: 'res_chunk', requestId: 'r1', data: 'AA==' })))
      .toEqual({ type: 'res_chunk', requestId: 'r1', data: 'AA==' })
    expect(parseLocalLlmTunnelMessage(JSON.stringify({ type: 'res_chunk', requestId: 'r1' }))).toBeUndefined()
    expect(parseLocalLlmTunnelMessage(JSON.stringify({ type: 'req_abort', requestId: 'r1' })))
      .toEqual({ type: 'req_abort', requestId: 'r1' })
    expect(parseLocalLlmTunnelMessage(JSON.stringify({ type: 'res_end', requestId: 'r1' })))
      .toEqual({ type: 'res_end', requestId: 'r1' })

    expect(parseLocalLlmTunnelMessage(JSON.stringify({
      type: 'res_head', requestId: 'r1', status: 200, statusText: 'OK', headers: { 'x-a': '1' },
    }))).toEqual({
      type: 'res_head', requestId: 'r1', status: 200, statusText: 'OK', headers: { 'x-a': '1' },
    })
    for (const status of ['200', 99, 600, 200.5]) {
      expect(parseLocalLlmTunnelMessage(JSON.stringify({
        type: 'res_head', requestId: 'r1', status, statusText: 'OK', headers: {},
      }))).toBeUndefined()
    }
    expect(parseLocalLlmTunnelMessage(JSON.stringify({
      type: 'res_head', requestId: 'r1', status: 200, statusText: 1, headers: {},
    }))).toBeUndefined()
    expect(parseLocalLlmTunnelMessage(JSON.stringify({
      type: 'res_head', requestId: 'r1', status: 200, statusText: 'OK', headers: { x: 1 },
    }))).toBeUndefined()

    expect(parseLocalLlmTunnelMessage(JSON.stringify({
      type: 'res_error', requestId: 'r1', message: 'boom', code: 'E1',
    }))).toEqual({ type: 'res_error', requestId: 'r1', message: 'boom', code: 'E1' })
    expect(parseLocalLlmTunnelMessage(JSON.stringify({
      type: 'res_error', requestId: 'r1', message: 'boom',
    }))).toEqual({ type: 'res_error', requestId: 'r1', message: 'boom' })
    expect(parseLocalLlmTunnelMessage(JSON.stringify({ type: 'res_error', requestId: 'r1' }))).toBeUndefined()
    expect(parseLocalLlmTunnelMessage(JSON.stringify({ type: 'unknown', requestId: 'r1' }))).toBeUndefined()
  })

  it('attaches, replaces, detaches, and reports live tunnels including pending aborts', () => {
    const logs: unknown[][] = []
    const registry = new LocalLlmTunnelRegistry({
      info: (...args: unknown[]) => { logs.push(args) },
      warn: () => {},
    })
    expect(registry.hasTunnel('u1')).toBe(false)
    const handlers = createHandlers()
    const first = createFakeConnection()
    registry.attach('u1', first)
    expect(registry.hasTunnel('u1')).toBe(true)
    expect(registry.dispatch('u1', 'req-1', dispatchRequest(), handlers)).toBe('sent')

    const second = createFakeConnection()
    registry.attach('u1', second)
    expect(logs.some(entry => entry[0] === 'Local LLM tunnel replaced')).toBe(true)
    expect(first.closes).toEqual([{ code: 4001, reason: 'replaced' }])
    expect(handlers.errors.map(error => error.message)).toContain('Local LLM tunnel replaced by a newer connection')
    expect(first.sent.some(message => message.type === 'req_abort' && message.requestId === 'req-1')).toBe(true)

    registry.attach('u1', second)
    expect(registry.hasTunnel('u1')).toBe(true)
    registry.detach('u1', first)
    expect(registry.hasTunnel('u1')).toBe(true)
    const pendingHandlers = createHandlers()
    expect(registry.dispatch('u1', 'req-2', dispatchRequest(), pendingHandlers)).toBe('sent')
    registry.detach('u1', second)
    expect(registry.hasTunnel('u1')).toBe(false)
    expect(pendingHandlers.errors.map(error => error.message)).toContain('Local LLM desktop tunnel closed')
    registry.detach('u1', second)

    const closedConn = createFakeConnection({ open: false })
    registry.attach('u2', closedConn)
    expect(registry.hasTunnel('u2')).toBe(false)
    expect(registry.dispatch('u2', 'r', dispatchRequest(), createHandlers())).toBe('offline')

    const noLoggerRegistry = new LocalLlmTunnelRegistry()
    noLoggerRegistry.attach('u3', createFakeConnection())
    noLoggerRegistry.attach('u3', createFakeConnection())
    const noInfoRegistry = new LocalLlmTunnelRegistry({ warn: () => {} })
    noInfoRegistry.attach('u4', createFakeConnection())
    noInfoRegistry.attach('u4', createFakeConnection())
  })

  it('dispatches synchronously with multi-chunk and empty bodies and reports capacity/offline', () => {
    const registry = new LocalLlmTunnelRegistry()
    expect(registry.dispatch('missing', 'r', dispatchRequest(), createHandlers())).toBe('offline')

    const connection = createFakeConnection()
    registry.attach('u1', connection)
    expect(registry.dispatch('u1', 'no-body', dispatchRequest(), createHandlers())).toBe('sent')
    const noBodyMessages = connection.sent.filter(message => message.requestId === 'no-body')
    expect(noBodyMessages.map(message => message.type)).toEqual(['req_start', 'req_end'])

    connection.sent.length = 0
    const large = Buffer.alloc(256 * 1024 + 5, 0x61)
    expect(registry.dispatch('u1', 'large', dispatchRequest(large), createHandlers())).toBe('sent')
    expect(connection.sent.filter(message => message.type === 'req_body')).toHaveLength(2)

    connection.sent.length = 0
    expect(registry.dispatch('u1', 'empty', dispatchRequest(Buffer.alloc(0)), createHandlers())).toBe('sent')
    const emptyBody = connection.sent.find(message => message.type === 'req_body')
    expect(emptyBody).toEqual({ type: 'req_body', requestId: 'empty', data: '' })

    // Failure at start, during body, at empty body, and at req_end returns offline and clears pending.
    const failStart = createFakeConnection({ send: message => message.type !== 'req_start' })
    registry.attach('u2', failStart)
    expect(registry.dispatch('u2', 'fail-start', dispatchRequest(large), createHandlers())).toBe('offline')

    let bodySends = 0
    const failBody = createFakeConnection({
      send: (message) => {
        if (message.type === 'req_body') bodySends += 1
        return message.type === 'req_body' && bodySends === 1
      },
    })
    registry.attach('u3', failBody)
    expect(registry.dispatch('u3', 'fail-body', dispatchRequest(large), createHandlers())).toBe('offline')

    const failEmptyBody = createFakeConnection({ send: message => message.type !== 'req_body' })
    registry.attach('u4', failEmptyBody)
    expect(registry.dispatch('u4', 'fail-empty', dispatchRequest(Buffer.alloc(0)), createHandlers())).toBe('offline')

    const failEnd = createFakeConnection({ send: message => message.type !== 'req_end' })
    registry.attach('u5', failEnd)
    expect(registry.dispatch('u5', 'fail-end', dispatchRequest(), createHandlers())).toBe('offline')

    const capacity = new LocalLlmTunnelRegistry()
    const capacityConn = createFakeConnection()
    capacity.attach('cap', capacityConn)
    for (let i = 0; i < 64; i += 1) {
      expect(capacity.dispatch('cap', `cap-${String(i)}`, dispatchRequest(), createHandlers())).toBe('sent')
    }
    expect(capacity.dispatch('cap', 'overflow', dispatchRequest(), createHandlers())).toBe('capacity')
    capacity.close()
  })

  it('dispatches asynchronously through drain waits, aborts, and failures', async () => {
    const registry = new LocalLlmTunnelRegistry()
    expect(await registry.dispatchAsync('missing', 'r', dispatchRequest(), createHandlers())).toBe('offline')
    const closed = createFakeConnection({ open: false })
    registry.attach('closed', closed)
    expect(await registry.dispatchAsync('closed', 'r', dispatchRequest(), createHandlers())).toBe('offline')

    const connection = createFakeConnection()
    registry.attach('u1', connection)
    expect(await registry.dispatchAsync('u1', 'no-body', dispatchRequest(), createHandlers())).toBe('sent')
    expect(await registry.dispatchAsync('u1', 'empty', dispatchRequest(Buffer.alloc(0)), createHandlers())).toBe('sent')
    const large = Buffer.alloc(256 * 1024 * 2 + 1, 0x63)
    const drains: Array<() => void> = []
    const draining = createFakeConnection({
      waitForDrain: () => new Promise<boolean>((resolve) => { drains.push(() => { resolve(true) }) }),
    })
    registry.attach('u2', draining)
    const drainingPromise = registry.dispatchAsync('u2', 'drain-ok', dispatchRequest(large), createHandlers())
    await waitFor(() => drains.length === 1, 1_000, 'first drain wait')
    drains.shift()?.()
    await waitFor(() => drains.length === 1, 1_000, 'second drain wait')
    drains.shift()?.()
    await waitFor(() => drains.length === 1, 1_000, 'third drain wait')
    drains.shift()?.()
    expect(await drainingPromise).toBe('sent')
    expect(draining.sent.some(message => message.type === 'req_end')).toBe(true)

    const withoutDrain = createFakeConnection()
    registry.attach('u3', withoutDrain)
    expect(await registry.dispatchAsync('u3', 'multi', dispatchRequest(large), createHandlers())).toBe('sent')

    const drainFalse = createFakeConnection({ waitForDrain: async () => false })
    registry.attach('u4', drainFalse)
    expect(await registry.dispatchAsync('u4', 'drain-false', dispatchRequest(Buffer.alloc(256 * 1024 + 1)), createHandlers())).toBe('offline')
    expect(drainFalse.sent.some(message => message.type === 'req_abort' && message.requestId === 'drain-false')).toBe(true)

    const drainAborted = createFakeConnection({ waitForDrain: async () => true })
    registry.attach('u5', drainAborted)
    const controller = new AbortController()
    const abortedPromise = registry.dispatchAsync('u5', 'drain-abort', dispatchRequest(Buffer.alloc(256 * 1024 + 1)), createHandlers(), controller.signal)
    controller.abort()
    expect(await abortedPromise).toBe('offline')
    expect(drainAborted.sent.some(message => message.type === 'req_abort' && message.requestId === 'drain-abort')).toBe(true)

    const preAborted = createFakeConnection()
    registry.attach('u6', preAborted)
    const preController = new AbortController()
    preController.abort()
    expect(await registry.dispatchAsync('u6', 'pre-abort', dispatchRequest(Buffer.alloc(1)), createHandlers(), preController.signal)).toBe('offline')
    expect(preAborted.sent.some(message => message.type === 'req_abort')).toBe(true)

    const postAborted = createFakeConnection()
    registry.attach('u7', postAborted)
    const postController = new AbortController()
    const postPromise = registry.dispatchAsync('u7', 'post-abort', dispatchRequest(), createHandlers(), postController.signal)
    const resolved = await postPromise
    expect(resolved).toBe('sent')
    const abortNoBody = createFakeConnection()
    registry.attach('u8', abortNoBody)
    const postController2 = new AbortController()
    const originalSend = abortNoBody.send.bind(abortNoBody)
    abortNoBody.send = (message) => {
      if (message.type === 'req_start') postController2.abort()
      return originalSend(message)
    }
    expect(await registry.dispatchAsync('u8', 'post-abort-2', dispatchRequest(), createHandlers(), postController2.signal)).toBe('offline')

    const startFail = createFakeConnection({ send: message => message.type !== 'req_start' })
    registry.attach('u9', startFail)
    expect(await registry.dispatchAsync('u9', 'start-fail', dispatchRequest(), createHandlers())).toBe('offline')
    expect(startFail.sent.some(message => message.type === 'req_abort' && message.requestId === 'start-fail')).toBe(true)

    const startFailClosed = createFakeConnection({
      send: () => {
        startFailClosed.open = false
        return false
      },
    })
    registry.attach('u9b', startFailClosed)
    expect(await registry.dispatchAsync('u9b', 'start-fail-closed', dispatchRequest(), createHandlers())).toBe('offline')
    expect(startFailClosed.sent).toEqual([expect.objectContaining({ type: 'req_start', requestId: 'start-fail-closed' })])

    const failEmptyBody = createFakeConnection({ send: message => message.type !== 'req_body' })
    registry.attach('u10', failEmptyBody)
    expect(await registry.dispatchAsync('u10', 'fail-empty', dispatchRequest(Buffer.alloc(0)), createHandlers())).toBe('offline')

    let chunkSendCount = 0
    const failChunk = createFakeConnection({
      send: (message) => {
        if (message.type === 'req_body') chunkSendCount += 1
        return message.type !== 'req_body' || chunkSendCount === 1
      },
    })
    registry.attach('u11', failChunk)
    expect(await registry.dispatchAsync('u11', 'fail-chunk', dispatchRequest(Buffer.alloc(256 * 1024 * 2)), createHandlers())).toBe('offline')

    const failEnd = createFakeConnection({ send: message => message.type !== 'req_end' })
    registry.attach('u12', failEnd)
    expect(await registry.dispatchAsync('u12', 'fail-end', dispatchRequest(), createHandlers())).toBe('offline')

    const replaced = createFakeConnection({
      waitForDrain: () => new Promise<boolean>((resolve) => {
        setTimeout(() => {
          registry.detach('u13', replaced)
          resolve(true)
        }, 5)
      }),
    })
    registry.attach('u13', replaced)
    expect(await registry.dispatchAsync('u13', 'replaced', dispatchRequest(Buffer.alloc(256 * 1024 + 1)), createHandlers())).toBe('offline')

    const capacity = new LocalLlmTunnelRegistry()
    capacity.attach('cap', createFakeConnection())
    for (let i = 0; i < 64; i += 1) {
      expect(await capacity.dispatchAsync('cap', `cap-${String(i)}`, dispatchRequest(), createHandlers())).toBe('sent')
    }
    expect(await capacity.dispatchAsync('cap', 'overflow', dispatchRequest(), createHandlers())).toBe('capacity')
    capacity.close()
  })

  it('enforces per-request timeouts, re-arms on stream activity, and clears timers on cleanup', () => {
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })
    const registry = new LocalLlmTunnelRegistry(undefined, 100)
    const connection = createFakeConnection()
    registry.attach('u1', connection)

    const expired = createHandlers()
    expect(registry.dispatch('u1', 'expired', dispatchRequest(), expired)).toBe('sent')
    vi.advanceTimersByTime(100)
    expect(expired.errors.map(error => error.message)).toEqual(['Local LLM tunnel request timed out'])
    expect(connection.sent).toContainEqual({ type: 'req_abort', requestId: 'expired' })

    connection.sent.length = 0
    const expiredClosed = createHandlers()
    expect(registry.dispatch('u1', 'expired-closed', dispatchRequest(), expiredClosed)).toBe('sent')
    connection.open = false
    vi.advanceTimersByTime(100)
    expect(expiredClosed.errors.map(error => error.message)).toEqual(['Local LLM tunnel request timed out'])
    expect(connection.sent.some(message => message.type === 'req_abort' && message.requestId === 'expired-closed')).toBe(false)
    connection.open = true

    const streamed = createHandlers()
    expect(registry.dispatch('u1', 'streamed', dispatchRequest(), streamed)).toBe('sent')
    vi.advanceTimersByTime(60)
    registry.handleMessage('u1', connection, { type: 'res_head', requestId: 'streamed', status: 200, statusText: 'OK', headers: {} })
    vi.advanceTimersByTime(60)
    registry.handleMessage('u1', connection, { type: 'res_chunk', requestId: 'streamed', data: 'YQ==' })
    vi.advanceTimersByTime(60)
    expect(streamed.errors).toEqual([])
    registry.handleMessage('u1', connection, { type: 'res_end', requestId: 'streamed' })
    vi.advanceTimersByTime(200)
    expect(streamed.errors).toEqual([])
    expect(streamed.ends).toBe(1)

    const rearmedTimeout = createHandlers()
    expect(registry.dispatch('u1', 'rearmed-timeout', dispatchRequest(), rearmedTimeout)).toBe('sent')
    vi.advanceTimersByTime(50)
    registry.handleMessage('u1', connection, { type: 'res_head', requestId: 'rearmed-timeout', status: 200, statusText: 'OK', headers: {} })
    vi.advanceTimersByTime(100)
    expect(rearmedTimeout.errors.map(error => error.message)).toEqual(['Local LLM tunnel request timed out'])

    const cancelled = createHandlers()
    expect(registry.dispatch('u1', 'cancelled', dispatchRequest(), cancelled)).toBe('sent')
    registry.cancelRequest('u1', 'cancelled')
    const errored = createHandlers()
    expect(registry.dispatch('u1', 'errored', dispatchRequest(), errored)).toBe('sent')
    registry.handleMessage('u1', connection, { type: 'res_error', requestId: 'errored', message: 'boom' })
    const replacedHandlers = createHandlers()
    const oldConnection = createFakeConnection()
    registry.attach('u2', oldConnection)
    expect(registry.dispatch('u2', 'replaced', dispatchRequest(), replacedHandlers)).toBe('sent')
    registry.attach('u2', createFakeConnection())
    const detachedHandlers = createHandlers()
    const detachConnection = createFakeConnection()
    registry.attach('u3', detachConnection)
    expect(registry.dispatch('u3', 'detached', dispatchRequest(), detachedHandlers)).toBe('sent')
    registry.detach('u3', detachConnection)
    const closedHandlers = createHandlers()
    const closeConnection = createFakeConnection()
    registry.attach('u4', closeConnection)
    expect(registry.dispatch('u4', 'closed', dispatchRequest(), closedHandlers)).toBe('sent')
    registry.close()
    vi.advanceTimersByTime(200)
    expect(cancelled.errors).toEqual([])
    expect(errored.errors.map(error => error.message)).toEqual(['boom'])
    expect(replacedHandlers.errors.map(error => error.message)).toEqual(['Local LLM tunnel replaced by a newer connection'])
    expect(detachedHandlers.errors.map(error => error.message)).toEqual(['Local LLM desktop tunnel closed'])
    expect(closedHandlers.errors.map(error => error.message)).toEqual(['Local LLM tunnel registry closed'])
  })

  it('does not re-arm pending timers after onHead or onChunk handlers cancel the request', () => {
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })
    const registry = new LocalLlmTunnelRegistry(undefined, 100)
    const connection = createFakeConnection()
    registry.attach('u1', connection)

    for (const trigger of ['head', 'chunk'] as const) {
      const requestId = `cancel-on-${trigger}`
      const handlers = createHandlers()
      if (trigger === 'head') {
        handlers.onHead = () => { registry.cancelRequest('u1', requestId) }
      } else {
        handlers.onChunk = () => { registry.cancelRequest('u1', requestId) }
      }
      expect(registry.dispatch('u1', requestId, dispatchRequest(), handlers)).toBe('sent')
      connection.sent.length = 0
      if (trigger === 'head') {
        registry.handleMessage('u1', connection, {
          type: 'res_head', requestId, status: 200, statusText: 'OK', headers: {},
        })
      } else {
        registry.handleMessage('u1', connection, {
          type: 'res_chunk', requestId, data: Buffer.from('a').toString('base64'),
        })
      }
      expect(
        connection.sent.filter(message => message.type === 'req_abort' && message.requestId === requestId),
      ).toHaveLength(1)
      vi.advanceTimersByTime(500)
      expect(
        connection.sent.filter(message => message.type === 'req_abort' && message.requestId === requestId),
      ).toHaveLength(1)
      expect(handlers.errors).toEqual([])
    }
  })

  it('interrupts dispatchAsync drain waits immediately when the AbortSignal fires', async () => {
    const registry = new LocalLlmTunnelRegistry()
    const resolves = createFakeConnection({ waitForDrain: async () => true })
    registry.attach('u1', resolves)
    const ctrl1 = new AbortController()
    expect(await registry.dispatchAsync('u1', 'wait-true', dispatchRequest(Buffer.alloc(256 * 1024)), createHandlers(), ctrl1.signal)).toBe('sent')

    const ctrl2 = new AbortController()
    const duringSend = createFakeConnection({
      send: (message) => {
        if (message.type === 'req_body') ctrl2.abort()
        return true
      },
      waitForDrain: async () => true,
    })
    registry.attach('u2', duringSend)
    expect(await registry.dispatchAsync('u2', 'abort-during-send', dispatchRequest(Buffer.alloc(256 * 1024)), createHandlers(), ctrl2.signal)).toBe('offline')
    expect(duringSend.sent.some(message => message.type === 'req_abort' && message.requestId === 'abort-during-send')).toBe(true)

    let releaseDrain: ((ok: boolean) => void) | undefined
    const blocking = createFakeConnection({
      waitForDrain: () => new Promise<boolean>((resolve) => { releaseDrain = resolve }),
    })
    registry.attach('u3', blocking)
    const ctrl3 = new AbortController()
    const pending = registry.dispatchAsync('u3', 'abort-drain', dispatchRequest(Buffer.alloc(256 * 1024)), createHandlers(), ctrl3.signal)
    await waitFor(() => releaseDrain !== undefined, 1_000, 'drain wait entered')
    ctrl3.abort()
    expect(await pending).toBe('offline')
    expect(blocking.sent.some(message => message.type === 'req_abort' && message.requestId === 'abort-drain')).toBe(true)
    releaseDrain?.(true)
  })

  it('handles response heads, chunks, errors, oversize chunks, cancel, close, and throwing handlers', () => {
    const registry = new LocalLlmTunnelRegistry()
    const connection = createFakeConnection()
    registry.attach('u1', connection)

    registry.handleMessage('missing', connection, { type: 'res_end', requestId: 'x' })
    registry.handleMessage('u1', createFakeConnection(), { type: 'res_end', requestId: 'x' })
    registry.handleMessage('u1', connection, { type: 'res_end', requestId: 'missing' })

    const handlers = createHandlers()
    expect(registry.dispatch('u1', 'ok', dispatchRequest(), handlers)).toBe('sent')
    registry.handleMessage('u1', connection, { type: 'req_start', requestId: 'ok', url: 'x', method: 'GET', headers: {}, tlsInsecureSkipVerify: false, hasBody: false })
    registry.handleMessage('u1', connection, { type: 'res_head', requestId: 'ok', status: 201, statusText: 'Created', headers: { 'x-a': '1' } })
    registry.handleMessage('u1', connection, { type: 'res_chunk', requestId: 'ok', data: Buffer.from('abc').toString('base64') })
    registry.handleMessage('u1', connection, { type: 'res_end', requestId: 'ok' })
    expect(handlers.heads).toEqual([{ status: 201, statusText: 'Created', headers: { 'x-a': '1' } }])
    expect(handlers.chunks.map(chunk => chunk.toString())).toEqual(['abc'])
    expect(handlers.ends).toBe(1)

    const errorHandlers = createHandlers()
    expect(registry.dispatch('u1', 'err', dispatchRequest(), errorHandlers)).toBe('sent')
    registry.handleMessage('u1', connection, { type: 'res_error', requestId: 'err', message: 'upstream down' })
    expect(errorHandlers.errors.map(error => error.message)).toEqual(['upstream down'])

    const headThrowHandlers = createHandlers()
    headThrowHandlers.onHead = () => { throw new Error('head boom') }
    expect(registry.dispatch('u1', 'head-throw', dispatchRequest(), headThrowHandlers)).toBe('sent')
    registry.handleMessage('u1', connection, { type: 'res_head', requestId: 'head-throw', status: 200, statusText: 'OK', headers: {} })
    expect(headThrowHandlers.errors.map(error => error.message)).toEqual(['head boom'])

    const headThrowString = createHandlers()
    headThrowString.onHead = () => { throw 'head string' }
    expect(registry.dispatch('u1', 'head-string', dispatchRequest(), headThrowString)).toBe('sent')
    registry.handleMessage('u1', connection, { type: 'res_head', requestId: 'head-string', status: 200, statusText: 'OK', headers: {} })
    expect(headThrowString.errors.map(error => error.message)).toEqual(['head string'])

    const chunkThrowHandlers = createHandlers()
    chunkThrowHandlers.onChunk = () => { throw new Error('chunk boom') }
    expect(registry.dispatch('u1', 'chunk-throw', dispatchRequest(), chunkThrowHandlers)).toBe('sent')
    registry.handleMessage('u1', connection, { type: 'res_chunk', requestId: 'chunk-throw', data: 'YQ==' })
    expect(chunkThrowHandlers.errors.map(error => error.message)).toEqual(['chunk boom'])
    expect(connection.sent.some(message => message.type === 'req_abort' && message.requestId === 'chunk-throw')).toBe(true)

    const chunkThrowString = createHandlers()
    chunkThrowString.onChunk = () => { throw 'chunk string' }
    expect(registry.dispatch('u1', 'chunk-string', dispatchRequest(), chunkThrowString)).toBe('sent')
    registry.handleMessage('u1', connection, { type: 'res_chunk', requestId: 'chunk-string', data: 'YQ==' })
    expect(chunkThrowString.errors.map(error => error.message)).toEqual(['chunk string'])

    const exactLimit = Buffer.alloc(2 * 1024 * 1024, 0x64)
    const exactHandlers = createHandlers()
    expect(registry.dispatch('u1', 'exact', dispatchRequest(), exactHandlers)).toBe('sent')
    registry.handleMessage('u1', connection, { type: 'res_chunk', requestId: 'exact', data: exactLimit.toString('base64') })
    expect(exactHandlers.chunks[0]?.byteLength).toBe(2 * 1024 * 1024)

    const oversizeHandlers = createHandlers()
    expect(registry.dispatch('u1', 'oversize', dispatchRequest(), oversizeHandlers)).toBe('sent')
    const oversize = Buffer.alloc(2 * 1024 * 1024 + 1, 0x65)
    connection.sent.length = 0
    registry.handleMessage('u1', connection, { type: 'res_chunk', requestId: 'oversize', data: oversize.toString('base64') })
    expect(oversizeHandlers.errors.map(error => error.message)).toEqual(['Tunnel response chunk exceeded size limit'])
    expect(connection.sent).toContainEqual({ type: 'req_abort', requestId: 'oversize' })

    registry.cancelRequest('missing', 'x')
    registry.cancelRequest('u1', 'missing')
    const cancelHandlers = createHandlers()
    expect(registry.dispatch('u1', 'cancel-me', dispatchRequest(), cancelHandlers)).toBe('sent')
    connection.sent.length = 0
    registry.cancelRequest('u1', 'cancel-me')
    expect(connection.sent).toContainEqual({ type: 'req_abort', requestId: 'cancel-me' })

    const emptyClose = createFakeConnection()
    registry.attach('empty', emptyClose)
    const pendingClose = createHandlers()
    expect(registry.dispatch('empty', 'pending', dispatchRequest(), pendingClose)).toBe('sent')
    registry.close()
    expect(emptyClose.closes).toEqual([{ code: 1001, reason: 'server shutting down' }])
    expect(pendingClose.errors.map(error => error.message)).toEqual(['Local LLM tunnel registry closed'])
    registry.close()
  })

  it('simulates write() === false backpressure without returning 503 when drain eventually succeeds', async () => {
    const registry = new LocalLlmTunnelRegistry()
    const bridge = new LocalLlmBridge(registry)
    await bridge.ensureStarted()
    const secondStart = await bridge.ensureStarted()
    expect(secondStart).toContain('/local-llm-forward')
    const token = bridge.registerToken('usr_backpressure')
    let firstDrainResolve: (() => void) | undefined
    let drainCalls = 0
    const connection = createFakeConnection({
      send: (message) => {
        if (message.type === 'req_end') {
          queueMicrotask(() => {
            registry.handleMessage('usr_backpressure', connection, {
              type: 'res_head', requestId: message.requestId, status: 200, statusText: 'OK', headers: { 'content-type': 'text/plain' },
            })
            registry.handleMessage('usr_backpressure', connection, {
              type: 'res_chunk', requestId: message.requestId, data: Buffer.from('ok').toString('base64'),
            })
            registry.handleMessage('usr_backpressure', connection, { type: 'res_end', requestId: message.requestId })
          })
        }
        return true
      },
      waitForDrain: () => {
        drainCalls += 1
        if (drainCalls === 1) {
          return new Promise<boolean>((resolve) => { firstDrainResolve = () => { resolve(true) } })
        }
        return Promise.resolve(true)
      },
    })
    registry.attach('usr_backpressure', connection)
    const body = Buffer.alloc(256 * 1024 + 10, 0x66)
    const requestPromise = fetch(await bridge.ensureStarted(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({
        url: 'http://127.0.0.1:11434/v1/chat/completions',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: body.toString('base64'),
      }),
    })
    await waitFor(() => firstDrainResolve !== undefined, 2_000, 'backpressure drain wait')
    const settledEarly = await Promise.race([
      requestPromise.then(() => true),
      delay(50).then(() => false),
    ])
    expect(settledEarly).toBe(false)
    firstDrainResolve?.()
    const response = await requestPromise
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('ok')
    bridge.revokeToken(token)
    await bridge.close()
  })
})

class RouteSocket extends Duplex {
  readonly writes: Buffer[] = []
  noDelay: boolean | undefined
  override _read(): void {}
  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.writes.push(Buffer.from(chunk))
    callback()
  }
  setNoDelay(value: boolean): this {
    this.noDelay = value
    return this
  }
  feed(chunk: Buffer | string): void {
    this.emit('data', chunk)
  }
}

function maskedTestFrame(firstByte: number, payload: Buffer): Buffer {
  const mask = Buffer.from([0x21, 0x43, 0x65, 0x87])
  let header: Buffer
  if (payload.length < 126) header = Buffer.from([firstByte, 0x80 | payload.length])
  else if (payload.length <= 0xffff) {
    header = Buffer.alloc(4)
    header[0] = firstByte
    header[1] = 0x80 | 126
    header.writeUInt16BE(payload.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = firstByte
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(payload.length), 2)
  }
  const masked = Buffer.allocUnsafe(payload.length)
  for (let i = 0; i < payload.length; i += 1) masked[i] = (payload[i] as number) ^ (mask[i & 3] as number)
  return Buffer.concat([header, mask, masked])
}


describe('local model tunnel route branches', () => {
  it('rejects non-GET and missing-key tunnel upgrade requests with 400', async () => {
    const fixture = await createTunnelFixture()
    const alice = await fixture.prepareUser('u1')
    const db = new DatabaseSync(fixture.dbPath)
    const manager = new HostedWebManager(db, {
      dataDir: fixture.root,
      gatewayBaseUrl: 'https://harness.jz',
    }, fixture.root, () => START)
    onTestFinished(async () => {
      await manager.close()
      db.close()
    })
    const route = localLlmTunnelUpgradeRoute(db, manager, new LocalLlmTunnelRegistry(), undefined, { clock: () => START })
    const goodHeaders = {
      cookie: alice.cookiePair,
      host: '127.0.0.1',
      'sec-websocket-key': randomBytes(16).toString('base64'),
    }
    const postSocket = new RouteSocket()
    void route.handler({ method: 'POST', headers: goodHeaders, socket: postSocket } as never, postSocket, Buffer.alloc(0))
    expect(Buffer.concat(postSocket.writes).toString('utf8')).toContain('400 Bad Request')

    const noKeyHeaders = { cookie: alice.cookiePair, host: '127.0.0.1' }
    const noKeySocket = new RouteSocket()
    void route.handler({ method: 'GET', headers: noKeyHeaders, socket: noKeySocket } as never, noKeySocket, Buffer.alloc(0))
    expect(Buffer.concat(noKeySocket.writes).toString('utf8')).toContain('400 Bad Request')
  })

  it('logs protocol diagnostics, ignores binary/malformed frames, and runs heartbeat timers', async () => {
    const fixture = await createTunnelFixture()
    const alice = await fixture.prepareUser('u1')
    const db = new DatabaseSync(fixture.dbPath)
    const manager = new HostedWebManager(db, {
      dataDir: fixture.root,
      gatewayBaseUrl: 'https://harness.jz',
    }, fixture.root, () => START)
    onTestFinished(async () => {
      await manager.close()
      db.close()
    })
    const logs: string[] = []
    const registry = new LocalLlmTunnelRegistry()
    const route = localLlmTunnelUpgradeRoute(db, manager, registry, {
      info: (...args: unknown[]) => { logs.push(String(args[0])) },
      warn: (...args: unknown[]) => { logs.push(String(args[0])) },
    }, { pingIntervalMs: 10, maxSilenceMs: 15, clock: () => START })

    const socket = new RouteSocket()
    const req = {
      method: 'GET',
      headers: {
        cookie: alice.cookiePair,
        host: '127.0.0.1',
        'sec-websocket-key': randomBytes(16).toString('base64'),
      },
      socket,
    }
    void route.handler(req as never, socket, Buffer.alloc(0))
    expect(socket.noDelay).toBe(true)
    expect(Buffer.concat(socket.writes).toString('utf8')).toContain('101 Switching Protocols')

    socket.feed(maskedTestFrame(0x82, Buffer.from('binary')))
    socket.feed(maskedTestFrame(0x81, Buffer.from('not-json')))
    socket.feed(maskedTestFrame(0x81, Buffer.from('{"type":"res_end","requestId":"unknown"}')))
    socket.feed(maskedTestFrame(0x71, Buffer.alloc(0)))
    expect(logs).toContain('Local LLM tunnel connected')
    expect(logs).toContain('Local LLM tunnel protocol error')

    const heartbeatSocket = new RouteSocket()
    const heartbeatReq = {
      method: 'GET',
      headers: {
        cookie: alice.cookiePair,
        host: '127.0.0.1',
        'sec-websocket-key': randomBytes(16).toString('base64'),
      },
      socket: heartbeatSocket,
    }
    const quietLogger = new LocalLlmTunnelRegistry()
    const heartbeatRoute = localLlmTunnelUpgradeRoute(db, manager, quietLogger, undefined, {
      pingIntervalMs: 10,
      maxSilenceMs: 25,
    })
    void heartbeatRoute.handler(heartbeatReq as never, heartbeatSocket, Buffer.alloc(0))
    await delay(100)
    expect(heartbeatSocket.destroyed).toBe(true)
  })
})


interface FakeDispatchCall {
  readonly userId: string
  readonly requestId: string
  readonly request: LocalLlmDispatchRequest
  readonly handlers: LocalLlmResponseHandlers
  readonly signal: AbortSignal | undefined
  resolve(result: LocalLlmDispatchResult): void
  reject(error: unknown): void
}

function createBridgeHarness(options: {
  hasTunnel?: boolean
  bridge?: LocalLlmBridgeOptions
} = {}): {
  bridge: LocalLlmBridge
  logs: unknown[][]
  dispatches: FakeDispatchCall[]
  canceled: Array<{ userId: string; requestId: string }>
} {
  const logs: unknown[][] = []
  const dispatches: FakeDispatchCall[] = []
  const canceled: Array<{ userId: string; requestId: string }> = []
  const hasTunnel = options.hasTunnel ?? true
  const registry = {
    hasTunnel: () => hasTunnel,
    dispatchAsync: (
      userId: string,
      requestId: string,
      request: LocalLlmDispatchRequest,
      handlers: LocalLlmResponseHandlers,
      signal?: AbortSignal,
    ) => new Promise<LocalLlmDispatchResult>((resolve, reject) => {
      dispatches.push({ userId, requestId, request, handlers, signal, resolve, reject })
    }),
    cancelRequest: (userId: string, requestId: string) => { canceled.push({ userId, requestId }) },
  }
  const bridge = new LocalLlmBridge(registry as never, {
    warn: (...args: unknown[]) => { logs.push(args) },
  }, options.bridge)
  return { bridge, logs, dispatches, canceled }
}

async function bridgeFetch(
  url: string,
  token: string | undefined,
  body: string,
  extraHeaders: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<Response> {
  const headers: Record<string, string> = { ...extraHeaders }
  if (token !== undefined) headers.authorization = `Bearer ${token}`
  return fetch(url, {
    method: 'POST',
    headers,
    body,
    ...(signal === undefined ? {} : { signal }),
  })
}

describe('local model tunnel bridge coverage', () => {
  it('validates bridge path, method, tokens, revocation, and lifecycle', async () => {
    const h = createBridgeHarness({ hasTunnel: false })
    const url = await h.bridge.ensureStarted()
    const token = h.bridge.registerToken('usr_a')
    const otherToken = h.bridge.registerToken('usr_b')

    const wrongPath = await fetch(url.replace('/local-llm-forward', '/other'), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: '{}',
    })
    expect(wrongPath.status).toBe(404)
    expect(((await wrongPath.json()) as { error: { code: string } }).error.code).toBe('not_found')

    const wrongMethod = await fetch(url, { method: 'GET' })
    expect(wrongMethod.status).toBe(405)
    expect(wrongMethod.headers.get('allow')).toBe('POST')

    const noAuth = await fetch(url, { method: 'POST', body: '{}' })
    expect(noAuth.status).toBe(401)
    const basicAuth = await fetch(url, {
      method: 'POST',
      headers: { authorization: 'Basic abc' },
      body: '{}',
    })
    expect(basicAuth.status).toBe(401)
    const shortToken = await fetch(url, {
      method: 'POST',
      headers: { authorization: 'Bearer short' },
      body: '{}',
    })
    expect(shortToken.status).toBe(401)
    const unknownToken = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${'0'.repeat(64)}` },
      body: '{}',
    })
    expect(unknownToken.status).toBe(401)

    h.bridge.revokeTokensForUser('usr_a')
    h.bridge.revokeTokensForUser('usr_a')
    const revoked = await bridgeFetch(url, token, '{}')
    expect(revoked.status).toBe(401)
    const stillValid = await bridgeFetch(url, otherToken, '{}')
    expect(stillValid.status).toBe(503)
    expect(stillValid.headers.get('x-dsh-bridge-fallback')).toBeNull()

    await h.bridge.close()
    await expect(h.bridge.ensureStarted()).rejects.toThrow('Local LLM bridge is closed')
    await h.bridge.close()

    const startHarness = createBridgeHarness()
    const [first, second] = await Promise.all([
      startHarness.bridge.ensureStarted(),
      startHarness.bridge.ensureStarted(),
    ])
    expect(first).toBe(second)
    expect(await startHarness.bridge.ensureStarted()).toBe(first)
    await startHarness.bridge.close()
  })

  it('rejects malformed payloads, oversized headers/bodies, and mid-body aborts', async () => {
    const h = createBridgeHarness()
    const url = await h.bridge.ensureStarted()
    const token = h.bridge.registerToken('usr_payload')
    const expectCode = async (body: string, status: number, code: string): Promise<void> => {
      const response = await bridgeFetch(url, token, body)
      expect(response.status).toBe(status)
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe(code)
    }

    await expectCode('not-json', 400, 'invalid_json')
    await expectCode('null', 400, 'invalid_request')
    await expectCode('[]', 400, 'invalid_request')
    await expectCode(JSON.stringify({ url: '' }), 400, 'invalid_url')
    await expectCode(JSON.stringify({ url: 'x'.repeat(8193) }), 400, 'invalid_url')
    await expectCode(JSON.stringify({ url: 'http://x', headers: null }), 400, 'invalid_headers')
    await expectCode(JSON.stringify({ url: 'http://x', headers: [] }), 400, 'invalid_headers')
    await expectCode(JSON.stringify({ url: 'http://x', headers: { a: 1 } }), 400, 'invalid_headers')
    const manyHeaders: Record<string, string> = {}
    for (let i = 0; i < 201; i += 1) manyHeaders[`h${String(i)}`] = 'v'
    await expectCode(JSON.stringify({ url: 'http://x', headers: manyHeaders }), 413, 'headers_too_large')
    await expectCode(JSON.stringify({ url: 'http://x', headers: { big: 'x'.repeat(70_000) } }), 413, 'headers_too_large')
    await expectCode(JSON.stringify({ url: 'http://x', body: 123 }), 400, 'invalid_body')
    await expectCode(JSON.stringify({ url: 'http://x', tlsInsecureSkipVerify: 'yes' }), 400, 'invalid_request')

    const small = createBridgeHarness({ bridge: { maxRequestBytes: 20 } })
    const smallUrl = await small.bridge.ensureStarted()
    const smallToken = small.bridge.registerToken('usr_small')
    const tooLarge = await bridgeFetch(smallUrl, smallToken, 'x'.repeat(30))
    expect(tooLarge.status).toBe(413)
    expect(((await tooLarge.json()) as { error: { code: string } }).error.code).toBe('body_too_large')
    await small.bridge.close()

    const port = Number(new URL(url).port)
    const raw = netConnect({ host: '127.0.0.1', port })
    raw.on('error', () => {})
    await new Promise<void>((resolve) => { raw.once('connect', resolve) })
    raw.write([
      'POST /local-llm-forward HTTP/1.1',
      `Host: 127.0.0.1:${String(port)}`,
      `Authorization: Bearer ${token}`,
      'Content-Type: application/json',
      'Content-Length: 100',
      '',
      '{"url":',
    ].join('\r\n'))
    raw.destroy()
    await delay(20)
    await h.bridge.close()
  })

  it('dispatches sanitized requests and streams response chunks with both status text forms', async () => {
    const h = createBridgeHarness()
    const url = await h.bridge.ensureStarted()
    const token = h.bridge.registerToken('usr_dispatch')

    const requestPromise = bridgeFetch(url, token, JSON.stringify({
      url: 'http://upstream.internal/v1',
      method: 'post',
      headers: {
        Connection: 'keep-alive, X-Drop, ',
        Host: 'evil.example',
        'Keep-Alive': '1',
        'X-Drop': 'drop-me',
        'X-Keep': 'keep-me',
      },
      body: Buffer.from('hello').toString('base64'),
      tlsInsecureSkipVerify: true,
    }))
    await waitFor(() => h.dispatches.length === 1, 1_000, 'bridge dispatch')
    const call = h.dispatches[0] as FakeDispatchCall
    expect(call.userId).toBe('usr_dispatch')
    expect(call.request).toMatchObject({
      url: 'http://upstream.internal/v1',
      method: 'POST',
      headers: { 'x-keep': 'keep-me' },
      tlsInsecureSkipVerify: true,
    })
    expect(call.request.body?.toString('utf8')).toBe('hello')
    expect(call.signal).toBeInstanceOf(AbortSignal)

    call.handlers.onHead({
      status: 201,
      statusText: 'Created',
      headers: {
        Connection: 'X-Resp-Drop, , keep-alive',
        'X-Resp-Drop': 'gone',
        'Keep-Alive': '1',
        'X-Resp-Keep': 'yes',
      },
    })
    call.handlers.onChunk(Buffer.from('abc'))
    call.handlers.onEnd()
    call.resolve('sent')
    const response = await requestPromise
    expect(response.status).toBe(201)
    expect(response.headers.get('x-resp-keep')).toBe('yes')
    expect(response.headers.get('x-resp-drop')).toBeNull()
    expect(await response.text()).toBe('abc')

    call.handlers.onHead({ status: 200, statusText: 'OK', headers: {} })
    call.handlers.onChunk(Buffer.from('late'))
    call.handlers.onEnd()
    call.handlers.onError(new Error('late error'))

    const emptyStatusPromise = bridgeFetch(url, token, JSON.stringify({ url: 'http://upstream.internal/v1' }))
    await waitFor(() => h.dispatches.length === 2, 1_000, 'second bridge dispatch')
    const second = h.dispatches[1] as FakeDispatchCall
    expect(second.request.method).toBe('GET')
    second.handlers.onHead({ status: 204, statusText: '', headers: {} })
    second.handlers.onEnd()
    second.resolve('sent')
    const emptyStatusResponse = await emptyStatusPromise
    expect(emptyStatusResponse.status).toBe(204)
    await h.bridge.close()
  })

  it('handles offline/capacity results, dispatch rejections, pre/post-header errors, and client aborts', async () => {
    const h = createBridgeHarness()
    const url = await h.bridge.ensureStarted()
    const token = h.bridge.registerToken('usr_results')

    const offlinePromise = bridgeFetch(url, token, JSON.stringify({ url: 'http://x' }))
    await waitFor(() => h.dispatches.length === 1, 1_000, 'offline dispatch')
    h.dispatches[0]?.resolve('offline')
    const offlineResponse = await offlinePromise
    expect(offlineResponse.status).toBe(503)
    expect(offlineResponse.headers.get('x-dsh-bridge-fallback')).toBeNull()
    const offlineBody = await offlineResponse.json() as { error?: { code?: string; message?: string } }
    expect(offlineBody.error?.code).toBe('local_llm_tunnel_offline')
    expect(offlineBody.error?.message).toContain('桌面端本地模型隧道未连接')

    const capacityPromise = bridgeFetch(url, token, JSON.stringify({ url: 'http://x' }))
    await waitFor(() => h.dispatches.length === 2, 1_000, 'capacity dispatch')
    h.dispatches[1]?.resolve('capacity')
    const capacityResponse = await capacityPromise
    expect(capacityResponse.status).toBe(429)

    const rejectPromise = bridgeFetch(url, token, JSON.stringify({ url: 'http://x' }))
    await waitFor(() => h.dispatches.length === 3, 1_000, 'reject dispatch')
    h.dispatches[2]?.reject(new Error('sync boom'))
    const rejectResponse = await rejectPromise
    expect(rejectResponse.status).toBe(500)
    expect(h.logs.some(args => args[0] === 'Local LLM bridge request failed')).toBe(true)

    const rejectStringPromise = bridgeFetch(url, token, JSON.stringify({ url: 'http://x' }))
    await waitFor(() => h.dispatches.length === 4, 1_000, 'string reject dispatch')
    h.dispatches[3]?.reject('string boom')
    const rejectStringResponse = await rejectStringPromise
    expect(rejectStringResponse.status).toBe(500)

    const postHeaderRejectPromise = bridgeFetch(url, token, JSON.stringify({ url: 'http://x' }))
    await waitFor(() => h.dispatches.length === 5, 1_000, 'post-header reject dispatch')
    h.dispatches[4]?.handlers.onHead({ status: 200, statusText: 'OK', headers: {} })
    h.dispatches[4]?.reject(new Error('after headers'))
    const postHeaderResponse = await postHeaderRejectPromise
    expect(postHeaderResponse.status).toBe(200)
    await expect(postHeaderResponse.text()).rejects.toThrow()

    const preHeadErrorPromise = bridgeFetch(url, token, JSON.stringify({ url: 'http://x' }))
    await waitFor(() => h.dispatches.length === 6, 1_000, 'pre-head error dispatch')
    h.dispatches[5]?.handlers.onError(new Error('upstream failed'))
    const preHeadErrorResponse = await preHeadErrorPromise
    expect(preHeadErrorResponse.status).toBe(502)
    expect(((await preHeadErrorResponse.json()) as { error: { message: string } }).error.message).toBe('upstream failed')
    h.dispatches[5]?.resolve('sent')
    await delay(10)

    const postHeadErrorPromise = bridgeFetch(url, token, JSON.stringify({ url: 'http://x' }))
    await waitFor(() => h.dispatches.length === 7, 1_000, 'post-head error dispatch')
    h.dispatches[6]?.handlers.onHead({ status: 200, statusText: 'OK', headers: {} })
    h.dispatches[6]?.handlers.onError(new Error('mid-stream'))
    const postHeadErrorResponse = await postHeadErrorPromise
    expect(postHeadErrorResponse.status).toBe(200)
    await expect(postHeadErrorResponse.text()).rejects.toThrow()
    h.dispatches[6]?.resolve('sent')
    await delay(10)

    const endedRejectPromise = bridgeFetch(url, token, JSON.stringify({ url: 'http://x' }))
    await waitFor(() => h.dispatches.length === 8, 1_000, 'ended reject dispatch')
    const endedCall = h.dispatches[7] as FakeDispatchCall
    endedCall.handlers.onHead({ status: 200, statusText: 'OK', headers: {} })
    endedCall.handlers.onEnd()
    expect((await endedRejectPromise).status).toBe(200)
    endedCall.reject(new Error('after response ended'))
    await delay(20)

    const controller = new AbortController()
    const abortPromise = bridgeFetch(url, token, JSON.stringify({ url: 'http://x' }), {}, controller.signal)
    await waitFor(() => h.dispatches.length === 9, 1_000, 'abort dispatch')
    const abortCall = h.dispatches[8] as FakeDispatchCall
    controller.abort()
    await expect(abortPromise).rejects.toThrow()
    await waitFor(() => abortCall.signal?.aborted === true, 1_000, 'cancel request')
    expect(h.canceled.some(item => item.requestId === abortCall.requestId)).toBe(true)
    abortCall.resolve('sent')
    await delay(10)

    const capped = createBridgeHarness({ bridge: { maxConcurrentRequests: 1 } })
    const cappedUrl = await capped.bridge.ensureStarted()
    const cappedToken = capped.bridge.registerToken('usr_cap')
    const firstController = new AbortController()
    const firstPromise = bridgeFetch(cappedUrl, cappedToken, JSON.stringify({ url: 'http://x' }), {}, firstController.signal)
    await waitFor(() => capped.dispatches.length === 1, 1_000, 'capped first dispatch')
    const second = await bridgeFetch(cappedUrl, cappedToken, JSON.stringify({ url: 'http://x' }))
    expect(second.status).toBe(429)
    expect(((await second.json()) as { error: { code: string } }).error.code).toBe('too_many_requests')
    firstController.abort()
    await expect(firstPromise).rejects.toThrow()
    await capped.bridge.close()
    await h.bridge.close()
  })

  it('buffers and flushes backpressured response chunks and destroys on overflow', async () => {
    const h = createBridgeHarness({ bridge: { maxResponseBufferBytes: 1_000_000 } })
    const url = await h.bridge.ensureStarted()
    const token = h.bridge.registerToken('usr_backpressure_resp')
    const port = Number(new URL(url).port)

    const requestPromise = bridgeFetch(url, token, JSON.stringify({ url: 'http://x' }))
    await waitFor(() => h.dispatches.length === 1, 1_000, 'backpressure response dispatch')
    const call = h.dispatches[0] as FakeDispatchCall
    call.handlers.onHead({ status: 200, statusText: 'OK', headers: {} })
    call.handlers.onChunk(Buffer.from('first'))
    call.handlers.onEnd()
    call.resolve('sent')
    expect((await requestPromise).status).toBe(200)

    const raw = netConnect({ host: '127.0.0.1', port })
    raw.on('error', () => {})
    await new Promise<void>((resolve) => { raw.once('connect', resolve) })
    const body = JSON.stringify({ url: 'http://x' })
    raw.write([
      'POST /local-llm-forward HTTP/1.1',
      `Host: 127.0.0.1:${String(port)}`,
      `Authorization: Bearer ${token}`,
      'Content-Type: application/json',
      `Content-Length: ${String(Buffer.byteLength(body))}`,
      '',
      body,
    ].join('\r\n'))
    raw.pause()
    await waitFor(() => h.dispatches.length === 2, 1_000, 'paused response dispatch')
    const pausedCall = h.dispatches[1] as FakeDispatchCall
    pausedCall.handlers.onHead({ status: 200, statusText: 'OK', headers: {} })
    const big = Buffer.alloc(1024 * 1024, 0x61)
    pausedCall.handlers.onChunk(big)
    pausedCall.handlers.onChunk(Buffer.from('tail'))
    pausedCall.handlers.onEnd()
    pausedCall.resolve('sent')
    await delay(20)
    let received = ''
    raw.on('data', (chunk: Buffer) => { received += chunk.toString('utf8') })
    raw.resume()
    await waitFor(() => received.includes('tail'), 2_000, 'flushed response body')
    raw.destroy()

    const overflow = createBridgeHarness({ bridge: { maxResponseBufferBytes: 10 } })
    const overflowUrl = await overflow.bridge.ensureStarted()
    const overflowToken = overflow.bridge.registerToken('usr_overflow')
    const overflowPort = Number(new URL(overflowUrl).port)
    const overflowRaw = netConnect({ host: '127.0.0.1', port: overflowPort })
    overflowRaw.on('error', () => {})
    await new Promise<void>((resolve) => { overflowRaw.once('connect', resolve) })
    overflowRaw.write([
      'POST /local-llm-forward HTTP/1.1',
      `Host: 127.0.0.1:${String(overflowPort)}`,
      `Authorization: Bearer ${overflowToken}`,
      'Content-Type: application/json',
      `Content-Length: ${String(Buffer.byteLength(body))}`,
      '',
      body,
    ].join('\r\n'))
    overflowRaw.pause()
    await waitFor(() => overflow.dispatches.length === 1, 1_000, 'overflow dispatch')
    const overflowCall = overflow.dispatches[0] as FakeDispatchCall
    overflowCall.handlers.onHead({ status: 200, statusText: 'OK', headers: {} })
    overflowCall.handlers.onChunk(Buffer.alloc(1024 * 1024, 0x62))
    overflowCall.handlers.onChunk(Buffer.from('overflow-chunk-exceeds-limit'))
    overflowCall.resolve('sent')
    await waitFor(() => overflow.canceled.length === 1, 1_000, 'overflow cancel')
    overflowRaw.destroy()
    await overflow.bridge.close()
    await h.bridge.close()
  })

  it('does not re-arm the tunnel timeout after bridge response backpressure overflow cancels a pending request', async () => {
    const registry = new LocalLlmTunnelRegistry(undefined, 80)
    const bridge = new LocalLlmBridge(registry, undefined, { maxResponseBufferBytes: 10 })
    const url = await bridge.ensureStarted()
    const token = bridge.registerToken('usr_real_overflow')
    const port = Number(new URL(url).port)
    let requestId = ''
    const connection = createFakeConnection({
      send: (message) => {
        if (message.type === 'req_end') {
          requestId = message.requestId
          queueMicrotask(() => {
            registry.handleMessage('usr_real_overflow', connection, {
              type: 'res_head', requestId: message.requestId, status: 200, statusText: 'OK', headers: { 'content-type': 'text/plain' },
            })
            registry.handleMessage('usr_real_overflow', connection, {
              type: 'res_chunk', requestId: message.requestId, data: Buffer.alloc(1024 * 1024, 0x71).toString('base64'),
            })
            registry.handleMessage('usr_real_overflow', connection, {
              type: 'res_chunk', requestId: message.requestId, data: Buffer.from('overflow-chunk-exceeds-limit').toString('base64'),
            })
          })
        }
        return true
      },
    })
    registry.attach('usr_real_overflow', connection)
    const body = JSON.stringify({ url: 'http://127.0.0.1:11434/v1/chat/completions' })
    const raw = netConnect({ host: '127.0.0.1', port })
    raw.on('error', () => {})
    try {
      await new Promise<void>((resolve) => { raw.once('connect', resolve) })
      raw.pause()
      raw.write([
        'POST /local-llm-forward HTTP/1.1',
        `Host: 127.0.0.1:${String(port)}`,
        `Authorization: Bearer ${token}`,
        'Content-Type: application/json',
        `Content-Length: ${String(Buffer.byteLength(body))}`,
        '',
        body,
      ].join('\r\n'))
      await waitFor(
        () => requestId !== '' && connection.sent.some(message => message.type === 'req_abort' && message.requestId === requestId),
        2_000,
        'real overflow cancel abort',
      )
      await delay(250)
      expect(
        connection.sent.filter(message => message.type === 'req_abort' && message.requestId === requestId),
      ).toHaveLength(1)
    } finally {
      raw.destroy()
      await bridge.close()
    }
  })

  it('releases readBody concurrency slots after socket reset, 413, and 400 so two full slots and 429 still hold', async () => {
    const h = createBridgeHarness({ bridge: { maxConcurrentRequests: 2, maxRequestBytes: 20 } })
    const url = await h.bridge.ensureStarted()
    const token = h.bridge.registerToken('usr_slow')
    const port = Number(new URL(url).port)
    const startSlowUpload = async () => {
      const raw = netConnect({ host: '127.0.0.1', port })
      raw.on('error', () => {})
      await new Promise<void>((resolve) => { raw.once('connect', resolve) })
      raw.write([
        'POST /local-llm-forward HTTP/1.1',
        `Host: 127.0.0.1:${String(port)}`,
        `Authorization: Bearer ${token}`,
        'Content-Type: application/json',
        'Content-Length: 100',
        '',
        '{"url":',
      ].join('\r\n'))
      return raw
    }
    const firstSlow = await startSlowUpload()
    const secondSlow = await startSlowUpload()
    await delay(50)
    const rejected = await bridgeFetch(url, token, JSON.stringify({ url: 'http://x' }))
    expect(rejected.status).toBe(429)
    expect(((await rejected.json()) as { error: { code: string } }).error.code).toBe('too_many_requests')
    firstSlow.destroy()
    secondSlow.destroy()
    await delay(50)

    const tooLarge = await bridgeFetch(url, token, 'x'.repeat(30))
    expect(tooLarge.status).toBe(413)
    expect(((await tooLarge.json()) as { error: { code: string } }).error.code).toBe('body_too_large')
    const invalid = await bridgeFetch(url, token, 'not-json')
    expect(invalid.status).toBe(400)
    expect(((await invalid.json()) as { error: { code: string } }).error.code).toBe('invalid_json')

    const validBody = JSON.stringify({ url: 'http://x' })
    const firstValid = bridgeFetch(url, token, validBody)
    const secondValid = bridgeFetch(url, token, validBody)
    await waitFor(() => h.dispatches.length === 2, 1_000, 'two legal requests occupy both slots')
    const overflow = await bridgeFetch(url, token, validBody)
    expect(overflow.status).toBe(429)
    expect(((await overflow.json()) as { error: { code: string } }).error.code).toBe('too_many_requests')
    h.dispatches[0]?.resolve('offline')
    h.dispatches[1]?.resolve('offline')
    expect((await firstValid).status).toBe(503)
    expect((await secondValid).status).toBe(503)
    await h.bridge.close()
  })

  it('times out silent tunnel requests with req_abort, 502, and releases pending and bridge slots', async () => {
    const registry = new LocalLlmTunnelRegistry(undefined, 40)
    let endCount = 0
    const connection = createFakeConnection({
      send: (message) => {
        if (message.type === 'req_end') {
          endCount += 1
          if (endCount === 2) {
            queueMicrotask(() => {
              registry.handleMessage('usr_timeout', connection, {
                type: 'res_head', requestId: message.requestId, status: 200, statusText: 'OK', headers: { 'content-type': 'text/plain' },
              })
              registry.handleMessage('usr_timeout', connection, {
                type: 'res_chunk', requestId: message.requestId, data: Buffer.from('ok').toString('base64'),
              })
              registry.handleMessage('usr_timeout', connection, { type: 'res_end', requestId: message.requestId })
            })
          }
        }
        return true
      },
    })
    registry.attach('usr_timeout', connection)
    const bridge = new LocalLlmBridge(registry)
    const url = await bridge.ensureStarted()
    const token = bridge.registerToken('usr_timeout')
    const timeoutResponse = await bridgeFetch(url, token, JSON.stringify({ url: 'http://x' }))
    expect(timeoutResponse.status).toBe(502)
    const body = await timeoutResponse.json() as { error: { code: string; message: string } }
    expect(body.error.code).toBe('local_llm_upstream_error')
    expect(body.error.message).toBe('Local LLM tunnel request timed out')
    expect(connection.sent.some(message => message.type === 'req_abort')).toBe(true)
    const second = await bridgeFetch(url, token, JSON.stringify({ url: 'http://x' }))
    expect(second.status).toBe(200)
    expect(await second.text()).toBe('ok')
    await bridge.close()
  })

  it('flushes backpressure after drain both with and without pending queue and reports listen/server errors', async () => {
    const endedFalse = createBridgeHarness({ bridge: { maxResponseBufferBytes: 2_000_000 } })
    const endedFalseUrl = await endedFalse.bridge.ensureStarted()
    const endedFalseToken = endedFalse.bridge.registerToken('usr_ended_false')
    const endedFalsePort = Number(new URL(endedFalseUrl).port)
    const body = JSON.stringify({ url: 'http://x' })
    const raw = netConnect({ host: '127.0.0.1', port: endedFalsePort })
    raw.on('error', () => {})
    await new Promise<void>((resolve) => { raw.once('connect', resolve) })
    raw.write([
      'POST /local-llm-forward HTTP/1.1',
      'Host: 127.0.0.1:' + String(endedFalsePort),
      'Authorization: Bearer ' + endedFalseToken,
      'Content-Type: application/json',
      'Content-Length: ' + String(Buffer.byteLength(body)),
      '',
      body,
    ].join('\r\n'))
    raw.pause()
    await waitFor(() => endedFalse.dispatches.length === 1, 1_000, 'ended-false dispatch')
    const call = endedFalse.dispatches[0] as FakeDispatchCall
    call.handlers.onHead({ status: 200, statusText: 'OK', headers: {} })
    call.handlers.onChunk(Buffer.alloc(1024 * 1024, 0x63))
    raw.resume()
    await delay(40)
    call.handlers.onChunk(Buffer.from('END'))
    call.handlers.onEnd()
    call.resolve('sent')
    let received = ''
    raw.on('data', (chunk: Buffer) => { received += chunk.toString('utf8') })
    await waitFor(() => received.includes('END'), 2_000, 'ended-false body')
    raw.destroy()
    await endedFalse.bridge.close()

    const queued = createBridgeHarness({ bridge: { maxResponseBufferBytes: 3_000_000 } })
    const queuedUrl = await queued.bridge.ensureStarted()
    const queuedToken = queued.bridge.registerToken('usr_queued_multi')
    const queuedPort = Number(new URL(queuedUrl).port)
    const raw2 = netConnect({ host: '127.0.0.1', port: queuedPort })
    raw2.on('error', () => {})
    await new Promise<void>((resolve) => { raw2.once('connect', resolve) })
    raw2.write([
      'POST /local-llm-forward HTTP/1.1',
      'Host: 127.0.0.1:' + String(queuedPort),
      'Authorization: Bearer ' + queuedToken,
      'Content-Type: application/json',
      'Content-Length: ' + String(Buffer.byteLength(body)),
      '',
      body,
    ].join('\r\n'))
    raw2.pause()
    await waitFor(() => queued.dispatches.length === 1, 1_000, 'queued multi dispatch')
    const call2 = queued.dispatches[0] as FakeDispatchCall
    call2.handlers.onHead({ status: 200, statusText: 'OK', headers: {} })
    call2.handlers.onChunk(Buffer.alloc(1024 * 1024, 0x64))
    call2.handlers.onChunk(Buffer.alloc(1024 * 1024, 0x65))
    call2.handlers.onChunk(Buffer.from('END2'))
    call2.handlers.onEnd()
    call2.resolve('sent')
    await delay(20)
    let received2 = ''
    raw2.on('data', (chunk: Buffer) => { received2 += chunk.toString('utf8') })
    raw2.resume()
    await waitFor(() => received2.includes('END2'), 2_000, 'queued multi body')
    raw2.destroy()
    await queued.bridge.close()

    // eslint-disable-next-line typescript/unbound-method -- Reflect.apply preserves the server receiver.
    const originalListen = NetServer.prototype.listen
    const spy = vi.spyOn(NetServer.prototype, 'listen').mockImplementation(function (this: NetServer, ...args: unknown[]) {
      setTimeout(() => { this.emit('error', new Error('simulated server error')) }, 20)
      return Reflect.apply(originalListen, this, args) as NetServer
    })
    try {
      const serverError = createBridgeHarness()
      await serverError.bridge.ensureStarted()
      await waitFor(() => serverError.logs.some(args => args[0] === 'Local LLM bridge server error'), 1_000, 'server error log')
      await serverError.bridge.close()
    } finally {
      spy.mockRestore()
    }

    const listenSpy = vi.spyOn(NetServer.prototype, 'listen').mockImplementation(function (this: NetServer) {
      queueMicrotask(() => { this.emit('error', new Error('simulated listen failure')) })
      return this
    })
    try {
      const listenError = createBridgeHarness()
      await expect(listenError.bridge.ensureStarted()).rejects.toThrow('simulated listen failure')
      await listenError.bridge.close()
    } finally {
      listenSpy.mockRestore()
    }
  }, 20_000)
})
