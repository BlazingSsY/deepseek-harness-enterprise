/** Integration and unit tests for per-user hosted `dsh web` session auth, isolation, HTTP/WS proxy, capacity, and lifecycle. */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { connect as netConnect, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { applyEntryPatches } from '../../../../vendor/include/src/index.ts'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { WorkspaceCommands } from '../../../api/workspace-controller/src/commands.ts'
import { FsError } from '../../../fs/fs/src/index.ts'
import SandboxedFileSystem from '../../../fs/fs-sandbox/src/index.ts'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import * as yaml from 'js-yaml'
import { assert, describe, expect, it, onTestFinished } from 'vitest'
import { hashPassword } from '../src/crypto/password.ts'
import { openEnterpriseDb } from '../src/db/schema.ts'
import EnterpriseServer, {
  assertSafeHostedUserId,
  buildIsolatedChildEnv,
  HostedWebManager,
  InvalidHostedUserIdError,
  renderHostedWebPatchYaml,
  type HostedWebLaunchContext,
  type HostedWebLaunchedProcess,
  type HostedWebLauncher,
} from '../src/index.ts'

const START = 1_763_600_000_000
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

interface StubInstanceRecord {
  readonly userId: string
  readonly port: number
  readonly launchToken: string
  readonly internalCookie: string
  readonly context: HostedWebLaunchContext
  readonly receivedHttp: Array<{ method: string; url: string; host: string | undefined; origin: string | undefined; cookie: string | undefined; body: string }>
  readonly receivedWs: Array<{ url: string; host: string | undefined; origin: string | undefined; cookie: string | undefined }>
  stopped: boolean
}

function createStubLauncher(options: { startDelayMs?: number | undefined } = {}): {
  launcher: HostedWebLauncher
  records: StubInstanceRecord[]
  launchCountByUser: Map<string, number>
} {
  const records: StubInstanceRecord[] = []
  const launchCountByUser = new Map<string, number>()

  const launcher: HostedWebLauncher = async (context) => {
    launchCountByUser.set(context.userId, (launchCountByUser.get(context.userId) ?? 0) + 1)
    if (options.startDelayMs !== undefined && options.startDelayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, options.startDelayMs))
    }

    const launchToken = 'lt_' + randomBytes(12).toString('base64url')
    const internalCookie = `dsh-auth-stub_${context.userId}=secret_${randomBytes(8).toString('base64url')}`
    const receivedHttp: StubInstanceRecord['receivedHttp'] = []
    const receivedWs: StubInstanceRecord['receivedWs'] = []
    const sockets = new Set<import('node:stream').Duplex>()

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
      if (target.pathname === '/hang') {
        // Deliberately never write headers so pre-header client disconnect can be tested (N2).
        return
      }
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        receivedHttp.push({
          method: req.method ?? 'GET',
          url: req.url ?? '/',
          host: req.headers.host,
          origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
          cookie: typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined,
          body,
        })
        // Deliberately emit an internal set-cookie to verify the proxy strips it.
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'set-cookie': `${internalCookie}; Path=/; HttpOnly`,
          'x-stub-user': context.userId,
        })
        res.end(JSON.stringify({
          userId: context.userId,
          url: req.url,
          method: req.method,
          body,
          cookieMatched: req.headers.cookie === internalCookie,
        }))
      })
    })

    server.on('upgrade', (req, socket) => {
      sockets.add(socket)
      socket.once('close', () => { sockets.delete(socket) })
      receivedWs.push({
        url: req.url ?? '/',
        host: req.headers.host,
        origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
        cookie: typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined,
      })
      const key = typeof req.headers['sec-websocket-key'] === 'string' ? req.headers['sec-websocket-key'] : ''
      const accept = createHash('sha1').update(key + WS_GUID).digest('base64')
      socket.write([
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n'))
      // Echo raw payload bytes back so bidirectional piping is verified end-to-end.
      socket.on('data', (chunk) => {
        if (!socket.destroyed) socket.write(Buffer.concat([Buffer.from(`echo:${context.userId}:`), chunk]))
      })
    })

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', rejectListen)
        resolveListen()
      })
    })

    const port = (server.address() as AddressInfo).port
    const record: StubInstanceRecord = {
      userId: context.userId,
      port,
      launchToken,
      internalCookie,
      context,
      receivedHttp,
      receivedWs,
      stopped: false,
    }
    records.push(record)

    const launched: HostedWebLaunchedProcess = {
      port,
      launchToken,
      async stop() {
        if (record.stopped) return
        record.stopped = true
        for (const s of sockets) s.destroy()
        await new Promise<void>((resolveClose) => {
          server.close(() => { resolveClose() })
          server.closeAllConnections()
        })
      },
    }
    return launched
  }

  return { launcher, records, launchCountByUser }
}

function extractCookiePair(setCookie: string | null): string {
  assert(setCookie !== null && setCookie.length > 0, 'Expected Set-Cookie header')
  return setCookie.split(';', 1)[0]!.trim()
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
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        '',
        '',
      ]
      socket.write(reqLines.join('\r\n'))
    })

    let buf = Buffer.alloc(0)
    const onData = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk])
      const idx = buf.indexOf('\r\n\r\n')
      if (idx === -1) return
      socket.off('data', onData)
      const headText = buf.subarray(0, idx).toString('utf8')
      const rest = buf.subarray(idx + 4)
      const [statusLine = '', ...restLines] = headText.split('\r\n')
      resolveUpgrade({ statusLine, headersText: restLines.join('\r\n'), socket, rest })
    }
    socket.on('data', onData)
  })
}

async function hostedFixture(options: {
  maxInstances?: number
  idleTimeoutMs?: number
  startDelayMs?: number
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-hosted-web-'))
  const ctx = new Context()
  const stub = createStubLauncher({ startDelayMs: options.startDelayMs })
  onTestFinished(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  const passphrase = randomBytes(24).toString('base64url')
  const clientKey = randomBytes(32).toString('base64url')
  const dbPath = join(root, 'enterprise.sqlite')
  const dbConfig = { dbPath, bootstrapAdminUsername: 'u1', bootstrapAdminPassword: passphrase }
  const users: Record<string, { id: string; username: string; password: string }> = {}
  let companyId: string

  {
    using db = await openEnterpriseDb(dbConfig)
    db.prepare(`UPDATE users SET role = 'user', must_change_password = 0 WHERE username = 'u1'`).run()
    const row = db.prepare(`SELECT id, company_id, department_id FROM users WHERE username = 'u1'`).get() as {
      id: string; company_id: string; department_id: string
    }
    companyId = row.company_id
    users['u1'] = { id: row.id, username: 'u1', password: passphrase }

    const insertUser = db.prepare(`
      INSERT INTO users (
        id, username, display_name, employee_no, company_id, company, department_id, department,
        password_hash, role, status, must_change_password, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, '默认单位', ?, '默认部门', ?, 'user', ?, ?, ?, ?)
    `)
    const addUser = (name: string, status: 'active' | 'disabled' = 'active', mustChange = 0): void => {
      const id = 'usr_' + randomBytes(16).toString('hex')
      const pw = randomBytes(18).toString('base64url')
      insertUser.run(id, name, name, name, companyId, row.department_id, hashPassword(pw), status, mustChange, START, START)
      users[name] = { id, username: name, password: pw }
    }
    addUser('u2')
    addUser('u3')
    addUser('u_must_change', 'active', 1)
    addUser('u_disabled', 'active', 0)

    db.prepare(`
      INSERT INTO client_keys (id, name, key_hash, last4, status, created_at)
      VALUES ('ck_hosted_test_01', 'Hosted test key', ?, ?, 'active', ?)
    `).run(createHash('sha256').update(clientKey).digest('hex'), clientKey.slice(-4), START)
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
      maxInstances: options.maxInstances ?? 20,
      idleTimeoutMs: options.idleTimeoutMs ?? 1_800_000,
      startupTimeoutMs: 10_000,
      gatewayBaseUrl: 'https://harness.jz',
      launcher: stub.launcher,
    },
  }))

  const origin = ctx.webServer.getOrigin()
  const port = Number(new URL(origin).port)

  async function loginUser(name: string): Promise<{ accessToken: string; refreshToken: string; userId: string }> {
    const u = users[name]!
    const res = await fetch(origin + '/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: u.username, password: u.password, companyId }),
    })
    expect(res.status).toBe(200)
    const body = await res.json() as { accessToken: string; refreshToken?: string; userId: string }
    return {
      accessToken: body.accessToken,
      refreshToken: body.refreshToken ?? 'dummy-refresh-token',
      userId: body.userId,
    }
  }

  function createSession(accessToken: string, refreshToken: string, key: string | undefined = clientKey) {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (accessToken !== '') headers['authorization'] = `Bearer ${accessToken}`
    if (key !== undefined) headers['x-dsh-client-key'] = key
    return fetch(origin + '/app/session', {
      method: 'POST',
      headers,
      body: JSON.stringify({ refreshToken }),
    })
  }

  function execSql(sql: string): void {
    using db = new DatabaseSync(dbPath, { timeout: 5_000 })
    db.exec(sql)
  }

  return {
    root,
    dbPath,
    origin,
    port,
    clientKey,
    users,
    stub,
    advance(ms: number) { now += ms },
    now: () => now,
    loginUser,
    createSession,
    execSql,
  }
}

describe('Hosted per-user dsh web workspace (Phase 1)', () => {
  it('redirects GET /app to /app/ and rejects unauthenticated /app/* and WS upgrades with 401 + X-Dsh-Hosted-Auth', async () => {
    const f = await hostedFixture()

    const redirectRes = await fetch(f.origin + '/app', { redirect: 'manual' })
    expect(redirectRes.status).toBe(302)
    expect(redirectRes.headers.get('location')).toBe('/app/')

    const unauthIndex = await fetch(f.origin + '/app/')
    expect(unauthIndex.status).toBe(401)
    expect(unauthIndex.headers.get('x-dsh-hosted-auth')).toBe('required')

    const unauthApi = await fetch(f.origin + '/app/api/ping')
    expect(unauthApi.status).toBe(401)
    expect(unauthApi.headers.get('x-dsh-hosted-auth')).toBe('required')

    const unauthStatus = await fetch(f.origin + '/app/session/status')
    expect(unauthStatus.status).toBe(401)
    expect(unauthStatus.headers.get('x-dsh-hosted-auth')).toBe('required')

    const wsRes = await rawUpgrade(f.port, '/app/api/remote.mux')
    wsRes.socket.destroy()
    expect(wsRes.statusLine).toContain('401')
    expect(wsRes.headersText.toLowerCase()).toContain('x-dsh-hosted-auth: required')
  })

  it('validates POST /app/session auth, client key, account status, and refreshToken', async () => {
    const f = await hostedFixture()
    const u1 = await f.loginUser('u1')

    // Missing / invalid client key -> 401
    const badKeyRes = await f.createSession(u1.accessToken, u1.refreshToken, 'wrong-key')
    expect(badKeyRes.status).toBe(401)
    expect(((await badKeyRes.json()) as { error: { code: string } }).error.code).toBe('client_key_invalid')

    // Missing bearer -> 401
    const noTokenRes = await f.createSession('', u1.refreshToken)
    expect(noTokenRes.status).toBe(401)
    expect(((await noTokenRes.json()) as { error: { code: string } }).error.code).toBe('unauthorized')

    // Non-string refreshToken -> 400
    const badBodyRes = await fetch(f.origin + '/app/session', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${u1.accessToken}`,
        'x-dsh-client-key': f.clientKey,
      },
      body: JSON.stringify({ refreshToken: '' }),
    })
    expect(badBodyRes.status).toBe(400)

    // Password change required -> 403
    const mustChange = await f.loginUser('u_must_change')
    const mustChangeRes = await f.createSession(mustChange.accessToken, 'rt_placeholder')
    expect(mustChangeRes.status).toBe(403)
    expect(((await mustChangeRes.json()) as { error: { code: string } }).error.code).toBe('password_change_required')

    // Disabled account -> 403
    const disabledLogin = await f.loginUser('u_disabled')
    f.execSql(`UPDATE users SET status = 'disabled' WHERE username = 'u_disabled'`)
    const disabledRes = await f.createSession(disabledLogin.accessToken, disabledLogin.refreshToken)
    expect(disabledRes.status).toBe(403)
    expect(((await disabledRes.json()) as { error: { code: string } }).error.code).toBe('account_disabled')

    // Expired access token -> 401 token_expired
    f.advance(901_000)
    const expiredRes = await f.createSession(u1.accessToken, u1.refreshToken)
    expect(expiredRes.status).toBe(401)
    expect(((await expiredRes.json()) as { error: { code: string } }).error.code).toBe('token_expired')
  })

  it('creates isolated per-user workspace, strips sensitive env, writes credentials seed without plaintext password, and proxies HTTP & WS', async () => {
    const originalBootstrapPw = process.env['DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD']
    const originalDbPath = process.env['DSH_ENTERPRISE_DB_PATH']
    process.env['DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD'] = 'super-secret-admin-pw'
    process.env['DSH_ENTERPRISE_DB_PATH'] = '/secret/enterprise.sqlite'
    onTestFinished(() => {
      if (originalBootstrapPw === undefined) delete process.env['DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD']
      else process.env['DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD'] = originalBootstrapPw
      if (originalDbPath === undefined) delete process.env['DSH_ENTERPRISE_DB_PATH']
      else process.env['DSH_ENTERPRISE_DB_PATH'] = originalDbPath
    })

    const f = await hostedFixture()
    const u1 = await f.loginUser('u1')

    const sessionRes = await f.createSession(u1.accessToken, u1.refreshToken)
    expect(sessionRes.status).toBe(200)
    const setCookie = sessionRes.headers.get('set-cookie')
    assert(setCookie !== null)
    expect(setCookie).toContain('dsh_hosted_session=')
    expect(setCookie).toContain('Path=/app')
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('Secure')
    expect(setCookie).toContain('SameSite=Lax')
    const sessionBody = await sessionRes.json() as { ok: boolean; appUrl: string; userId: string; expiresAt: number }
    expect(sessionBody).toMatchObject({ ok: true, appUrl: '/app/', userId: u1.userId })
    expect(sessionBody.expiresAt).toBeGreaterThan(START)

    const cookieHeader = extractCookiePair(setCookie)

    // Session status endpoint
    const statusRes = await fetch(f.origin + '/app/session/status', { headers: { cookie: cookieHeader } })
    expect(statusRes.status).toBe(200)
    expect(await statusRes.json()).toEqual({
      authenticated: true,
      userId: u1.userId,
      instanceState: 'running',
    })

    // Verify per-user isolated directories, patch YAML, enterprise.json, credentials seed, and scrubbed env
    expect(f.stub.records).toHaveLength(1)
    const rec = f.stub.records[0]!
    const ws = rec.context.workspace
    expect(ws.userRootDir).toBe(join(f.root, 'users', u1.userId))
    expect(existsSync(ws.homeDir)).toBe(true)
    expect(existsSync(ws.workspaceDir)).toBe(true)
    expect(existsSync(ws.runtimeDir)).toBe(true)

    const patchYaml = readFileSync(ws.hostedPatchPath, 'utf8')
    for (const id of [
      'terminal-controller',
      'tool-bash',
      'tool-bash-persistent',
      'tool-pwsh',
      'tool-pwsh-persistent',
      'open-in-app',
      'ui-open-in-app',
      'directory-picker',
    ]) {
      expect(patchYaml).toContain(`- id: ${id}\n  disabled: true`)
    }

    const enterpriseJson = JSON.parse(readFileSync(ws.enterpriseConfigPath, 'utf8')) as {
      schema: number; authBase: string; gatewayBase: string; clientKey: string
    }
    expect(enterpriseJson.schema).toBe(1)
    expect(enterpriseJson.authBase).toBe('https://harness.jz/auth')
    expect(enterpriseJson.gatewayBase).toBe('https://harness.jz/v1')
    expect(enterpriseJson.clientKey).toMatch(/^dsh_ck_/u)

    const credsYaml = readFileSync(ws.credentialsPath, 'utf8')
    expect(credsYaml).toContain('identity-enterprise/default:')
    expect(credsYaml).toContain('dsh_hrt_')
    expect(credsYaml).not.toContain(u1.refreshToken)
    expect(credsYaml).not.toContain(f.users['u1']!.password)

    expect(rec.context.env['DSH_HOME']).toBe(ws.homeDir)
    expect(rec.context.env['DSH_DESKTOP_ENTERPRISE_CONFIG']).toBe(ws.enterpriseConfigPath)
    expect(rec.context.env['DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD']).toBeUndefined()
    expect(rec.context.env['DSH_ENTERPRISE_DB_PATH']).toBeUndefined()

    // HTTP reverse proxy: strips /app prefix, overwrites Host/Origin/Cookie, hides internal Set-Cookie
    const proxiedRes = await fetch(f.origin + '/app/api/echo?foo=bar', {
      method: 'POST',
      headers: {
        cookie: cookieHeader,
        'content-type': 'text/plain',
        origin: 'https://harness.jz',
      },
      body: 'hello-hosted',
    })
    expect(proxiedRes.status).toBe(200)
    expect(proxiedRes.headers.get('set-cookie')).toBeNull()
    const proxiedJson = await proxiedRes.json() as { userId: string; url: string; method: string; body: string; cookieMatched: boolean }
    expect(proxiedJson).toEqual({
      userId: u1.userId,
      url: '/api/echo?foo=bar',
      method: 'POST',
      body: 'hello-hosted',
      cookieMatched: true,
    })
    expect(rec.receivedHttp[0]).toMatchObject({
      method: 'POST',
      url: '/api/echo?foo=bar',
      host: `127.0.0.1:${String(rec.port)}`,
      origin: `http://127.0.0.1:${String(rec.port)}`,
      cookie: rec.internalCookie,
    })

    // WebSocket Upgrade proxy at /app/api/remote.mux
    const wsUpgrade = await rawUpgrade(f.port, '/app/api/remote.mux?client=win7', {
      Cookie: cookieHeader,
      Origin: 'https://harness.jz',
    })
    expect(wsUpgrade.statusLine).toContain('101')
    expect(rec.receivedWs).toHaveLength(1)
    expect(rec.receivedWs[0]).toMatchObject({
      url: '/api/remote.mux?client=win7',
      host: `127.0.0.1:${String(rec.port)}`,
      origin: `http://127.0.0.1:${String(rec.port)}`,
      cookie: rec.internalCookie,
    })

    const echoed = await new Promise<string>((resolveEcho) => {
      wsUpgrade.socket.once('data', (chunk) => { resolveEcho(chunk.toString('utf8')) })
      wsUpgrade.socket.write('ping-mux')
    })
    expect(echoed).toBe(`echo:${u1.userId}:ping-mux`)
    wsUpgrade.socket.destroy()
  })

  it('enforces single-flight startup lock per user for concurrent POST /app/session calls', async () => {
    const f = await hostedFixture({ startDelayMs: 80 })
    const u1 = await f.loginUser('u1')

    const [r1, r2, r3] = await Promise.all([
      f.createSession(u1.accessToken, u1.refreshToken),
      f.createSession(u1.accessToken, u1.refreshToken),
      f.createSession(u1.accessToken, u1.refreshToken),
    ])
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)
    expect(r3.status).toBe(200)
    expect(f.stub.launchCountByUser.get(u1.userId)).toBe(1)
    expect(f.stub.records).toHaveLength(1)
  })

  it('returns 503 workspace_capacity_reached when all slots are busy and evicts longest-idle instance when free', async () => {
    const f = await hostedFixture({ maxInstances: 2 })
    const u1 = await f.loginUser('u1')
    const u2 = await f.loginUser('u2')
    const u3 = await f.loginUser('u3')

    const s1 = await f.createSession(u1.accessToken, u1.refreshToken)
    expect(s1.status).toBe(200)
    const c1 = extractCookiePair(s1.headers.get('set-cookie'))
    f.advance(1_000)

    const s2 = await f.createSession(u2.accessToken, u2.refreshToken)
    expect(s2.status).toBe(200)
    const c2 = extractCookiePair(s2.headers.get('set-cookie'))

    // Hold active WS streams on both u1 and u2 so neither is idle -> u3 must get 503 workspace_capacity_reached.
    const ws1 = await rawUpgrade(f.port, '/app/api/remote.mux', { Cookie: c1 })
    const ws2 = await rawUpgrade(f.port, '/app/api/remote.mux', { Cookie: c2 })
    expect(ws1.statusLine).toContain('101')
    expect(ws2.statusLine).toContain('101')

    const s3Busy = await f.createSession(u3.accessToken, u3.refreshToken)
    expect(s3Busy.status).toBe(503)
    expect(((await s3Busy.json()) as { error: { code: string } }).error.code).toBe('workspace_capacity_reached')

    // Release u1's WS stream so u1 becomes idle -> u3 evicts u1 and succeeds.
    ws1.socket.destroy()
    await new Promise(resolve => setTimeout(resolve, 40))

    const s3AfterFree = await f.createSession(u3.accessToken, u3.refreshToken)
    expect(s3AfterFree.status).toBe(200)
    expect(f.stub.records.find(r => r.userId === u1.userId)?.stopped).toBe(true)
    expect(f.stub.records.find(r => r.userId === u2.userId)?.stopped).toBe(false)

    ws2.socket.destroy()
  })

  it('reaps idle instances after idleTimeoutMs and cleans up on DELETE /app/session & POST /app/session/logout', async () => {
    const f = await hostedFixture({ idleTimeoutMs: 5_000 })
    const u1 = await f.loginUser('u1')
    const u2 = await f.loginUser('u2')

    // 1. Test DELETE /app/session logout + cookie revocation
    const s1 = await f.createSession(u1.accessToken, u1.refreshToken)
    const c1 = extractCookiePair(s1.headers.get('set-cookie'))
    const delRes = await fetch(f.origin + '/app/session', { method: 'DELETE', headers: { cookie: c1 } })
    expect(delRes.status).toBe(200)
    expect(delRes.headers.get('set-cookie')).toContain('Max-Age=0')
    expect(f.stub.records.find(r => r.userId === u1.userId)?.stopped).toBe(true)

    // Replaying revoked cookie must be rejected with 401
    const replayRes = await fetch(f.origin + '/app/session/status', { headers: { cookie: c1 } })
    expect(replayRes.status).toBe(401)
    expect(replayRes.headers.get('x-dsh-hosted-auth')).toBe('required')

    // 2. Test POST /app/session/logout
    const s2 = await f.createSession(u2.accessToken, u2.refreshToken)
    const c2 = extractCookiePair(s2.headers.get('set-cookie'))
    const logoutRes = await fetch(f.origin + '/app/session/logout', { method: 'POST', headers: { cookie: c2 } })
    expect(logoutRes.status).toBe(200)
    expect(logoutRes.headers.get('set-cookie')).toContain('Max-Age=0')
    expect(f.stub.records.find(r => r.userId === u2.userId)?.stopped).toBe(true)

    // 3. Unit-verify idle reaper directly with deterministic clock
    using db = new DatabaseSync(f.dbPath)
    let clockNow = START
    const directStub = createStubLauncher()
    const manager = new HostedWebManager(
      db,
      { dataDir: f.root, idleTimeoutMs: 5_000, launcher: directStub.launcher },
      f.root,
      () => clockNow,
    )
    await manager.ensureInstance(u1.userId)
    expect(manager.activeInstanceCount).toBe(1)

    clockNow += 4_000
    expect(await manager.reapIdleInstances()).toEqual([])
    expect(manager.activeInstanceCount).toBe(1)

    clockNow += 2_000
    expect(await manager.reapIdleInstances()).toEqual([u1.userId])
    expect(manager.activeInstanceCount).toBe(0)
    expect(directStub.records[0]?.stopped).toBe(true)
    await manager.close()
  })

  it('rejects path-traversal user IDs and scrubs enterprise secrets from child env', () => {
    for (const unsafe of ['', '.', '..', '../etc', 'usr/evil', 'usr\\evil', 'usr evil', 'usr$1']) {
      expect(() => assertSafeHostedUserId(unsafe)).toThrow(InvalidHostedUserIdError)
    }
    expect(assertSafeHostedUserId('usr_0123456789abcdef')).toBe('usr_0123456789abcdef')

    const scrubbed = buildIsolatedChildEnv(
      {
        PATH: '/usr/bin',
        DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD: 'leak',
        DSH_ENTERPRISE_DB_PATH: '/var/lib/enterprise.sqlite',
        DSH_HOSTED_WEB_CLIENT_KEY: 'dsh_ck_secret',
        DSH_HOSTED_WEB_SESSION_SECRET: 'hmac-secret',
      },
      {
        userRootDir: '/tmp/u1',
        homeDir: '/tmp/u1/home',
        workspaceDir: '/tmp/u1/workspace',
        runtimeDir: '/tmp/u1/runtime',
        enterpriseConfigPath: '/tmp/u1/runtime/enterprise.json',
        hostedPatchPath: '/tmp/u1/runtime/hosted-web.patch.yml',
        credentialsPath: '/tmp/u1/home/.credentials.yaml',
      },
      '/certs/ca.pem',
    )
    expect(scrubbed['DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD']).toBeUndefined()
    expect(scrubbed['DSH_ENTERPRISE_DB_PATH']).toBeUndefined()
    expect(scrubbed['DSH_HOSTED_WEB_CLIENT_KEY']).toBeUndefined()
    expect(scrubbed['DSH_HOSTED_WEB_SESSION_SECRET']).toBeUndefined()
    expect(scrubbed['DSH_HOME']).toBe('/tmp/u1/home')
    expect(scrubbed['NODE_EXTRA_CA_CERTS']).toBe('/certs/ca.pem')
  })

  it('B1a: disables all non-standard presets, dangerous host plugins, and leaves zero shell/PTC/plugin tools inside preset-standard after patch composition', () => {
    const repoRoot = resolve(fileURLToPath(new URL('../../../..', import.meta.url)))
    const jsType = new yaml.Type('!js', { kind: 'scalar', construct: (data: string) => ({ __js: data }) })
    const jsTag = new yaml.Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: (data: string) => ({ __js: data }) })
    const schema = yaml.DEFAULT_SCHEMA.extend([jsType, jsTag])
    const loadPatch = (text: string) => yaml.load(text, { schema }) as Parameters<typeof applyEntryPatches>[1]

    const patchFiles = [
      join(repoRoot, 'packages/bundle/base/cordis.patch.yml'),
      join(repoRoot, 'packages/bundle/web-app/cordis.patch.yml'),
      join(repoRoot, 'packages/bundle/web-app/presets/standard.patch.yml'),
      join(repoRoot, 'packages/bundle/web-app/presets/ptc.patch.yml'),
      join(repoRoot, 'packages/bundle/web-app/presets/minimal.patch.yml'),
      join(repoRoot, 'packages/bundle/web-app/presets/cordis.patch.yml'),
    ]

    let entries: ReturnType<typeof applyEntryPatches> = []
    const ignoreWarn = (): void => {}
    for (const file of patchFiles) {
      entries = applyEntryPatches(entries, loadPatch(readFileSync(file, 'utf8')), ignoreWarn)
    }
    entries = applyEntryPatches(entries, loadPatch(renderHostedWebPatchYaml()), ignoreWarn)

    const byId = new Map(entries.map(entry => [entry.id, entry]))
    for (const mustBeDisabled of [
      'preset-ptc',
      'preset-minimal',
      'preset-cordis',
      'plugin-manager',
      'ui-plugin-manager',
      'tool-plugin-manager',
      'config-editor',
      'hmr',
      'ptc-runtime',
      'workflow-ptc',
      'tool-workflow',
      'tool-executor-ptc',
      'terminal-controller',
      'ui-sidebar-terminal',
      'bash-sandbox',
      'pwsh-sandbox',
      'tool-bash',
      'tool-pwsh',
      'tool-jobs',
      'open-in-app',
      'ui-open-in-app',
      'directory-picker',
    ]) {
      expect(byId.get(mustBeDisabled)?.disabled, `expected ${mustBeDisabled} to be disabled`).toBe(true)
    }

    const standardPreset = byId.get('preset-standard')
    assert(standardPreset !== undefined && standardPreset.disabled !== true)
    const plugins = (standardPreset.config as { plugins?: unknown[] })?.plugins ?? []
    const collectNested = (items: unknown[]): Array<{ id: string | undefined; name: string | undefined }> => {
      const out: Array<{ id: string | undefined; name: string | undefined }> = []
      for (const item of items) {
        if (typeof item !== 'object' || item === null) continue
        const row = item as { id?: string; name?: string; config?: unknown }
        out.push({ id: row.id, name: row.name })
        if (Array.isArray(row.config)) out.push(...collectNested(row.config))
      }
      return out
    }
    const allStandardPlugins = collectNested(plugins)
    const forbiddenIds = new Set([
      'tool-bash', 'tool-pwsh', 'persistent-bash', 'persistent-pwsh',
      'tool-bash-persistent', 'tool-pwsh-persistent', 'tool-executor-ptc',
      'workflow-ptc', 'tool-workflow', 'tool-cordis', 'tool-plugin-manager', 'tool-jobs',
    ])
    for (const item of allStandardPlugins) {
      expect(forbiddenIds.has(item.id ?? ''), `forbidden preset plugin remained: ${String(item.id)}`).toBe(false)
      expect(item.name ?? '').not.toMatch(/tool-bash|tool-pwsh|workflow-ptc|tool-executor-ptc|tool-cordis|plugin-manager/u)
    }
  })

  it('B1b: enforces DSH_WORKSPACE_ROOT fence on SandboxedFileSystem reads/lists/writes and WorkspaceCommands.create', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'dsh-hosted-fence-'))
    const prevFence = process.env['DSH_WORKSPACE_ROOT']
    onTestFinished(async () => {
      if (prevFence === undefined) delete process.env['DSH_WORKSPACE_ROOT']
      else process.env['DSH_WORKSPACE_ROOT'] = prevFence
      await rm(tempRoot, { recursive: true, force: true })
    })

    const user1Ws = join(tempRoot, 'users', 'u1', 'workspace')
    const user2Ws = join(tempRoot, 'users', 'u2', 'workspace')
    mkdirSync(user1Ws, { recursive: true })
    mkdirSync(user2Ws, { recursive: true })
    const allowedFile = join(user1Ws, 'notes.txt')
    const otherUserFile = join(user2Ws, 'secret.txt')
    const dbFile = join(tempRoot, 'enterprise.sqlite')
    writeFileSync(allowedFile, 'hello-user1', 'utf8')
    writeFileSync(otherUserFile, 'top-secret-user2', 'utf8')
    writeFileSync(dbFile, 'sqlite-bytes', 'utf8')

    process.env['DSH_WORKSPACE_ROOT'] = user1Ws

    // 1. SandboxedFileSystem read/list/stat/write fence
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    ctx.provide('sandboxPolicy', {
      defaultMode: 'workspace-write',
      resolve: () => ({ mode: 'workspace-write', workspaceRoot: user1Ws }),
    } as never)
    await ctx.plugin(SandboxedFileSystem, { cwd: user1Ws })

    const insideTarget = await ctx.fs.resolve(allowedFile)
    expect(await ctx.fs.readText(insideTarget)).toBe('hello-user1')
    const insideDir = await ctx.fs.resolve(user1Ws)
    expect((await ctx.fs.listDir(insideDir)).map(e => e.name)).toContain('notes.txt')

    const otherTarget = await ctx.fs.resolve(otherUserFile)
    await expect(ctx.fs.readText(otherTarget)).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    await expect(ctx.fs.stat(otherTarget)).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    await expect(ctx.fs.lstat(otherUserFile)).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    await expect(ctx.fs.readBytes(otherTarget, undefined, 1024)).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    await expect(ctx.fs.listDir(await ctx.fs.resolve(user2Ws))).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })

    const dbTarget = await ctx.fs.resolve(dbFile)
    await expect(ctx.fs.readText(dbTarget)).rejects.toBeInstanceOf(FsError)
    await expect(ctx.fs.writeText(dbTarget, 'pwn')).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })

    // 2. WorkspaceCommands.create fence
    const registered: string[] = []
    const fakeWsCtx = {
      workspaceRegistry: {
        resolveByPath: async () => undefined,
        create: async (p: string) => {
          registered.push(p)
          return {
            id: 'ws_1', path: p, title: 'workspace', createdAt: START, updatedAt: START,
            sessionIds: [], pinnedSessionIds: [], archivedSessionIds: [],
          }
        },
      },
    } as unknown as Context
    const wsCommands = new WorkspaceCommands(fakeWsCtx)

    await expect(wsCommands.create({ path: user2Ws })).rejects.toMatchObject({ code: 'workspace/invalid-path' })
    await expect(wsCommands.create({ path: tempRoot })).rejects.toMatchObject({ code: 'workspace/invalid-path' })
    await expect(wsCommands.create({ path: join(user1Ws, '..', '..', 'u2', 'workspace') })).rejects.toMatchObject({ code: 'workspace/invalid-path' })
    expect(registered).toHaveLength(0)

    const okWs = await wsCommands.create({ path: user1Ws })
    expect(okWs.created).toBe(true)
    expect(registered).toEqual([user1Ws])
  })

  it('B2: mints an independent hosted refresh-token chain without consuming client RT, preserves rotated creds on re-session, and revokes hosted chain on logout', async () => {
    const f = await hostedFixture()
    const u1 = await f.loginUser('u1')

    const s1 = await f.createSession(u1.accessToken, u1.refreshToken)
    expect(s1.status).toBe(200)
    const c1 = extractCookiePair(s1.headers.get('set-cookie'))

    // Extract the server-minted hosted refresh token written into `.credentials.yaml`
    const ws = f.stub.records[0]!.context.workspace
    const creds1 = readFileSync(ws.credentialsPath, 'utf8')
    const hostedRtMatch = /refreshToken:\s*"([^"]+)"/u.exec(creds1)
    assert(hostedRtMatch !== null)
    const hostedRt1 = hostedRtMatch[1]!
    expect(hostedRt1).not.toBe(u1.refreshToken)

    // Hosted child refreshes its own token -> rotates hostedRt1 -> hostedRt2
    const hostedRefreshRes = await fetch(f.origin + '/auth/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: hostedRt1 }),
    })
    expect(hostedRefreshRes.status).toBe(200)
    const hostedRt2 = ((await hostedRefreshRes.json()) as { refreshToken: string }).refreshToken
    expect(hostedRt2).not.toBe(hostedRt1)

    // Simulate child persisting its rotated hostedRt2 into `.credentials.yaml`
    writeFileSync(ws.credentialsPath, creds1.replace(hostedRt1, hostedRt2), 'utf8')

    // Client's own refresh token MUST still work independently (no single-use rotation conflict!)
    const clientRefreshRes = await fetch(f.origin + '/auth/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: u1.refreshToken }),
    })
    expect(clientRefreshRes.status).toBe(200)
    const clientTokens2 = await clientRefreshRes.json() as { accessToken: string; refreshToken: string }

    // Calling POST /app/session again while instance is running must NOT overwrite rotated `.credentials.yaml`
    const s2 = await f.createSession(clientTokens2.accessToken, clientTokens2.refreshToken)
    expect(s2.status).toBe(200)
    expect(readFileSync(ws.credentialsPath, 'utf8')).toContain(hostedRt2)

    // DELETE /app/session must revoke the hosted chain (including rotated successor hostedRt2),
    // while leaving clientTokens2.refreshToken completely untouched.
    const delRes = await fetch(f.origin + '/app/session', { method: 'DELETE', headers: { cookie: c1 } })
    expect(delRes.status).toBe(200)

    const hostedRt2AfterLogout = await fetch(f.origin + '/auth/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: hostedRt2 }),
    })
    expect(hostedRt2AfterLogout.status).toBe(401)

    const clientRtAfterLogout = await fetch(f.origin + '/auth/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: clientTokens2.refreshToken }),
    })
    expect(clientRtAfterLogout.status).toBe(200)
  })

  it('N2 & N3: releases activeStreams on pre-header HTTP client abort and invalidates cookie immediately on token_version bump', async () => {
    const f = await hostedFixture({ maxInstances: 1 })
    const u1 = await f.loginUser('u1')
    const u2 = await f.loginUser('u2')

    const s1 = await f.createSession(u1.accessToken, u1.refreshToken)
    expect(s1.status).toBe(200)
    const c1 = extractCookiePair(s1.headers.get('set-cookie'))

    // N2: start a request to `/app/hang` (upstream never sends response headers), then abort from client
    const ac = new AbortController()
    const hanging = fetch(f.origin + '/app/hang', { headers: { cookie: c1 }, signal: ac.signal }).catch(() => undefined)
    await new Promise(resolve => setTimeout(resolve, 40))
    ac.abort()
    await hanging
    await new Promise(resolve => setTimeout(resolve, 40))

    // Because activeStreams was released on pre-header close, u2 can now evict u1 (maxInstances=1) instead of hitting 503.
    const s2 = await f.createSession(u2.accessToken, u2.refreshToken)
    expect(s2.status).toBe(200)
    const c2 = extractCookiePair(s2.headers.get('set-cookie'))

    // N3: bumping u2's token_version (e.g. password change / admin revoke) immediately invalidates c2.
    f.execSql(`UPDATE users SET token_version = token_version + 1 WHERE id = '${u2.userId}'`)
    const statusAfterBump = await fetch(f.origin + '/app/session/status', { headers: { cookie: c2 } })
    expect(statusAfterBump.status).toBe(401)
    expect(statusAfterBump.headers.get('x-dsh-hosted-auth')).toBe('required')

    const proxyAfterBump = await fetch(f.origin + '/app/', { headers: { cookie: c2 } })
    expect(proxyAfterBump.status).toBe(401)
    expect(proxyAfterBump.headers.get('x-dsh-hosted-auth')).toBe('required')
  })
})
