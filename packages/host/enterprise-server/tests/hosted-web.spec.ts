/** Integration and unit tests for per-user hosted `dsh web` session auth, isolation, HTTP/WS proxy, capacity, and lifecycle. */
import { ChildProcess } from 'node:child_process'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { connect as netConnect, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Duplex } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { applyEntryPatches } from '../../../../vendor/include/src/index.ts'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { WorkspaceCommands } from '../../../api/workspace-controller/src/commands.ts'
import { FsError } from '../../../fs/fs/src/index.ts'
import SandboxedFileSystem from '../../../fs/fs-sandbox/src/index.ts'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import * as yaml from 'js-yaml'
import { brandString } from '@deepseek-ai/dsh-brand'
import { assert, describe, expect, it, onTestFinished, vi } from 'vitest'
import { hashPassword } from '../src/crypto/password.ts'
import { openEnterpriseDb } from '../src/db/schema.ts'
import type { EnterpriseUserId } from '../src/types.ts'
import {
  authenticateHostedCookie,
  hostedWebRoutes,
  readCookieValue,
  stripAppMountPrefix,
  writeRawSocketHttpError,
} from '../src/http/hosted-web-routes.ts'
import {
  createDefaultHostedWebLauncher,
  exchangeInternalAuthCookie,
  writeEnterpriseCredentialSeed,
} from '../src/services/hosted-web-manager.ts'
import EnterpriseServer, {
  assertSafeHostedUserId,
  buildIsolatedChildEnv,
  HostedWebManager,
  InvalidHostedUserIdError,
  renderHostedWebPatchYaml,
  WorkspaceCapacityError,
  type HostedWebConfig,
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
  readonly receivedHttp: Array<{
    method: string
    url: string
    host: string | undefined
    origin: string | undefined
    cookie: string | undefined
    body: string
  }>
  readonly receivedWs: Array<{
    url: string
    host: string | undefined
    origin: string | undefined
    cookie: string | undefined
  }>
  readonly triggerExit: () => void
  stopped: boolean
}

function createStubLauncher(options: { startDelayMs?: number | undefined; failLaunch?: boolean | undefined } = {}): {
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
    if (options.failLaunch === true) {
      throw new Error(`simulated hosted web launch failure for ${context.userId}`)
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
    const exitListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = []
    const record: StubInstanceRecord = {
      userId: context.userId,
      port,
      launchToken,
      internalCookie,
      context,
      receivedHttp,
      receivedWs,
      triggerExit: () => {
        for (const listener of exitListeners) listener(null, 'SIGKILL')
      },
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
      onExit: (listener) => { exitListeners.push(listener) },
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
  sessionTtlSeconds?: number
  failLaunch?: boolean
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-hosted-web-'))
  const ctx = new Context()
  const stub = createStubLauncher({ startDelayMs: options.startDelayMs, failLaunch: options.failLaunch })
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
    db.prepare('UPDATE users SET role = \'user\', must_change_password = 0 WHERE username = \'u1\'').run()
    const row = db.prepare('SELECT id, company_id, department_id FROM users WHERE username = \'u1\'').get() as {
      id: string
      company_id: string
      department_id: string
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
      ...(options.sessionTtlSeconds === undefined ? {} : { sessionTtlSeconds: options.sessionTtlSeconds }),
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

  it('enforces same-origin WebSocket Origin on /app/api/remote.mux before instance startup', async () => {
    const f = await hostedFixture()
    const u1 = await f.loginUser('u1')
    const sessionRes = await f.createSession(u1.accessToken, u1.refreshToken)
    expect(sessionRes.status).toBe(200)
    const cookieHeader = extractCookiePair(sessionRes.headers.get('set-cookie'))
    expect(f.stub.records).toHaveLength(1)

    const missingOrigin = await rawUpgrade(f.port, '/app/api/remote.mux', { Cookie: cookieHeader })
    missingOrigin.socket.destroy()
    expect(missingOrigin.statusLine).toContain('403')

    const evilOrigin = await rawUpgrade(f.port, '/app/api/remote.mux', {
      Cookie: cookieHeader,
      Origin: 'https://evil.example',
    })
    evilOrigin.socket.destroy()
    expect(evilOrigin.statusLine).toContain('403')

    const nullOrigin = await rawUpgrade(f.port, '/app/api/remote.mux', { Cookie: cookieHeader, Origin: 'null' })
    nullOrigin.socket.destroy()
    expect(nullOrigin.statusLine).toContain('403')

    const publicOrigin = await rawUpgrade(f.port, '/app/api/remote.mux', {
      Cookie: cookieHeader,
      Origin: 'https://harness.jz',
    })
    expect(publicOrigin.statusLine).toContain('101')
    publicOrigin.socket.destroy()

    const directOrigin = await rawUpgrade(f.port, '/app/api/remote.mux', {
      Cookie: cookieHeader,
      Origin: f.origin,
    })
    expect(directOrigin.statusLine).toContain('101')
    directOrigin.socket.destroy()
  })

  it('revokes the hosted refresh-token chain when instance launch fails', async () => {
    const f = await hostedFixture({ failLaunch: true })
    const u1 = await f.loginUser('u1')
    const sessionRes = await f.createSession(u1.accessToken, u1.refreshToken)
    expect(sessionRes.status).toBe(503)
    expect(((await sessionRes.json()) as { error: { code: string } }).error.code).toBe('service_unavailable')

    const credsPath = join(f.root, 'users', u1.userId, 'home', '.credentials.yaml')
    const hostedRt = /refreshToken:\s*"([^"]+)"/u.exec(readFileSync(credsPath, 'utf8'))?.[1]
    expect(hostedRt).toBeDefined()
    const tokenHash = createHash('sha256').update(hostedRt ?? '').digest('hex')
    using db = new DatabaseSync(f.dbPath)
    const row = db.prepare('SELECT revoked_at FROM refresh_tokens WHERE token_hash = ?').get(tokenHash) as
      { revoked_at: number | null } | undefined
    expect(row).toBeDefined()
    expect(row?.revoked_at).not.toBeNull()
  })

  it('revokes the hosted refresh-token chain when the child process exits unexpectedly', async () => {
    const f = await hostedFixture()
    const u1 = await f.loginUser('u1')
    const sessionRes = await f.createSession(u1.accessToken, u1.refreshToken)
    expect(sessionRes.status).toBe(200)
    const credsPath = join(f.root, 'users', u1.userId, 'home', '.credentials.yaml')
    const hostedRt = /refreshToken:\s*"([^"]+)"/u.exec(readFileSync(credsPath, 'utf8'))?.[1]
    expect(hostedRt).toBeDefined()
    const tokenHash = createHash('sha256').update(hostedRt ?? '').digest('hex')
    using db = new DatabaseSync(f.dbPath)
    const before = db.prepare('SELECT revoked_at FROM refresh_tokens WHERE token_hash = ?').get(tokenHash) as
      { revoked_at: number | null } | undefined
    expect(before?.revoked_at).toBeNull()

    f.stub.records[0]?.triggerExit()
    const after = db.prepare('SELECT revoked_at FROM refresh_tokens WHERE token_hash = ?').get(tokenHash) as
      { revoked_at: number | null } | undefined
    expect(after?.revoked_at).not.toBeNull()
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
    f.execSql('UPDATE users SET status = \'disabled\' WHERE username = \'u_disabled\'')
    const disabledRes = await f.createSession(disabledLogin.accessToken, disabledLogin.refreshToken)
    expect(disabledRes.status).toBe(403)
    expect(((await disabledRes.json()) as { error: { code: string } }).error.code).toBe('account_disabled')

    // Expired access token -> 401 token_expired
    f.advance(901_000)
    const expiredRes = await f.createSession(u1.accessToken, u1.refreshToken)
    expect(expiredRes.status).toBe(401)
    expect(((await expiredRes.json()) as { error: { code: string } }).error.code).toBe('token_expired')
  })

  it('rejects a full access token and dsh_hosted_session cookie at 90 days across session and /app routes', async () => {
    const day = 86_400_000
    const f = await hostedFixture({ sessionTtlSeconds: 90 * 86_400 + 60 })
    f.execSql("UPDATE users SET created_at = 1763600000000, updated_at = 1763600000000, password_changed_at = 1763600000000 WHERE username = 'u1'")
    f.execSql("UPDATE settings SET value = '7776060' WHERE key = 'access_ttl_seconds'")
    const u1 = await f.loginUser('u1')
    const sessionRes = await f.createSession(u1.accessToken, u1.refreshToken)
    expect(sessionRes.status).toBe(200)
    const cookieHeader = extractCookiePair(sessionRes.headers.get('set-cookie'))
    f.advance(90 * day)

    const blockedSession = await f.createSession(u1.accessToken, u1.refreshToken)
    expect(blockedSession.status).toBe(403)
    expect(((await blockedSession.json()) as { error: { code: string } }).error.code).toBe('password_change_required')

    const blockedApp = await fetch(f.origin + '/app/', { headers: { cookie: cookieHeader } })
    expect(blockedApp.status).toBe(401)
    expect(blockedApp.headers.get('x-dsh-hosted-auth')).toBe('required')

    const blockedStatus = await fetch(f.origin + '/app/session/status', { headers: { cookie: cookieHeader } })
    expect(blockedStatus.status).toBe(401)
    expect(blockedStatus.headers.get('x-dsh-hosted-auth')).toBe('required')

    const wsRes = await rawUpgrade(f.port, '/app/api/remote.mux', { cookie: cookieHeader })
    wsRes.socket.destroy()
    expect(wsRes.statusLine).toContain('401')
    expect(wsRes.headersText.toLowerCase()).toContain('x-dsh-hosted-auth: required')
  })

  it('creates isolated per-user workspace, strips sensitive env, writes credentials seed without plaintext password, and proxies HTTP & WS', async () => {
    const originalBootstrapPw = process.env['DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD']
    const originalDbPath = process.env['DSH_ENTERPRISE_DB_PATH']
    const originalDownloadsDir = process.env['DSH_ENTERPRISE_DOWNLOADS_DIR']
    process.env['DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD'] = 'super-secret-admin-pw'
    process.env['DSH_ENTERPRISE_DB_PATH'] = '/secret/enterprise.sqlite'
    process.env['DSH_ENTERPRISE_DOWNLOADS_DIR'] = '/secret/downloads'
    onTestFinished(() => {
      if (originalBootstrapPw === undefined) delete process.env['DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD']
      else process.env['DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD'] = originalBootstrapPw
      if (originalDbPath === undefined) delete process.env['DSH_ENTERPRISE_DB_PATH']
      else process.env['DSH_ENTERPRISE_DB_PATH'] = originalDbPath
      if (originalDownloadsDir === undefined) delete process.env['DSH_ENTERPRISE_DOWNLOADS_DIR']
      else process.env['DSH_ENTERPRISE_DOWNLOADS_DIR'] = originalDownloadsDir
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
      'tool-pwsh',
      'tool-registry-ptc',
      'preset-chat',
      'entry-customization',
      'plugin-inventory',
      'open-in-app',
      'ui-open-in-app',
      'directory-picker',
    ]) {
      expect(patchYaml).toContain(`- id: ${id}\n  disabled: true`)
    }

    const enterpriseJson = JSON.parse(readFileSync(ws.enterpriseConfigPath, 'utf8')) as {
      schema: number
      authBase: string
      gatewayBase: string
      clientKey: string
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
    expect(rec.context.env['DSH_WORKSPACE_ROOT']).toBe(ws.workspaceDir)
    expect(rec.context.env['DSH_DESKTOP_ENTERPRISE_CONFIG']).toBe(ws.enterpriseConfigPath)
    expect(rec.context.args).toEqual([
      '--profile', 'web',
      '--patch', ws.hostedPatchPath,
      '--no-open',
      '--host', '127.0.0.1',
      '--port', '0',
    ])
    expect(rec.context.env['DSH_ENTERPRISE_BOOTSTRAP_ADMIN_PASSWORD']).toBeUndefined()
    expect(rec.context.env['DSH_ENTERPRISE_DB_PATH']).toBeUndefined()
    expect(rec.context.env['DSH_ENTERPRISE_DOWNLOADS_DIR']).toBeUndefined()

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
    const ws1 = await rawUpgrade(f.port, '/app/api/remote.mux', { Cookie: c1, Origin: 'https://harness.jz' })
    const ws2 = await rawUpgrade(f.port, '/app/api/remote.mux', { Cookie: c2, Origin: 'https://harness.jz' })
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
    const delRes = await fetch(f.origin + '/app/session', {
      method: 'DELETE',
      headers: { cookie: c1, origin: f.origin },
    })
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
    const logoutRes = await fetch(f.origin + '/app/session/logout', {
      method: 'POST',
      headers: { cookie: c2, origin: f.origin },
    })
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
        DSH_ENTERPRISE_DOWNLOADS_DIR: '/var/lib/dsh-enterprise/downloads',
        DSH_HOSTED_WEB_CLIENT_KEY: 'dsh_ck_secret',
        DSH_HOSTED_WEB_SESSION_SECRET: 'hmac-secret',
        HTTPS_PROXY: 'http://proxy.internal:8080',
        NO_PROXY: 'localhost,127.0.0.1',
        SSL_CERT_FILE: '/certs/system-ca.pem',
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
    expect(scrubbed['DSH_ENTERPRISE_DOWNLOADS_DIR']).toBeUndefined()
    expect(scrubbed['DSH_HOSTED_WEB_CLIENT_KEY']).toBeUndefined()
    expect(scrubbed['DSH_HOSTED_WEB_SESSION_SECRET']).toBeUndefined()
    expect(scrubbed['DSH_HOME']).toBe('/tmp/u1/home')
    expect(scrubbed['DSH_WORKSPACE_ROOT']).toBe('/tmp/u1/workspace')
    expect(scrubbed['DSH_DESKTOP_ENTERPRISE_CONFIG']).toBe('/tmp/u1/runtime/enterprise.json')
    expect(scrubbed['NODE_EXTRA_CA_CERTS']).toBe('/certs/ca.pem')
    expect(scrubbed['HTTPS_PROXY']).toBe('http://proxy.internal:8080')
    expect(scrubbed['NO_PROXY']).toBe('localhost,127.0.0.1')
    expect(scrubbed['SSL_CERT_FILE']).toBe('/certs/system-ca.pem')

    // Without an explicit override, the inherited CA bundle still reaches the child.
    const inherited = buildIsolatedChildEnv(
      { NODE_EXTRA_CA_CERTS: '/certs/inherited-ca.pem' },
      {
        userRootDir: '/tmp/u1',
        homeDir: '/tmp/u1/home',
        workspaceDir: '/tmp/u1/workspace',
        runtimeDir: '/tmp/u1/runtime',
        enterpriseConfigPath: '/tmp/u1/runtime/enterprise.json',
        hostedPatchPath: '/tmp/u1/runtime/hosted-web.patch.yml',
        credentialsPath: '/tmp/u1/home/.credentials.yaml',
      },
    )
    expect(inherited['NODE_EXTRA_CA_CERTS']).toBe('/certs/inherited-ca.pem')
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
      join(repoRoot, 'packages/bundle/web-app/cua.patch.yml'),
      join(repoRoot, 'packages/bundle/web-app/presets/standard.patch.yml'),
      join(repoRoot, 'packages/bundle/web-app/presets/chat.patch.yml'),
      join(repoRoot, 'packages/bundle/web-app/presets/ptc.patch.yml'),
      join(repoRoot, 'packages/bundle/web-app/presets/minimal.patch.yml'),
      join(repoRoot, 'packages/bundle/web-app/presets/cordis.patch.yml'),
    ]

    let entries: Parameters<typeof applyEntryPatches>[0] = []
    const warnings: string[] = []
    const collectWarn = (message: string): void => { warnings.push(message) }
    for (const file of patchFiles) {
      entries = applyEntryPatches(entries, loadPatch(readFileSync(file, 'utf8')), collectWarn).data
    }
    entries = applyEntryPatches(entries, loadPatch(renderHostedWebPatchYaml()), collectWarn).data
    expect(warnings, `expected zero patch warnings, got: ${warnings.join('; ')}`).toEqual([])

    const byId = new Map(entries.map(entry => [entry.id, entry]))
    expect(byId.get('authentication-token')?.disabled, 'authentication-token must stay enabled').not.toBe(true)

    const forbiddenTopLevelIds = [
      'preset-chat', 'preset-ptc', 'preset-minimal', 'preset-cordis', 'ptc-runtime', 'workflow-ptc', 'tool-workflow', 'tool-registry-ptc',
      'cordis-host-runner', 'cordis-client-runner', 'ui-cordis', 'entry-customization', 'plugin-inventory',
      'plugin-manager', 'ui-plugin-manager', 'tool-plugin-manager', 'config-editor', 'hmr',
      'directory-picker', 'ui-directory-picker-browse', 'ui-directory-picker-native', 'open-in-app', 'ui-open-in-app',
      'terminal-controller', 'ui-sidebar-terminal', 'bash-sandbox', 'pwsh-sandbox', 'tool-bash', 'tool-pwsh', 'tool-jobs',
      'ui-settings-shell', 'shared-texture', 'ui-cua', 'cua-runtime',
      'remote-connection', 'device-hub', 'ui-device-info', 'mcp-manager', 'mcp-account', 'office-kit', 'skill-office',
      'workspace-dependencies', 'harness-dev-context', 'workspace-changes', 'session-log-download', 'ui-settings-session-log',
      'tool-session-control', 'agent-team', 'tool-agent-team', 'ui-agent-team', 'script-realm', 'script-realm-iframe',
      'deepseek-auth', 'deepseek-account', 'cli-account', 'deepseek-chat-import', 'ui-account-notifications', 'ui-connector-account',
      'llm-deepseek', 'llm-deepseek-account', 'deepseek-llm-api-extensions', 'web', 'web-fetch-http', 'web-search-deepseek',
      'web-deepseek-api', 'ui-settings-web-search', 'plugin-package-inventory-deepseek', 'upstream-skills', 'otel',
      'session-log-deepseek', 'session-telemetry-otel', 'desktop-product-telemetry', 'product-analytics',
      'message-feedback', 'ui-message-feedback', 'command-feedback', 'action-cards', 'client-ui-action-cards',
      'creation-recommendations', 'client-ui-creation-recommendations', 'plugin-recommendations', 'client-ui-plugin-recommendations',
    ]
    for (const id of forbiddenTopLevelIds) {
      const entry = byId.get(id)
      if (entry !== undefined) {
        expect(entry.disabled, `expected ${id} to be disabled`).toBe(true)
      }
    }

    const identityEnterprise = byId.get('identity-enterprise')
    expect(identityEnterprise?.config).toMatchObject({ persistSession: true })
    const renderedPatch = renderHostedWebPatchYaml()
    expect(renderedPatch).toContain('          fetch: false')
    expect(renderedPatch).toContain('          search: false')
    expect(renderedPatch).not.toContain('fetch: true')
    for (const invalidId of ['tool-executor-ptc', 'tool-bash-persistent', 'persistent-bash', 'tool-pwsh-persistent', 'persistent-pwsh', 'tool-document', 'tool-cordis']) {
      expect(renderedPatch).not.toContain(`- id: ${invalidId}\n`)
    }
    expect(renderedPatch).toContain(
      'prefix: "你是“机载Harness办公助手”，面向企业研发与办公场景的智能助手。你的思考内容（内部推理过程）与最终输出内容都必须使用简体中文。"',
    )

    const activePresets = entries.filter(entry => entry.id.startsWith('preset-') && entry.disabled !== true)
    expect(activePresets.map(entry => entry.id)).toEqual(['preset-standard'])
    const standardPreset = activePresets[0]!
    const plugins = (standardPreset.config as { plugins?: unknown[] })?.plugins ?? []
    const personaPlugin = plugins.find(item => typeof item === 'object' && item !== null && (item as { id?: string }).id === 'persona') as
      { config?: { prefix?: string } } | undefined
    expect(personaPlugin?.config?.prefix).toBe(
      '你是“机载Harness办公助手”，面向企业研发与办公场景的智能助手。你的思考内容（内部推理过程）与最终输出内容都必须使用简体中文。',
    )
    const collectNested = (
      items: unknown[],
    ): Array<{ id: string | undefined; name: string | undefined; config?: unknown; isolate?: unknown }> => {
      const out: Array<{ id: string | undefined; name: string | undefined; config?: unknown; isolate?: unknown }> = []
      for (const item of items) {
        if (typeof item !== 'object' || item === null) continue
        const row = item as { id?: string; name?: string; config?: unknown; isolate?: unknown }
        out.push({ id: row.id, name: row.name, config: row.config, isolate: row.isolate })
        if (Array.isArray(row.config)) out.push(...collectNested(row.config))
      }
      return out
    }
    const allStandardPlugins = collectNested(plugins)
    const forbiddenIds = new Set([
      ...forbiddenTopLevelIds,
      'persistent-bash', 'persistent-pwsh', 'tool-bash-persistent', 'tool-pwsh-persistent',
      'tool-executor-ptc', 'tool-document', 'tool-cordis', 'tool-plugin-market',
    ])
    for (const preset of activePresets) {
      const presetPlugins = collectNested((preset.config as { plugins?: unknown[] })?.plugins ?? [])
      for (const item of presetPlugins) {
        expect(forbiddenIds.has(item.id ?? ''), `forbidden preset plugin remained in ${preset.id}: ${String(item.id)}`).toBe(false)
        expect(item.name ?? '').not.toMatch(/tool-bash|tool-pwsh|workflow-ptc|tool-executor-ptc|tool-cordis|tool-document|plugin-manager|plugin-market/u)
      }
    }
    const planMode = allStandardPlugins.find(item => item.id === 'plan-mode')
    expect((planMode?.config as { section?: string } | undefined)?.section).toContain('You are in plan mode.')
    const delegation = allStandardPlugins.find(item => item.id === 'delegation')
    expect(delegation?.isolate).toEqual({ workflowEngine: true })
    const subagentControl = allStandardPlugins.find(item => item.id === 'tool-subagent-control')
    expect(subagentControl?.config).toEqual({ interrupt: false })
    const toolFs = allStandardPlugins.find(item => item.id === 'tool-fs')
    expect(toolFs?.config).toEqual({ applyPatch: false })
    const toolWeb = allStandardPlugins.find(item => item.id === 'tool-web')
    expect(toolWeb?.config).toMatchObject({ fetch: false, search: false })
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
    const escapeLink = join(user1Ws, 'escape')
    symlinkSync(user2Ws, escapeLink, process.platform === 'win32' ? 'junction' : 'dir')

    process.env['DSH_WORKSPACE_ROOT'] = user1Ws

    // 1. SandboxedFileSystem read/list/stat/write fence, including danger-full-access callers
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    ctx.provide('sandboxPolicy', {
      defaultMode: 'danger-full-access',
      resolve: () => ({ mode: 'danger-full-access', workspaceRoot: user1Ws }),
    } as never)
    await ctx.plugin(SandboxedFileSystem, { cwd: user1Ws })

    const insideTarget = await ctx.fs.resolve(allowedFile)
    expect(await ctx.fs.readText(insideTarget)).toBe('hello-user1')
    const insideDir = await ctx.fs.resolve(user1Ws)
    expect((await ctx.fs.listDir(insideDir)).map(e => e.name)).toContain('notes.txt')

    const otherTarget = await ctx.fs.resolve(otherUserFile)
    const linkedTarget = await ctx.fs.resolve(join(escapeLink, 'secret.txt'))
    const dangerPolicy = { mode: 'danger-full-access' as const, workspaceRoot: user1Ws }
    for (const target of [otherTarget, linkedTarget]) {
      await expect(ctx.fs.readText(target)).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
      await expect(ctx.fs.stat(target)).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
      await expect(ctx.fs.readBytes(target, undefined, 1024)).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
      await expect(ctx.fs.writeText(target, 'pwn', undefined, undefined, dangerPolicy)).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    }
    await expect(ctx.fs.lstat(otherUserFile)).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    await expect(ctx.fs.listDir(await ctx.fs.resolve(user2Ws))).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    await expect(ctx.fs.readText(await ctx.fs.resolve(join(user1Ws, '..', '..', 'u2', 'workspace', 'secret.txt'))))
      .rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })

    const dbTarget = await ctx.fs.resolve(dbFile)
    await expect(ctx.fs.readText(dbTarget)).rejects.toBeInstanceOf(FsError)
    await expect(ctx.fs.writeText(dbTarget, 'pwn')).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    expect(readFileSync(allowedFile, 'utf8')).toBe('hello-user1')
    expect(readFileSync(otherUserFile, 'utf8')).toBe('top-secret-user2')

    // 2. WorkspaceCommands.create fence
    const registered: string[] = []
    const fakeWsCtx = new Context()
    onTestFinished(async () => { await fakeWsCtx.fiber.dispose() })
    fakeWsCtx.provide('workspaceRegistry', {
      resolveByPath: async () => undefined,
      create: async (p: string) => {
        registered.push(p)
        return {
          id: 'ws_1', path: p, title: 'workspace', createdAt: START, updatedAt: START,
          sessionIds: [], pinnedSessionIds: [], archivedSessionIds: [],
        }
      },
    } as never)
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
    const delRes = await fetch(f.origin + '/app/session', {
      method: 'DELETE',
      headers: { cookie: c1, origin: f.origin },
    })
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

class CaptureSocket extends Duplex {
  readonly writes: Buffer[] = []
  override _read(): void {}
  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.writes.push(Buffer.from(chunk))
    callback()
  }
  text(): string {
    return Buffer.concat(this.writes).toString('utf8')
  }
}

async function startMiniHostedServer(
  db: unknown,
  manager: HostedWebManager | Record<string, unknown>,
  logger?: { warn: (...args: unknown[]) => void },
  clock: () => number = () => START,
): Promise<{
  origin: string
  bundle: ReturnType<typeof hostedWebRoutes>
  close: () => Promise<void>
}> {
  const bundle = hostedWebRoutes(db as never, manager as never, 2048, clock, logger)
  const server = createServer((req, res) => {
    const pathname = new URL(req.url as string, 'http://x').pathname
    const route = pathname === '/app' ? bundle.httpRoutes[0] : bundle.httpRoutes[1]
    void route!.handler(req, res)
  })
  await new Promise<void>((resolveListen) => { server.listen(0, '127.0.0.1', resolveListen) })
  const address = server.address() as AddressInfo
  return {
    origin: `http://127.0.0.1:${String(address.port)}`,
    bundle,
    close: () => new Promise<void>((resolveClose) => {
      server.close(() => { resolveClose() })
      server.closeAllConnections()
    }),
  }
}

async function getUnusedPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolveListen) => { server.listen(0, '127.0.0.1', resolveListen) })
  const port = (server.address() as AddressInfo).port
  await new Promise<void>((resolveClose) => {
    server.close(() => { resolveClose() })
    server.closeAllConnections()
  })
  return port
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolveDelay => setTimeout(resolveDelay, 10))
  }
  throw new Error('Timed out waiting for condition')
}

describe('Hosted web route helpers and error branches', () => {
  it('covers cookie parsing, app mount stripping, and raw socket error writes', () => {
    expect(readCookieValue(undefined, 'a')).toBeUndefined()
    expect(readCookieValue('', 'a')).toBeUndefined()
    expect(readCookieValue('a=1; broken; b= 2 ; a=3', 'a')).toBe('1')
    expect(readCookieValue('x=y; z', 'a')).toBeUndefined()
    expect(readCookieValue('a=  spaced  ', 'a')).toBe('spaced')

    expect(stripAppMountPrefix(undefined)).toBe('/')
    expect(stripAppMountPrefix('/app')).toBe('/')
    expect(stripAppMountPrefix('/app/api/x?q=1')).toBe('/api/x?q=1')
    expect(stripAppMountPrefix('/app/')).toBe('/')
    expect(stripAppMountPrefix('/other')).toBe('/other')
    expect(stripAppMountPrefix('noslash')).toBe('/noslash')

    const destroyedSocket = { destroyed: true, writable: true, end: vi.fn() }
    writeRawSocketHttpError(destroyedSocket as never, 400, 'Bad Request')
    expect(destroyedSocket.end).not.toHaveBeenCalled()

    const unwritableSocket = { destroyed: false, writable: false, end: vi.fn() }
    writeRawSocketHttpError(unwritableSocket as never, 400, 'Bad Request')
    expect(unwritableSocket.end).not.toHaveBeenCalled()

    const socket = new CaptureSocket()
    writeRawSocketHttpError(socket, 403, 'Forbidden', { 'X-Custom': '1' })
    expect(socket.text()).toContain('HTTP/1.1 403 Forbidden')
    expect(socket.text()).toContain('X-Custom: 1')
  })

  it('authenticates hosted cookies against account status, token version, and password age', async () => {
    const f = await hostedFixture()
    const u1 = f.users['u1']!
    const db = new DatabaseSync(f.dbPath)
    const manager = new HostedWebManager(db, {
      dataDir: f.root,
      gatewayBaseUrl: 'https://harness.jz',
    }, f.root, () => START)
    onTestFinished(async () => {
      await manager.close()
      db.close()
    })

    const headersNoCookie = {}
    expect(authenticateHostedCookie(db, manager, headersNoCookie, START)).toBeUndefined()
    const nonStringHeaders = {}
    Reflect.set(nonStringHeaders, 'cookie', ['dsh_hosted_session=x'])
    expect(authenticateHostedCookie(db, manager, nonStringHeaders, START)).toBeUndefined()
    expect(authenticateHostedCookie(db, manager, { cookie: 'dsh_hosted_session=bad.token' }, START)).toBeUndefined()

    const issued = manager.issueSessionToken(u1.id as never, 0)
    const headers = { cookie: `dsh_hosted_session=${issued.token}` }
    expect(authenticateHostedCookie(db, manager, headers, START)?.userId).toBe(u1.id)

    const unknownIssued = manager.issueSessionToken(`usr_${'a'.repeat(32)}` as never, 0)
    expect(authenticateHostedCookie(db, manager, { cookie: `dsh_hosted_session=${unknownIssued.token}` }, START)).toBeUndefined()

    f.execSql(`UPDATE users SET token_version = 1 WHERE id = '${u1.id}'`)
    expect(authenticateHostedCookie(db, manager, headers, START)).toBeUndefined()
    f.execSql(`UPDATE users SET token_version = 0 WHERE id = '${u1.id}'`)

    f.execSql(`UPDATE users SET status = 'disabled' WHERE id = '${u1.id}'`)
    expect(authenticateHostedCookie(db, manager, headers, START)).toBeUndefined()
    f.execSql(`UPDATE users SET status = 'active' WHERE id = '${u1.id}'`)

    f.execSql(`UPDATE users SET created_at = ${START}, updated_at = ${START}, password_changed_at = ${START} WHERE id = '${u1.id}'`)
    expect(authenticateHostedCookie(db, manager, headers, START + 91 * 86_400_000)).toBeUndefined()
  })

  it('validates hosted route methods, bodies, and default refresh TTL', async () => {
    const f = await hostedFixture()
    const u1 = await f.loginUser('u1')
    const authHeaders = {
      authorization: `Bearer ${u1.accessToken}`,
      'x-dsh-client-key': f.clientKey,
      'content-type': 'application/json',
    }
    const badJson = await fetch(f.origin + '/app/session', {
      method: 'POST',
      headers: authHeaders,
      body: 'not-json',
    })
    expect(badJson.status).toBe(400)

    const putApp = await fetch(f.origin + '/app', { method: 'PUT' })
    expect(putApp.status).toBe(405)
    expect(putApp.headers.get('allow')).toBe('GET, HEAD')

    const patchSession = await fetch(f.origin + '/app/session', { method: 'PATCH' })
    expect(patchSession.status).toBe(405)
    expect(patchSession.headers.get('allow')).toBe('POST, DELETE')

    const getLogout = await fetch(f.origin + '/app/session/logout', { method: 'GET' })
    expect(getLogout.status).toBe(405)
    expect(getLogout.headers.get('allow')).toBe('POST')

    const postStatus = await fetch(f.origin + '/app/session/status', { method: 'POST' })
    expect(postStatus.status).toBe(405)
    expect(postStatus.headers.get('allow')).toBe('GET')

    const deleteNoCookie = await fetch(f.origin + '/app/session', {
      method: 'DELETE',
      headers: { origin: f.origin },
    })
    expect(deleteNoCookie.status).toBe(200)

    const crossSiteLogout = await fetch(f.origin + '/app/session/logout', {
      method: 'POST',
      headers: { origin: 'https://evil.example' },
    })
    expect(crossSiteLogout.status).toBe(403)

    const missingOriginLogout = await fetch(f.origin + '/app/session/logout', { method: 'POST' })
    expect(missingOriginLogout.status).toBe(403)

    const crossSiteProxyPost = await fetch(f.origin + '/app/api/echo', {
      method: 'POST',
      headers: { origin: 'https://evil.example' },
    })
    expect(crossSiteProxyPost.status).toBe(403)

    const missingOriginProxyPost = await fetch(f.origin + '/app/api/echo', { method: 'POST' })
    expect(missingOriginProxyPost.status).toBe(403)

    const sameSiteFetchLogout = await fetch(f.origin + '/app/session/logout', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin' },
    })
    expect(sameSiteFetchLogout.status).toBe(200)

    const sameOriginRefererDelete = await fetch(f.origin + '/app/session', {
      method: 'DELETE',
      headers: { referer: `${f.origin}/app/` },
    })
    expect(sameOriginRefererDelete.status).toBe(200)

    const u2 = await f.loginUser('u2')
    const created = await f.createSession(u2.accessToken, u2.refreshToken)
    expect(created.status).toBe(200)
  })

  it('covers hosted status fallback, missing profile, proxy/upgrade ensure errors, and upstream failures', async () => {
    const f = await hostedFixture()
    const alice = f.users['u1']!
    const db = new DatabaseSync(f.dbPath)
    const logs: unknown[][] = []
    const claims = {
      userId: alice.id,
      sessionId: 'sid-1',
      tokenVersion: 0,
      issuedAt: START,
      expiresAt: START + 100_000,
    }
    const closedPort = await getUnusedPort()
    let ensureImpl: () => Promise<unknown> = async () => { throw new WorkspaceCapacityError(1) }
    const handleFor = (port: number): Record<string, unknown> => ({
      userId: alice.id,
      port,
      internalCookie: 'dsh-auth-x=1',
      workspace: {},
      touch: () => {},
      acquireStream: () => () => {},
    })
    const manager = {
      gatewayBaseUrl: 'https://harness.jz',
      verifySessionToken: (token: unknown) => (token === 'valid-cookie' ? claims : undefined),
      ensureInstance: () => ensureImpl(),
      getInstanceState: () => undefined,
      issueSessionToken: () => ({ token: 'issued', sessionId: 'sid', expiresAt: START + 1_000, maxAgeSeconds: 100 }),
      formatSessionCookie: (token: string, maxAge: number) => `dsh_hosted_session=${token}; Path=/app; Max-Age=${maxAge}`,
      formatClearSessionCookie: () => 'dsh_hosted_session=; Max-Age=0',
      revokeSession: () => {},
      terminateUser: async () => {},
    }
    const mini = await startMiniHostedServer(db, manager, {
      warn: (...args: unknown[]) => { logs.push(args) },
    })
    onTestFinished(async () => {
      await mini.close()
      db.close()
    })
    const cookieHeader = 'dsh_hosted_session=valid-cookie'

    const statusRes = await fetch(mini.origin + '/app/session/status', { headers: { cookie: cookieHeader } })
    expect(statusRes.status).toBe(200)
    expect(((await statusRes.json()) as { instanceState: string }).instanceState).toBe('starting')

    const capacityRes = await fetch(mini.origin + '/app/api/echo', { headers: { cookie: cookieHeader } })
    expect(capacityRes.status).toBe(503)
    expect(((await capacityRes.json()) as { error: { code: string } }).error.code).toBe('workspace_capacity_reached')

    ensureImpl = async () => { throw new Error('ensure failed') }
    const genericRes = await fetch(mini.origin + '/app/api/echo', { headers: { cookie: cookieHeader } })
    expect(genericRes.status).toBe(503)
    expect(((await genericRes.json()) as { error: { code: string } }).error.code).toBe('service_unavailable')
    expect(logs.some(args => args[0] === 'Failed to ensure hosted web workspace for HTTP proxy')).toBe(true)

    ensureImpl = async () => { throw new WorkspaceCapacityError(1) }
    const capSocket = new CaptureSocket()
    const upgradeReq = {
      method: 'GET',
      url: '/app/api/remote.mux',
      headers: { cookie: cookieHeader, host: '127.0.0.1', origin: 'https://harness.jz' },
      socket: capSocket,
    }
    await mini.bundle.upgradeRoute.handler(upgradeReq as never, capSocket, Buffer.alloc(0))
    expect(capSocket.text()).toContain('503 Service Unavailable')

    ensureImpl = async () => { throw new Error('upgrade ensure failed') }
    const errSocket = new CaptureSocket()
    const upgradeErrReq = {
      method: 'GET',
      url: '/app/api/remote.mux',
      headers: { cookie: cookieHeader, host: '127.0.0.1', origin: 'https://harness.jz' },
      socket: errSocket,
    }
    await mini.bundle.upgradeRoute.handler(upgradeErrReq as never, errSocket, Buffer.alloc(0))
    expect(errSocket.text()).toContain('503 Service Unavailable')
    expect(logs.some(args => args[0] === 'Failed to ensure hosted web workspace for WS upgrade')).toBe(true)

    ensureImpl = async () => handleFor(closedPort)
    const closedProxy = await fetch(mini.origin + '/app/api/echo', { headers: { cookie: cookieHeader } })
    expect(closedProxy.status).toBe(502)
    expect(((await closedProxy.json()) as { error: { code: string } }).error.code).toBe('upstream_error')
    expect(logs.some(args => args[0] === 'Hosted web upstream request error')).toBe(true)

    const upstream = createServer((req, res) => {
      req.resume()
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.write('partial')
      setTimeout(() => { res.socket?.destroy() }, 10)
    })
    await new Promise<void>((resolveListen) => { upstream.listen(0, '127.0.0.1', resolveListen) })
    const upstreamPort = (upstream.address() as AddressInfo).port
    onTestFinished(async () => {
      await new Promise<void>((resolveClose) => {
        upstream.close(() => { resolveClose() })
        upstream.closeAllConnections()
      })
    })
    ensureImpl = async () => handleFor(upstreamPort)
    const partialResponse = await fetch(mini.origin + '/app/api/echo', { headers: { cookie: cookieHeader } })
    expect(partialResponse.status).toBe(200)
    await expect(partialResponse.text()).rejects.toThrow()
    await waitUntil(() => logs.some(args => args[0] === 'Hosted web upstream response stream error'))
  })

  it('covers proxied header sanitization, request aborts, and websocket proxy head/error handling', async () => {
    const f = await hostedFixture()
    const u1 = await f.loginUser('u1')
    const alice = f.users['u1']!
    const db = new DatabaseSync(f.dbPath)
    const logs: unknown[][] = []
    const claims = {
      userId: alice.id,
      sessionId: 'sid-2',
      tokenVersion: 0,
      issuedAt: START,
      expiresAt: START + 100_000,
    }
    const captured: Array<Record<string, unknown>> = []
    const echoServer = createServer((req, res) => {
      captured.push(req.headers)
      req.resume()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
    })
    await new Promise<void>((resolveListen) => { echoServer.listen(0, '127.0.0.1', resolveListen) })
    const echoPort = (echoServer.address() as AddressInfo).port
    onTestFinished(async () => {
      await new Promise<void>((resolveClose) => {
        echoServer.close(() => { resolveClose() })
        echoServer.closeAllConnections()
      })
    })
    let ensureImpl: () => Promise<unknown> = async () => ({
      userId: alice.id,
      port: echoPort,
      internalCookie: 'dsh-auth-x=1',
      workspace: {},
      touch: () => {},
      acquireStream: () => () => {},
    })
    const manager = {
      gatewayBaseUrl: 'https://harness.jz',
      verifySessionToken: (token: unknown) => (token === 'valid-cookie' ? claims : undefined),
      ensureInstance: () => ensureImpl(),
      getInstanceState: () => 'running',
      issueSessionToken: () => ({ token: 'issued', sessionId: 'sid', expiresAt: START + 1_000, maxAgeSeconds: 100 }),
      formatSessionCookie: (token: string, maxAge: number) => `dsh_hosted_session=${token}; Path=/app; Max-Age=${maxAge}`,
      formatClearSessionCookie: () => 'dsh_hosted_session=; Max-Age=0',
      revokeSession: () => {},
      terminateUser: async () => {},
    }
    const mini = await startMiniHostedServer(db, manager, {
      warn: (...args: unknown[]) => { logs.push(args) },
    })
    onTestFinished(async () => {
      await mini.close()
      db.close()
    })
    const port = Number(new URL(mini.origin).port)
    const cookieHeader = 'dsh_hosted_session=valid-cookie'

    const sendRaw = async (requestText: string): Promise<import('node:net').Socket> => {
      const socket = netConnect({ host: '127.0.0.1', port })
      socket.on('error', () => {})
      await new Promise<void>((resolveConnect) => { socket.once('connect', resolveConnect) })
      socket.write(requestText)
      return socket
    }

    const raw1 = await sendRaw([
      'GET /app/api/echo HTTP/1.1',
      `Host: 127.0.0.1:${String(port)}`,
      `Cookie: ${cookieHeader}`,
      'Referer: https://example.invalid/',
      'X-Keep: keep-me',
      '', '',
    ].join('\r\n'))
    await waitUntil(() => captured.length === 1)
    expect(captured[0]?.['x-keep']).toBe('keep-me')
    expect(captured[0]?.['referer']).toBeUndefined()
    raw1.destroy()

    const raw2 = await sendRaw([
      'GET /app/api/echo HTTP/1.1',
      `Host: 127.0.0.1:${String(port)}`,
      `Cookie: ${cookieHeader}`,
      'Connection: keep-alive, , X-Drop',
      'X-Drop: drop-me',
      'X-Keep: yes',
      '', '',
    ].join('\r\n'))
    await waitUntil(() => captured.length === 2)
    expect(captured[1]?.['x-drop']).toBeUndefined()
    expect(captured[1]?.['x-keep']).toBe('yes')
    raw2.destroy()

    let upstreamReqClosed = false
    const hangServer = createServer((req) => {
      req.on('close', () => { upstreamReqClosed = true })
      req.resume()
    })
    await new Promise<void>((resolveListen) => { hangServer.listen(0, '127.0.0.1', resolveListen) })
    const hangPort = (hangServer.address() as AddressInfo).port
    onTestFinished(async () => {
      await new Promise<void>((resolveClose) => {
        hangServer.close(() => { resolveClose() })
        hangServer.closeAllConnections()
      })
    })
    ensureImpl = async () => ({
      userId: alice.id,
      port: hangPort,
      internalCookie: 'dsh-auth-x=1',
      workspace: {},
      touch: () => {},
      acquireStream: () => () => {},
    })
    const rawAbort = await sendRaw([
      'POST /app/api/echo HTTP/1.1',
      `Host: 127.0.0.1:${String(port)}`,
      `Cookie: ${cookieHeader}`,
      'Content-Type: text/plain',
      'Content-Length: 100',
      '', 'partial-body',
    ].join('\r\n'))
    await waitUntil(() => upstreamReqClosed, 3_000).catch(() => undefined)
    rawAbort.destroy()
    await new Promise(resolveDelay => setTimeout(resolveDelay, 30))

    const session = await f.createSession(u1.accessToken, u1.refreshToken)
    expect(session.status).toBe(200)
    const stubRecord = f.stub.records.find(record => record.userId === alice.id)
    assert(stubRecord !== undefined, 'Expected hosted stub instance')
    ensureImpl = async () => ({
      userId: alice.id,
      port: stubRecord.port,
      internalCookie: stubRecord.internalCookie,
      workspace: {},
      touch: () => {},
      acquireStream: () => () => {},
    })
    const wsClient = new CaptureSocket()
    const wsRawHeaders = [
      'Host', '127.0.0.1',
      'Cookie', cookieHeader,
      'Origin', 'https://harness.jz',
      'Upgrade', 'websocket',
      'Connection', 'Upgrade',
      'Sec-WebSocket-Key', 'dGhlIHNhbXBsZSBub25jZQ==',
      'Sec-WebSocket-Version', '13',
    ]
    const wsReq = {
      method: 'GET',
      url: '/app/api/remote.mux',
      headers: {
        cookie: cookieHeader,
        host: '127.0.0.1',
        origin: 'https://harness.jz',
      },
      rawHeaders: wsRawHeaders,
      socket: wsClient,
    }
    await mini.bundle.upgradeRoute.handler(wsReq as never, wsClient, Buffer.from('head-bytes'))
    await waitUntil(() => stubRecord.receivedWs.length >= 1)
    wsClient.emit('error', new Error('client-ws-error'))

    const closedPort = await getUnusedPort()
    ensureImpl = async () => ({
      userId: alice.id,
      port: closedPort,
      internalCookie: 'dsh-auth-x=1',
      workspace: {},
      touch: () => {},
      acquireStream: () => () => {},
    })
    const wsErrClient = new CaptureSocket()
    const wsErrReq = { ...wsReq, socket: wsErrClient }
    await mini.bundle.upgradeRoute.handler(wsErrReq as never, wsErrClient, Buffer.alloc(0))
    await waitUntil(() => wsErrClient.text().includes('502 Bad Gateway'))
    expect(logs.some(args => args[0] === 'Hosted web WS upstream socket error')).toBe(true)
  })
})

describe('Hosted web route wrapped-db and upstream error branches', () => {
  it('rejects a missing hosted profile and falls back to the default refresh TTL', async () => {
    const f = await hostedFixture()
    const u1 = await f.loginUser('u1')
    const alice = f.users['u1']!
    const db = new DatabaseSync(f.dbPath)
    const claims = {
      userId: alice.id,
      sessionId: 'sid-wrap',
      tokenVersion: 0,
      issuedAt: START,
      expiresAt: START + 100_000,
    }
    const manager = {
      gatewayBaseUrl: 'https://harness.jz',
      verifySessionToken: () => claims,
      ensureInstance: async () => ({
        userId: alice.id,
        port: 1,
        internalCookie: 'dsh-auth-x=1',
        workspace: {},
        touch: () => {},
        acquireStream: () => () => {},
      }),
      getInstanceState: () => 'running',
      issueSessionToken: () => ({ token: 'issued', sessionId: 'sid', expiresAt: START + 1_000, maxAgeSeconds: 100 }),
      formatSessionCookie: (token: string, maxAge: number) => `dsh_hosted_session=${token}; Path=/app; Max-Age=${maxAge}`,
      formatClearSessionCookie: () => 'dsh_hosted_session=; Max-Age=0',
      revokeSession: () => {},
      terminateUser: async () => {},
    }
    const wrapped = (options: { hideProfile?: boolean; badRefreshTtl?: boolean }): Record<string, unknown> => ({
      prepare(sql: string) {
        if (options.hideProfile === true && sql.includes('display_name AS displayName') && sql.includes('employee_no AS employeeNo')) {
          return { get: () => undefined }
        }
        if (options.badRefreshTtl === true && sql === 'SELECT value FROM settings WHERE key = ?') {
          return {
            get: (key: string) => (key === 'refresh_ttl_seconds' ? { value: 'abc' } : db.prepare(sql).get(key)),
          }
        }
        return db.prepare(sql)
      },
    })
    const headers = {
      authorization: `Bearer ${u1.accessToken}`,
      'x-dsh-client-key': f.clientKey,
      'content-type': 'application/json',
    }
    const missingProfile = await startMiniHostedServer(wrapped({ hideProfile: true }), manager)
    onTestFinished(async () => { await missingProfile.close() })
    const missingRes = await fetch(missingProfile.origin + '/app/session', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    })
    expect(missingRes.status).toBe(401)

    const badTtl = await startMiniHostedServer(wrapped({ badRefreshTtl: true }), manager)
    onTestFinished(async () => { await badTtl.close() })
    const ttlRes = await fetch(badTtl.origin + '/app/session', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    })
    expect(ttlRes.status).toBe(200)
    db.close()
  })

  it('covers upstream request errors after response headers are sent', async () => {
    const f = await hostedFixture()
    const alice = f.users['u1']!
    const db = new DatabaseSync(f.dbPath)
    const logs: unknown[][] = []
    const dropServer = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.write('partial')
      setTimeout(() => { req.socket.destroy() }, 20)
    })
    await new Promise<void>((resolveListen) => { dropServer.listen(0, '127.0.0.1', resolveListen) })
    const dropPort = (dropServer.address() as AddressInfo).port
    onTestFinished(async () => {
      await new Promise<void>((resolveClose) => {
        dropServer.close(() => { resolveClose() })
        dropServer.closeAllConnections()
      })
    })
    const claims = {
      userId: alice.id,
      sessionId: 'sid-drop',
      tokenVersion: 0,
      issuedAt: START,
      expiresAt: START + 100_000,
    }
    const manager = {
      gatewayBaseUrl: 'https://harness.jz',
      verifySessionToken: (token: unknown) => (token === 'valid-cookie' ? claims : undefined),
      ensureInstance: async () => ({
        userId: alice.id,
        port: dropPort,
        internalCookie: 'dsh-auth-x=1',
        workspace: {},
        touch: () => {},
        acquireStream: () => () => {},
      }),
      getInstanceState: () => 'running',
      issueSessionToken: () => ({ token: 'issued', sessionId: 'sid', expiresAt: START + 1_000, maxAgeSeconds: 100 }),
      formatSessionCookie: (token: string, maxAge: number) => `dsh_hosted_session=${token}; Path=/app; Max-Age=${maxAge}`,
      formatClearSessionCookie: () => 'dsh_hosted_session=; Max-Age=0',
      revokeSession: () => {},
      terminateUser: async () => {},
    }
    const mini = await startMiniHostedServer(db, manager, {
      warn: (...args: unknown[]) => { logs.push(args) },
    })
    onTestFinished(async () => {
      await mini.close()
      db.close()
    })
    const port = Number(new URL(mini.origin).port)
    const socket = netConnect({ host: '127.0.0.1', port })
    socket.on('error', () => {})
    await new Promise<void>((resolveConnect) => { socket.once('connect', resolveConnect) })
    socket.write([
      'POST /app/api/echo HTTP/1.1',
      `Host: 127.0.0.1:${String(port)}`,
      `Origin: ${mini.origin}`,
      'Cookie: dsh_hosted_session=valid-cookie',
      'Content-Type: text/plain',
      'Content-Length: 1000',
      '', 'partial-request-body',
    ].join('\r\n'))
    await waitUntil(() => logs.some(args => args[0] === 'Hosted web upstream response stream error'), 3_000)
    socket.destroy()
  })
})

async function createManagerHarness(options: {
  config?: Partial<HostedWebConfig>
  launcher?: HostedWebLauncher
  clock?: () => number
  logger?: { info?: (...args: unknown[]) => void; warn: (...args: unknown[]) => void }
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-manager-unit-'))
  const dbPath = join(root, 'enterprise.sqlite')
  const db = await openEnterpriseDb({
    dbPath,
    bootstrapAdminUsername: 'admin',
    bootstrapAdminPassword: 'admin-password-123',
  })
  const admin = db.prepare('SELECT id FROM users LIMIT 1').get() as { id: string }
  let now = START
  const manager = new HostedWebManager(db, {
    dataDir: root,
    gatewayBaseUrl: 'https://harness.jz',
    sessionSecret: 'unit-session-secret',
    ...(options.launcher === undefined ? {} : { launcher: options.launcher }),
    ...options.config,
  }, root, options.clock ?? (() => now), options.logger)
  return {
    root,
    dbPath,
    db,
    manager,
    userId: admin.id as never,
    now: () => now,
    advance(ms: number) { now += ms },
    async cleanup(): Promise<void> {
      try { await manager.close() } catch { /* ignore */ }
      try { db.close() } catch { /* ignore */ }
      await rm(root, { recursive: true, force: true })
    },
  }
}

function signHostedToken(secret: string, payloadText: string, version = 'v1'): string {
  const key = createHmac('sha256', secret).update('dsh-hosted-web-session-v1').digest()
  const payload = Buffer.from(payloadText, 'utf8').toString('base64url')
  const sig = createHmac('sha256', key).update(payload).digest('base64url')
  return `${version}.${payload}.${sig}`
}

describe('Hosted web manager units and credential helpers', () => {
  it('injects loopback bridge env and normalizes gateway base URL variants', async () => {
    const workspace = {
      userRootDir: '/tmp/u',
      homeDir: '/tmp/u/home',
      workspaceDir: '/tmp/u/workspace',
      runtimeDir: '/tmp/u/runtime',
      enterpriseConfigPath: '/tmp/u/runtime/enterprise.json',
      hostedPatchPath: '/tmp/u/runtime/hosted-web.patch.yml',
      credentialsPath: '/tmp/u/home/.credentials.yaml',
    }
    const env = buildIsolatedChildEnv({ PATH: '/bin' }, workspace, undefined, {
      url: 'http://127.0.0.1:1234/local-llm-forward',
      token: 'bridge-token',
    })
    expect(env['DSH_LOCAL_LLM_BRIDGE_URL']).toBe('http://127.0.0.1:1234/local-llm-forward')
    expect(env['DSH_LOCAL_LLM_BRIDGE_TOKEN']).toBe('bridge-token')

    const v1 = await createManagerHarness({ config: { gatewayBaseUrl: 'https://example.internal/v1' } })
    onTestFinished(() => v1.cleanup())
    expect(v1.manager.gatewayBaseUrl).toBe('https://example.internal')

    const auth = await createManagerHarness({ config: { gatewayBaseUrl: 'https://example.internal/auth/' } })
    onTestFinished(() => auth.cleanup())
    expect(auth.manager.gatewayBaseUrl).toBe('https://example.internal')

    const plain = await createManagerHarness({ config: { gatewayBaseUrl: 'https://example.internal/custom' } })
    onTestFinished(() => plain.cleanup())
    expect(plain.manager.gatewayBaseUrl).toBe('https://example.internal/custom')
  })

  it('upserts credential seeds for new, headerless, sectioned, replaced, and trailing record layouts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-credentials-seed-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const credentialsPath = join(root, '.credentials.yaml')
    const seed = {
      profile: {
        userId: brandString<EnterpriseUserId>('usr_' + '1'.repeat(32)),
        username: 'alice',
        displayName: 'Alice',
        employeeNo: 'E001',
        company: '单位',
        department: '部门',
      },
      refreshExpiresAt: 123456,
    }
    const expectMarker = (token: string): void => {
      const content = readFileSync(credentialsPath, 'utf8')
      expect(content).toContain(`refreshToken: "${token}"`)
      expect(content).toContain('identity-enterprise/default:')
    }

    writeEnterpriseCredentialSeed(credentialsPath, 'https://x/auth', 'rt-new', seed)
    expectMarker('rt-new')

    writeFileSync(credentialsPath, '', 'utf8')
    writeEnterpriseCredentialSeed(credentialsPath, 'https://x/auth', 'rt-empty', seed)
    expect(readFileSync(credentialsPath, 'utf8')).toContain('version: 1\nrecords:\n')
    expectMarker('rt-empty')

    writeFileSync(credentialsPath, 'custom: 1\n', 'utf8')
    writeEnterpriseCredentialSeed(credentialsPath, 'https://x/auth', 'rt-norecords', seed)
    expect(readFileSync(credentialsPath, 'utf8')).toContain('custom: 1\nrecords:\n')
    expectMarker('rt-norecords')

    writeFileSync(credentialsPath, [
      'version: 1',
      'records:',
      '  other/entry:',
      '    kind: x',
      'extra-top: yes',
      '',
    ].join('\n'), 'utf8')
    writeEnterpriseCredentialSeed(credentialsPath, 'https://x/auth', 'rt-insert', seed)
    const inserted = readFileSync(credentialsPath, 'utf8')
    expect(inserted).toContain('other/entry:')
    expect(inserted).toContain('extra-top: yes')
    expectMarker('rt-insert')

    writeFileSync(credentialsPath, [
      'version: 1',
      'records:',
      '  identity-enterprise/default:',
      '    old: true',
      '  sibling/entry:',
      '    value: 1',
      'extra-top: yes',
      '',
    ].join('\n'), 'utf8')
    writeEnterpriseCredentialSeed(credentialsPath, 'https://x/auth', 'rt-replace', seed)
    const replaced = readFileSync(credentialsPath, 'utf8')
    expect(replaced).toContain('sibling/entry:')
    expect(replaced).toContain('extra-top: yes')
    expectMarker('rt-replace')

    writeFileSync(credentialsPath, [
      'version: 1',
      'records:',
      '  identity-enterprise/default:',
      '    old: true',
      '',
    ].join('\n'), 'utf8')
    writeEnterpriseCredentialSeed(credentialsPath, 'https://x/auth', 'rt-tail', seed)
    expectMarker('rt-tail')
  })

  it('exchanges launch tokens with cookie filtering, missing cookie rejection, timeout, and connection errors', async () => {
    const server = createServer((req, res) => {
      const url = new URL(req.url as string, 'http://127.0.0.1')
      const token = url.searchParams.get('token')
      if (token === 'ok') {
        res.setHeader('set-cookie', ['other=cookie; Path=/', 'dsh-auth-test=secret; Path=/'])
        res.end('ok')
        return
      }
      if (token === 'none') {
        res.writeHead(204)
        res.end()
        return
      }
      // 'hang' intentionally never responds.
    })
    await new Promise<void>((resolveListen) => { server.listen(0, '127.0.0.1', resolveListen) })
    const port = (server.address() as AddressInfo).port
    onTestFinished(async () => {
      await new Promise<void>((resolveClose) => {
        server.close(() => { resolveClose() })
        server.closeAllConnections()
      })
    })
    expect(await exchangeInternalAuthCookie(port, 'ok', 500)).toBe('dsh-auth-test=secret')
    await expect(exchangeInternalAuthCookie(port, 'none', 500)).rejects.toThrow('did not issue a dsh-auth-* cookie')
    await expect(exchangeInternalAuthCookie(port, 'hang', 30)).rejects.toThrow('Timed out exchanging internal launch token')
    const unused = await getUnusedPort()
    await expect(exchangeInternalAuthCookie(unused, 'x', 500)).rejects.toThrow()
  })

  it('validates hosted session cookies across malformed, tampered, invalid-payload, expired, and revoked forms', async () => {
    const h = await createManagerHarness()
    onTestFinished(() => h.cleanup())
    const manager = h.manager
    const secret = 'unit-session-secret'
    expect(manager.verifySessionToken(undefined)).toBeUndefined()
    expect(manager.verifySessionToken('')).toBeUndefined()
    expect(manager.verifySessionToken('a.b')).toBeUndefined()
    expect(manager.verifySessionToken(signHostedToken(secret, '{}', 'v2'))).toBeUndefined()
    expect(manager.verifySessionToken('v1..sig')).toBeUndefined()

    const validPayload = {
      v: 1,
      uid: h.userId,
      sid: 'sid-1',
      tv: 0,
      iat: START,
      exp: START + 1_000,
    }
    const validToken = signHostedToken(secret, JSON.stringify(validPayload))
    expect(manager.verifySessionToken(validToken)).toEqual({
      userId: h.userId,
      sessionId: 'sid-1',
      tokenVersion: 0,
      issuedAt: START,
      expiresAt: START + 1_000,
    })

    const [version, payload, sig] = validToken.split('.') as [string, string, string]
    expect(manager.verifySessionToken(`${version}.${payload}.abc`)).toBeUndefined()
    expect(manager.verifySessionToken(`${version}.${payload}.${'A'.repeat(sig.length)}`)).toBeUndefined()
    expect(manager.verifySessionToken(signHostedToken(secret, 'not-json'))).toBeUndefined()
    for (const invalidJson of ['null', '[]', '"text"']) {
      expect(manager.verifySessionToken(signHostedToken(secret, invalidJson))).toBeUndefined()
    }
    const invalidPayloads = [
      { ...validPayload, v: 2 },
      { ...validPayload, uid: 1 },
      { ...validPayload, sid: 1 },
      { ...validPayload, tv: '0' },
      { ...validPayload, tv: 1.5 },
      { ...validPayload, iat: 'x' },
      { ...validPayload, exp: 'x' },
      { ...validPayload, uid: '../evil' },
      { ...validPayload, exp: START - 1 },
    ]
    for (const invalidPayload of invalidPayloads) {
      expect(manager.verifySessionToken(signHostedToken(secret, JSON.stringify(invalidPayload)))).toBeUndefined()
    }

    manager.revokeSession('sid-1', START + 1_000)
    expect(manager.verifySessionToken(validToken)).toBeUndefined()
    h.advance(2_000)
    manager.revokeSession('sid-2', h.now() + 10_000)
  })

  it('handles closed manager, missing user termination, and idle reaping with no instances', async () => {
    const h = await createManagerHarness()
    onTestFinished(() => h.cleanup())
    expect(h.manager.getInstanceState('usr_missing')).toBeUndefined()
    await h.manager.terminateUser('usr_missing')
    expect(await h.manager.reapIdleInstances()).toEqual([])
    await h.manager.close()
    await expect(h.manager.ensureInstance(h.userId)).rejects.toThrow('HostedWebManager is closed')
    await h.manager.close()
  })

  it('runs the default hosted web launcher through ready, exit, timeout, noisy stdout, and kill/shutdown paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-launcher-unit-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const scriptPath = join(root, 'fake-web.mjs')
    writeFileSync(scriptPath, String.raw`
import http from 'node:http'
const mode = process.env['FAKE_WEB_MODE'] || 'ready'
const badPort = process.env['FAKE_BAD_PORT'] || ''
const token = 'launch-token'
if (mode === 'exit') {
  process.stderr.write('early-exit-detail')
  setTimeout(() => process.exit(2), 20)
} else if (mode === 'timeout') {
  setInterval(() => {}, 1000)
} else if (mode === 'badport') {
  process.stdout.write('dsh web: http://127.0.0.1:' + badPort + '/?token=' + token + '\n')
  setInterval(() => {}, 1000)
} else {
  const ignoreTerm = mode === 'ready-no-term'
  if (ignoreTerm) process.on('SIGTERM', () => {})
  else process.on('SIGTERM', () => { process.exit(0) })
  const server = http.createServer((req, res) => {
    res.end('ok')
  })
  server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : 0
    if (mode === 'noisy') {
      process.stdout.write('x'.repeat(17000))
      process.stdout.write('\ndsh web: http://127.0.0.1:' + port + '/?to')
      process.stdout.write('ken=' + token + '\n')
      return
    }
    process.stdout.write('dsh web: http://127.0.0.1:' + port + '/?to')
    process.stdout.write('ken=' + token + '\n')
  })
}
`, 'utf8')
    const makeContext = (mode: string, overrides: Partial<HostedWebLaunchContext> = {}): HostedWebLaunchContext => {
      const workspaceDir = join(root, `work-${mode}`)
      mkdirSync(workspaceDir, { recursive: true })
      const workspace = {
        userRootDir: join(root, `user-${mode}`),
        homeDir: join(root, `home-${mode}`),
        workspaceDir,
        runtimeDir: join(root, `runtime-${mode}`),
        enterpriseConfigPath: join(root, `runtime-${mode}`, 'enterprise.json'),
        hostedPatchPath: join(root, `runtime-${mode}`, 'hosted-web.patch.yml'),
        credentialsPath: join(root, `home-${mode}`, '.credentials.yaml'),
      }
      return {
        userId: 'usr_launcher',
        workspace,
        env: { ...process.env, FAKE_WEB_MODE: mode },
        args: ['--profile', 'web'],
        binPath: scriptPath,
        startupTimeoutMs: 2_000,
        ...overrides,
      }
    }

    const launcher = createDefaultHostedWebLauncher(500)
    const launched = await launcher(makeContext('ready'))
    expect(launched.port).toBeGreaterThan(0)
    expect(launched.launchToken).toBe('launch-token')
    let exitCalls = 0
    let exitCode: number | null | undefined
    launched.onExit?.((code) => {
      exitCalls += 1
      exitCode = code
    })
    await launched.stop()
    await waitUntil(() => exitCalls === 1)
    expect(exitCode === 0 || exitCode === null).toBe(true)
    await launched.stop()
    let lateExit = 0
    launched.onExit?.(() => { lateExit += 1 })
    expect(lateExit).toBe(1)

    const noisy = await launcher(makeContext('noisy'))
    expect(noisy.port).toBeGreaterThan(0)
    expect(noisy.launchToken).toBe('launch-token')
    await noisy.stop()

    const noTermLauncher = createDefaultHostedWebLauncher(30)
    const stubborn = await noTermLauncher(makeContext('ready-no-term'))
    await stubborn.stop()

    await expect(launcher(makeContext('exit'))).rejects.toThrow('exited before ready')
    await expect(launcher(makeContext('timeout', { startupTimeoutMs: 40 }))).rejects.toThrow('timed out')

    for (const bad of ['0', '70000', '9'.repeat(400)]) {
      await expect(launcher(makeContext('badport', {
        env: { ...process.env, FAKE_WEB_MODE: 'badport', FAKE_BAD_PORT: bad },
        startupTimeoutMs: 400,
      }))).rejects.toThrow('timed out')
    }

    const missingCwd = join(root, 'missing-cwd')
    await expect(launcher(makeContext('ready', {
      workspace: { ...makeContext('ready').workspace, workspaceDir: missingCwd },
      startupTimeoutMs: 60,
    }))).rejects.toThrow('Failed to spawn hosted web process')

    const concurrent = await launcher(makeContext('ready'))
    const killSpy = vi.spyOn(ChildProcess.prototype, 'kill')
    await Promise.all([concurrent.stop(), concurrent.stop(), concurrent.stop()])
    expect(killSpy.mock.calls.filter(call => call[0] === 'SIGTERM')).toHaveLength(1)
    killSpy.mockRestore()

    const killThrowTarget = await launcher(makeContext('ready'))
    let killCount = 0
    const killThrowSpy = vi.spyOn(ChildProcess.prototype, 'kill').mockImplementation(function (this: ChildProcess) {
      killCount += 1
      if (killCount === 1) throw new Error('kill throw')
      return true
    })
    await killThrowTarget.stop()
    killThrowSpy.mockRestore()
    await killThrowTarget.stop()
    await new Promise(resolveDelay => setTimeout(resolveDelay, 30))

    const timerLauncher = createDefaultHostedWebLauncher(20)
    const timerTarget = await timerLauncher(makeContext('ready-no-term'))
    let timerKillCount = 0
    const timerKillSpy = vi.spyOn(ChildProcess.prototype, 'kill').mockImplementation(function (this: ChildProcess) {
      timerKillCount += 1
      if (timerKillCount === 1) return true
      if (timerKillCount === 2) throw new Error('sigkill throw')
      return true
    })
    await timerTarget.stop()
    timerKillSpy.mockRestore()
    await timerTarget.stop()
    await new Promise(resolveDelay => setTimeout(resolveDelay, 30))
  }, 20_000)
})

describe('Hosted web manager lifecycle edge coverage', () => {
  it('covers default configuration, POSIX chmod branches, client key files, and revoke failure logging', async () => {
    const defaults = await createManagerHarness()
    onTestFinished(() => defaults.cleanup())
    const secondManager = new HostedWebManager(defaults.db, { sessionSecret: 'defaults-secret' }, defaults.root, () => START)
    expect(secondManager.dataDir).toBe(defaults.root)
    expect(secondManager.gatewayBaseUrl).toBe('https://harness.jz')
    expect(secondManager.dshBinPath).toBe('/app/lib/bin.js')
    await secondManager.close()

    const originalPlatform = process.platform
    const chmodRoot = await mkdtemp(join(tmpdir(), 'dsh-chmod-unit-'))
    onTestFinished(() => rm(chmodRoot, { recursive: true, force: true }))
    const seed = {
      profile: {
        userId: brandString<EnterpriseUserId>('usr_' + '2'.repeat(32)),
        username: 'bob',
        displayName: 'Bob',
        employeeNo: 'E002',
        company: '单位',
        department: '部门',
      },
      refreshExpiresAt: 1000,
    }
    try {
      Object.defineProperty(process, 'platform', { value: 'linux' })
      writeEnterpriseCredentialSeed(join(chmodRoot, '.credentials.yaml'), 'https://x/auth', 'rt-linux', seed)
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform })
    }

    const chmodHarness = await createManagerHarness({
      launcher: async () => { throw new Error('launcher failed for chmod') },
      config: { dataDir: chmodRoot },
    })
    onTestFinished(() => chmodHarness.cleanup())
    try {
      Object.defineProperty(process, 'platform', { value: 'linux' })
      await expect(chmodHarness.manager.ensureInstance(chmodHarness.userId)).rejects.toThrow('launcher failed for chmod')
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform })
    }

    const keyRoot = await mkdtemp(join(tmpdir(), 'dsh-client-key-unit-'))
    onTestFinished(() => rm(keyRoot, { recursive: true, force: true }))
    writeFileSync(join(keyRoot, 'hosted-web-client-key'), 'dsh_ck_existing_key\n', 'utf8')
    const keyHarness = await createManagerHarness({
      launcher: async () => { throw new Error('launcher failed for key') },
      config: { dataDir: keyRoot },
    })
    onTestFinished(() => keyHarness.cleanup())
    await expect(keyHarness.manager.ensureInstance(keyHarness.userId)).rejects.toThrow('launcher failed for key')
    const keyConfig = JSON.parse(readFileSync(join(keyRoot, 'users', keyHarness.userId, 'runtime', 'enterprise.json'), 'utf8')) as
      { clientKey: string }
    expect(keyConfig.clientKey).toBe('dsh_ck_existing_key')

    const emptyKeyRoot = await mkdtemp(join(tmpdir(), 'dsh-client-key-empty-'))
    onTestFinished(() => rm(emptyKeyRoot, { recursive: true, force: true }))
    writeFileSync(join(emptyKeyRoot, 'hosted-web-client-key'), '', 'utf8')
    const emptyKeyHarness = await createManagerHarness({
      launcher: async () => { throw new Error('launcher failed for empty key') },
      config: { dataDir: emptyKeyRoot },
    })
    onTestFinished(() => emptyKeyHarness.cleanup())
    await expect(emptyKeyHarness.manager.ensureInstance(emptyKeyHarness.userId)).rejects.toThrow('launcher failed for empty key')
    const generatedKey = readFileSync(join(emptyKeyRoot, 'hosted-web-client-key'), 'utf8').trim()
    expect(generatedKey).toMatch(/^dsh_ck_/u)

    const revokeLogs: unknown[][] = []
    const revokeStub = createStubLauncher()
    const revokeHarness = await createManagerHarness({
      launcher: revokeStub.launcher,
      logger: { warn: (...args: unknown[]) => { revokeLogs.push(args) } },
    })
    onTestFinished(() => revokeHarness.cleanup())
    await revokeHarness.manager.ensureInstance(revokeHarness.userId, {
      profile: { ...seed.profile, userId: revokeHarness.userId },
      refreshExpiresAt: 2000,
    })
    revokeHarness.db.close()
    await revokeHarness.manager.terminateUser(revokeHarness.userId)
    expect(revokeLogs.some(args => args[0] === 'Failed to revoke hosted web refresh token chain')).toBe(true)
  })

  it('T9 leaves no active hosted refresh token when workspace preparation fails', async () => {
    const harness = await createManagerHarness()
    onTestFinished(() => harness.cleanup())
    writeFileSync(join(harness.root, 'users'), 'blocked')
    const seed = {
      profile: {
        userId: harness.userId,
        username: 'carol',
        displayName: 'Carol',
        employeeNo: 'E003',
        company: '单位',
        department: '部门',
      },
      refreshExpiresAt: 3000,
    }
    await expect(harness.manager.ensureInstance(harness.userId, seed)).rejects.toThrow()
    expect(harness.db.prepare('SELECT count(*) AS count FROM refresh_tokens').get()).toEqual({ count: 0 })
  })

  it('T9 revokes credentials before stopping a launched process after launch failure', async () => {
    let response: ServerResponse | undefined
    const server = createServer((_req, res) => { response = res })
    await new Promise<void>((resolveListen) => { server.listen(0, '127.0.0.1', resolveListen) })
    const port = (server.address() as AddressInfo).port
    onTestFinished(async () => {
      await new Promise<void>((resolveClose) => {
        server.close(() => { resolveClose() })
        server.closeAllConnections()
      })
    })
    let readActiveRefreshTokens: () => number = () => -1
    let activeAtStop: number | undefined
    let stopCalls = 0
    const harness = await createManagerHarness({
      launcher: async () => ({
        port,
        launchToken: 'no-cookie-token',
        stop: async () => {
          stopCalls += 1
          activeAtStop = readActiveRefreshTokens()
        },
        onExit: () => {},
      }),
    })
    onTestFinished(() => harness.cleanup())
    readActiveRefreshTokens = () => {
      const row = harness.db.prepare('SELECT count(*) AS count FROM refresh_tokens WHERE revoked_at IS NULL').get() as { count: number }
      return row.count
    }
    const seed = {
      profile: {
        userId: harness.userId,
        username: 'carol',
        displayName: 'Carol',
        employeeNo: 'E003',
        company: '单位',
        department: '部门',
      },
      refreshExpiresAt: 3000,
    }
    const pending = harness.manager.ensureInstance(harness.userId, seed)
    await waitUntil(() => response !== undefined)
    response!.writeHead(204)
    response!.end()
    await expect(pending).rejects.toThrow('did not issue a dsh-auth-* cookie')
    expect(stopCalls).toBe(1)
    expect(activeAtStop).toBe(0)
  })

  it('T9 keeps a replacement instance when an older reconnect stopEntry finishes later', async () => {
    const userA = 'usr_' + 'a'.repeat(32)
    const userB = 'usr_' + 'b'.repeat(32)
    const stub = createStubLauncher()
    const releaseA = Promise.withResolvers<undefined>()
    let delayed = false
    const launcher: HostedWebLauncher = async (context) => {
      const launched = await stub.launcher(context)
      if (context.userId === userA && !delayed) {
        delayed = true
        return {
          ...launched,
          async stop() {
            await releaseA.promise
            await launched.stop()
          },
        }
      }
      return launched
    }
    const harness = await createManagerHarness({ launcher, config: { idleTimeoutMs: 100 } })
    onTestFinished(() => harness.cleanup())
    await harness.manager.ensureInstance(userA)
    await harness.manager.ensureInstance(userB)
    harness.advance(1_000)
    const reaping = harness.manager.reapIdleInstances()
    await waitUntil(() => harness.manager.getInstanceState(userA) === undefined)
    await harness.manager.terminateUser(userB)
    await harness.manager.ensureInstance(userB)
    expect(harness.manager.getInstanceState(userB)).toBe('running')
    releaseA.resolve(undefined)
    expect(await reaping).toEqual([userA, userB])
    expect(harness.manager.activeInstanceCount).toBe(1)
    expect(harness.manager.getInstanceState(userB)).toBe('running')
  })

  it('covers startup and post-auth cancellation, onExit idempotence, eviction order, stream release, and stop failures', async () => {
    const seedProfile = (userId: string) => ({
      profile: {
        userId: userId as never,
        username: 'carol',
        displayName: 'Carol',
        employeeNo: 'E003',
        company: '单位',
        department: '部门',
      },
      refreshExpiresAt: 3000,
    })

    let resolveLauncher: ((launched: HostedWebLaunchedProcess) => void) | undefined
    const cancelStart = await createManagerHarness({
      launcher: () => new Promise<HostedWebLaunchedProcess>((resolveLaunched) => { resolveLauncher = resolveLaunched }),
    })
    onTestFinished(() => cancelStart.cleanup())
    const startPromise = cancelStart.manager.ensureInstance(cancelStart.userId, seedProfile(cancelStart.userId))
    await waitUntil(() => resolveLauncher !== undefined)
    await cancelStart.manager.terminateUser(cancelStart.userId)
    const startStopped = vi.fn(async () => {})
    resolveLauncher?.({
      port: 1,
      launchToken: 'cancel-token',
      stop: startStopped,
      onExit: () => {},
    })
    await expect(startPromise).rejects.toThrow('cancelled during startup')
    expect(startStopped).toHaveBeenCalled()
    expect(cancelStart.manager.activeInstanceCount).toBe(0)

    let authResponse: ServerResponse | undefined
    const authServer = createServer((_req, res) => { authResponse = res })
    await new Promise<void>((resolveListen) => { authServer.listen(0, '127.0.0.1', resolveListen) })
    const authPort = (authServer.address() as AddressInfo).port
    onTestFinished(async () => {
      await new Promise<void>((resolveClose) => {
        authServer.close(() => { resolveClose() })
        authServer.closeAllConnections()
      })
    })
    const authStopped = vi.fn(async () => {})
    const cancelAuth = await createManagerHarness({
      launcher: async () => ({
        port: authPort,
        launchToken: 'auth-token',
        stop: authStopped,
        onExit: () => {},
      }),
    })
    onTestFinished(() => cancelAuth.cleanup())
    const authStart = cancelAuth.manager.ensureInstance(cancelAuth.userId, seedProfile(cancelAuth.userId))
    await waitUntil(() => authResponse !== undefined)
    await cancelAuth.manager.terminateUser(cancelAuth.userId)
    authResponse!.writeHead(302, { 'set-cookie': 'dsh-auth-test=abc; Path=/' })
    authResponse!.end()
    await expect(authStart).rejects.toThrow('cancelled after auth exchange')
    expect(authStopped).toHaveBeenCalled()

    let noCookieResponse: ServerResponse | undefined
    const noCookieServer = createServer((_req, res) => { noCookieResponse = res })
    await new Promise<void>((resolveListen) => { noCookieServer.listen(0, '127.0.0.1', resolveListen) })
    const noCookiePort = (noCookieServer.address() as AddressInfo).port
    onTestFinished(async () => {
      await new Promise<void>((resolveClose) => {
        noCookieServer.close(() => { resolveClose() })
        noCookieServer.closeAllConnections()
      })
    })
    let exchangeStopCalls = 0
    const exchangeFail = await createManagerHarness({
      launcher: async () => ({
        port: noCookiePort,
        launchToken: 'no-cookie-token',
        stop: async () => {
          exchangeStopCalls += 1
          throw new Error('stop rejected after exchange failure')
        },
        onExit: () => {},
      }),
    })
    onTestFinished(() => exchangeFail.cleanup())
    const exchangeStart = exchangeFail.manager.ensureInstance(exchangeFail.userId, seedProfile(exchangeFail.userId))
    await waitUntil(() => noCookieResponse !== undefined)
    noCookieResponse!.writeHead(204)
    noCookieResponse!.end()
    await expect(exchangeStart).rejects.toThrow('did not issue a dsh-auth-* cookie')
    expect(exchangeStopCalls).toBe(1)
    expect(exchangeFail.manager.activeInstanceCount).toBe(0)

    const evictionStub = createStubLauncher()
    const eviction = await createManagerHarness({
      launcher: evictionStub.launcher,
      config: { maxInstances: 2 },
    })
    onTestFinished(() => eviction.cleanup())
    const userA = 'usr_' + 'a'.repeat(16)
    const userB = 'usr_' + 'b'.repeat(16)
    const userC = 'usr_' + 'c'.repeat(16)
    await eviction.manager.ensureInstance(userA)
    await eviction.manager.ensureInstance(userB)
    eviction.advance(100)
    const handleA = await eviction.manager.ensureInstance(userA)
    await eviction.manager.ensureInstance(userC)
    expect(eviction.manager.activeInstanceCount).toBe(2)
    expect(evictionStub.records.find(record => record.userId === userB)?.stopped).toBe(true)
    expect(evictionStub.records.find(record => record.userId === userA)?.stopped).toBe(false)
    const release = handleA.acquireStream()
    release()
    release()
    const recordA = evictionStub.records.find(record => record.userId === userA)
    assert(recordA !== undefined)
    recordA.triggerExit()
    recordA.triggerExit()

    const evictionFalseStub = createStubLauncher()
    const evictionFalse = await createManagerHarness({
      launcher: evictionFalseStub.launcher,
      config: { maxInstances: 2 },
    })
    onTestFinished(() => evictionFalse.cleanup())
    const userD = 'usr_' + 'd'.repeat(16)
    const userE = 'usr_' + 'e'.repeat(16)
    const userF = 'usr_' + 'f'.repeat(16)
    await evictionFalse.manager.ensureInstance(userD)
    evictionFalse.advance(100)
    await evictionFalse.manager.ensureInstance(userE)
    await evictionFalse.manager.ensureInstance(userF)
    expect(evictionFalseStub.records.find(record => record.userId === userD)?.stopped).toBe(true)

    const stopLogs: unknown[][] = []
    const stopStub = createStubLauncher()
    const stopFailHarness = await createManagerHarness({
      launcher: async (context) => {
        const launched = await stopStub.launcher(context)
        return {
          ...launched,
          async stop() {
            void launched.stop()
            throw new Error('stop failed')
          },
        }
      },
      logger: { warn: (...args: unknown[]) => { stopLogs.push(args) } },
    })
    onTestFinished(() => stopFailHarness.cleanup())
    await stopFailHarness.manager.ensureInstance(stopFailHarness.userId)
    await stopFailHarness.manager.terminateUser(stopFailHarness.userId)
    expect(stopLogs.some(args => args[0] === 'Failed to stop hosted web instance cleanly')).toBe(true)
  }, 20_000)
})

describe('Hosted web lazy refresh-token re-seeding', () => {
  const getPendingEnsures = (manager: object): Map<unknown, unknown> => {
    if (!('pendingEnsures' in manager) || !(manager.pendingEnsures instanceof Map)) {
      throw new TypeError('HostedWebManager.pendingEnsures is missing')
    }
    return manager.pendingEnsures
  }

  it('resolves the seed callback only on cold start, reusing starting and running instances without reseeding', async () => {
    const stub = createStubLauncher()
    const gate = Promise.withResolvers<undefined>()
    let gated = true
    const launcher: HostedWebLauncher = async (context) => {
      if (gated) {
        gated = false
        await gate.promise
      }
      return stub.launcher(context)
    }
    const harness = await createManagerHarness({ launcher, config: { idleTimeoutMs: 1_000 } })
    onTestFinished(() => harness.cleanup())
    const seed = {
      profile: {
        userId: harness.userId,
        username: 'lazyseed',
        displayName: 'Lazy Seed',
        employeeNo: 'E100',
        company: '单位',
        department: '部门',
      },
      refreshExpiresAt: 4_102_000_000_000,
    }
    const resolveSeed = vi.fn(() => seed)

    const first = harness.manager.ensureInstance(harness.userId, resolveSeed)
    const concurrent = harness.manager.ensureInstance(harness.userId, resolveSeed)
    expect(resolveSeed).toHaveBeenCalledTimes(1)
    gate.resolve(undefined)
    const firstHandle = await first
    expect((await concurrent).port).toBe(firstHandle.port)
    expect(resolveSeed).toHaveBeenCalledTimes(1)

    const credentialsPath = firstHandle.workspace.credentialsPath
    const firstToken = /refreshToken:\s*"([^"]+)"/u.exec(readFileSync(credentialsPath, 'utf8'))?.[1]
    expect(firstToken).toBeDefined()
    const firstHash = createHash('sha256').update(firstToken ?? '').digest('hex')
    const running = await harness.manager.ensureInstance(harness.userId, resolveSeed)
    expect(running.port).toBe(firstHandle.port)
    expect(stub.records).toHaveLength(1)
    expect(resolveSeed).toHaveBeenCalledTimes(1)
    expect(/refreshToken:\s*"([^"]+)"/u.exec(readFileSync(credentialsPath, 'utf8'))?.[1]).toBe(firstToken)

    harness.advance(2_000)
    expect(await harness.manager.reapIdleInstances()).toEqual([harness.userId])
    const revoked = harness.db.prepare('SELECT revoked_at FROM refresh_tokens WHERE token_hash = ?').get(firstHash) as
      { revoked_at: number | null } | undefined
    expect(revoked?.revoked_at).not.toBeNull()
    expect(resolveSeed).toHaveBeenCalledTimes(1)

    await harness.manager.ensureInstance(harness.userId, resolveSeed)
    expect(resolveSeed).toHaveBeenCalledTimes(2)
    const secondToken = /refreshToken:\s*"([^"]+)"/u.exec(readFileSync(credentialsPath, 'utf8'))?.[1]
    expect(secondToken).toBeDefined()
    expect(secondToken).not.toBe(firstToken)
    const secondHash = createHash('sha256').update(secondToken ?? '').digest('hex')
    const active = harness.db.prepare('SELECT revoked_at FROM refresh_tokens WHERE token_hash = ?').get(secondHash) as
      { revoked_at: number | null } | undefined
    expect(active).toBeDefined()
    expect(active?.revoked_at).toBeNull()
  }, 20_000)

  async function directHostedHarness() {
    const f = await hostedFixture({ idleTimeoutMs: 1_000 })
    const db = new DatabaseSync(f.dbPath)
    let now = START
    const stub = createStubLauncher()
    const manager = new HostedWebManager(
      db,
      {
        dataDir: f.root,
        idleTimeoutMs: 1_000,
        gatewayBaseUrl: 'https://harness.jz',
        launcher: stub.launcher,
      },
      f.root,
      () => now,
    )
    const mini = await startMiniHostedServer(db, manager, undefined, () => now)
    onTestFinished(async () => {
      try { await mini.close() } finally {
        try { await manager.close() } finally { db.close() }
      }
    })
    return {
      f,
      db,
      stub,
      manager,
      mini,
      advance(ms: number) { now += ms },
    }
  }

  async function createMiniSession(
    f: Awaited<ReturnType<typeof hostedFixture>>,
    mini: Awaited<ReturnType<typeof directHostedHarness>>['mini'],
    user: { accessToken: string; userId: string },
  ) {
    const res = await fetch(mini.origin + '/app/session', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        'x-dsh-client-key': f.clientKey,
        'content-type': 'application/json',
      },
      body: '{}',
    })
    expect(res.status).toBe(200)
    return extractCookiePair(res.headers.get('set-cookie'))
  }

  function credentialsToken(root: string, userId: string): string | undefined {
    const path = join(root, 'users', userId, 'home', '.credentials.yaml')
    return /refreshToken:\s*"([^"]+)"/u.exec(readFileSync(path, 'utf8'))?.[1]
  }

  function revokedAt(db: DatabaseSync, token: string): number | null | undefined {
    const hash = createHash('sha256').update(token).digest('hex')
    const row = db.prepare('SELECT revoked_at FROM refresh_tokens WHERE token_hash = ?').get(hash) as
      { revoked_at: number | null } | undefined
    return row?.revoked_at
  }

  it('rotates a fresh hosted refresh token after idle reaping for HTTP /app/* and WS upgrade with the same cookie', async () => {
    const h = await directHostedHarness()
    const u1 = await h.f.loginUser('u1')
    const cookie = await createMiniSession(h.f, h.mini, u1)
    expect(h.stub.records).toHaveLength(1)
    const firstToken = credentialsToken(h.f.root, u1.userId)
    expect(firstToken).toBeDefined()
    expect(revokedAt(h.db, firstToken ?? '')).toBeNull()

    const running = await fetch(h.mini.origin + '/app/api/ping', { headers: { cookie } })
    expect(running.status).toBe(200)
    expect(h.stub.records).toHaveLength(1)
    expect(credentialsToken(h.f.root, u1.userId)).toBe(firstToken)

    h.advance(5_000)
    expect(await h.manager.reapIdleInstances()).toEqual([u1.userId])
    expect(revokedAt(h.db, firstToken ?? '')).not.toBeNull()

    const afterReapHttp = await fetch(h.mini.origin + '/app/api/ping', { headers: { cookie } })
    expect(afterReapHttp.status).toBe(200)
    expect(h.stub.records).toHaveLength(2)
    const secondToken = credentialsToken(h.f.root, u1.userId)
    expect(secondToken).toBeDefined()
    expect(secondToken).not.toBe(firstToken)
    expect(revokedAt(h.db, secondToken ?? '')).toBeNull()

    h.advance(5_000)
    expect(await h.manager.reapIdleInstances()).toEqual([u1.userId])
    expect(revokedAt(h.db, secondToken ?? '')).not.toBeNull()

    const wsClient = new CaptureSocket()
    const wsReq = {
      method: 'GET',
      url: '/app/api/remote.mux',
      headers: {
        cookie,
        host: '127.0.0.1',
        origin: 'https://harness.jz',
      },
      rawHeaders: [
        'Host', '127.0.0.1',
        'Cookie', cookie,
        'Origin', 'https://harness.jz',
        'Upgrade', 'websocket',
        'Connection', 'Upgrade',
        'Sec-WebSocket-Key', 'dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version', '13',
      ],
      socket: wsClient,
    }
    await h.mini.bundle.upgradeRoute.handler(wsReq as never, wsClient, Buffer.alloc(0))
    await waitUntil(() => h.stub.records[2]?.receivedWs.length === 1)
    expect(wsClient.text()).toContain('101 Switching Protocols')
    expect(h.stub.records).toHaveLength(3)
    const thirdToken = credentialsToken(h.f.root, u1.userId)
    expect(thirdToken).toBeDefined()
    expect(thirdToken).not.toBe(secondToken)
    expect(revokedAt(h.db, thirdToken ?? '')).toBeNull()
    wsClient.destroy()
  }, 20_000)

  it('rejects disabled and logged-out cookies after reaping without launching or seeding credentials', async () => {
    const h = await directHostedHarness()
    const u1 = await h.f.loginUser('u1')
    const cookie1 = await createMiniSession(h.f, h.mini, u1)
    const firstToken = credentialsToken(h.f.root, u1.userId)
    h.advance(5_000)
    expect(await h.manager.reapIdleInstances()).toEqual([u1.userId])
    h.f.execSql(`UPDATE users SET status = 'disabled' WHERE id = '${u1.userId}'`)
    const tokenCount = h.db.prepare('SELECT count(*) AS count FROM refresh_tokens').get() as { count: number }
    const launches = h.stub.records.length

    const disabled = await fetch(h.mini.origin + '/app/api/ping', { headers: { cookie: cookie1 } })
    expect(disabled.status).toBe(401)
    expect(disabled.headers.get('x-dsh-hosted-auth')).toBe('required')
    expect(h.stub.records).toHaveLength(launches)
    expect(credentialsToken(h.f.root, u1.userId)).toBe(firstToken)
    expect(h.db.prepare('SELECT count(*) AS count FROM refresh_tokens').get()).toEqual(tokenCount)

    const u2 = await h.f.loginUser('u2')
    const cookie2 = await createMiniSession(h.f, h.mini, u2)
    const secondToken = credentialsToken(h.f.root, u2.userId)
    const logout = await fetch(h.mini.origin + '/app/session/logout', {
      method: 'POST',
      headers: { cookie: cookie2, origin: h.mini.origin },
    })
    expect(logout.status).toBe(200)
    const activeLaunches = h.stub.records.length
    const activeTokenCount = h.db.prepare('SELECT count(*) AS count FROM refresh_tokens').get() as { count: number }

    const loggedOut = await fetch(h.mini.origin + '/app/api/ping', { headers: { cookie: cookie2 } })
    expect(loggedOut.status).toBe(401)
    expect(loggedOut.headers.get('x-dsh-hosted-auth')).toBe('required')
    expect(h.stub.records).toHaveLength(activeLaunches)
    expect(credentialsToken(h.f.root, u2.userId)).toBe(secondToken)
    expect(h.db.prepare('SELECT count(*) AS count FROM refresh_tokens').get()).toEqual(activeTokenCount)
  }, 20_000)

  it('deduplicates 10 concurrent cold starts at capacity without double eviction or reseeding', async () => {
    const userOld = 'usr_' + '1'.repeat(16)
    const userNew = 'usr_' + '2'.repeat(16)
    const stub = createStubLauncher()
    const stopGate = Promise.withResolvers<undefined>()
    const spawnGate = Promise.withResolvers<undefined>()
    let evictedCount = 0
    let thirdSpawns = 0
    const launcher: HostedWebLauncher = async (context) => {
      if (context.userId !== userOld && context.userId !== userNew) {
        thirdSpawns += 1
        await spawnGate.promise
      }
      const launched = await stub.launcher(context)
      if (context.userId === userOld) {
        return {
          ...launched,
          async stop() {
            evictedCount += 1
            await stopGate.promise
            await launched.stop()
          },
        }
      }
      return launched
    }
    const harness = await createManagerHarness({ launcher, config: { maxInstances: 2 } })
    onTestFinished(() => harness.cleanup())
    const userCold = harness.userId
    const seed = {
      profile: {
        userId: userCold,
        username: 'coldstart',
        displayName: 'Cold Start',
        employeeNo: 'E301',
        company: '单位',
        department: '部门',
      },
      refreshExpiresAt: 4_102_000_000_000,
    }
    const resolveSeed = vi.fn(() => seed)

    await harness.manager.ensureInstance(userOld)
    harness.advance(1_000)
    await harness.manager.ensureInstance(userNew)
    expect(harness.manager.activeInstanceCount).toBe(2)

    const requests = Array.from({ length: 10 }, () => harness.manager.ensureInstance(userCold, resolveSeed))
    await waitUntil(() => evictedCount === 1)
    stopGate.resolve(undefined)
    await waitUntil(() => thirdSpawns === 1)
    spawnGate.resolve(undefined)

    const handles = await Promise.all(requests)
    expect(handles).toHaveLength(10)
    const first = handles[0]
    expect(first).toBeDefined()
    if (first === undefined) throw new Error('expected handle')
    for (const handle of handles) {
      expect(handle).toBe(first)
      expect(handle.port).toBe(first.port)
      expect(handle.workspace.userRootDir).toBe(first.workspace.userRootDir)
    }

    expect(evictedCount).toBe(1)
    expect(stub.records.find(record => record.userId === userOld)?.stopped).toBe(true)
    expect(stub.records.find(record => record.userId === userNew)?.stopped).toBe(false)
    expect(thirdSpawns).toBe(1)
    expect(resolveSeed).toHaveBeenCalledTimes(1)
    expect(harness.manager.activeInstanceCount).toBe(2)

    const tokenRows = harness.db.prepare(
      'SELECT token_hash, revoked_at FROM refresh_tokens WHERE user_id = ?',
    ).all(userCold) as Array<{ token_hash: string; revoked_at: number | null }>
    expect(tokenRows).toHaveLength(1)
    expect(tokenRows[0]?.revoked_at).toBeNull()
    const writtenToken = /refreshToken:\s*"([^"]+)"/u.exec(readFileSync(first.workspace.credentialsPath, 'utf8'))?.[1]
    expect(writtenToken).toBeDefined()
    expect(createHash('sha256').update(writtenToken ?? '').digest('hex')).toBe(tokenRows[0]?.token_hash)

    const pendingMap = getPendingEnsures(harness.manager)
    expect(pendingMap.size).toBe(0)
  }, 20_000)

  it('clears pendingEnsures on failed cold start at capacity so subsequent retries succeed', async () => {
    const userOld = 'usr_' + '3'.repeat(16)
    const userNew = 'usr_' + '4'.repeat(16)
    const stub = createStubLauncher()
    let failOnce = true
    let coldSpawns = 0
    const launcher: HostedWebLauncher = async (context) => {
      if (context.userId !== userOld && context.userId !== userNew) {
        coldSpawns += 1
        await Promise.resolve()
        if (failOnce) {
          failOnce = false
          throw new Error('simulated cold start failure at capacity')
        }
      }
      return stub.launcher(context)
    }
    const harness = await createManagerHarness({ launcher, config: { maxInstances: 2 } })
    onTestFinished(() => harness.cleanup())
    const userCold = harness.userId
    const seed = {
      profile: {
        userId: userCold,
        username: 'retrycold',
        displayName: 'Retry Cold',
        employeeNo: 'E302',
        company: '单位',
        department: '部门',
      },
      refreshExpiresAt: 4_102_000_000_000,
    }
    const resolveSeed = vi.fn(() => seed)

    await harness.manager.ensureInstance(userOld)
    harness.advance(1_000)
    await harness.manager.ensureInstance(userNew)

    const failedResults = await Promise.allSettled(
      Array.from({ length: 5 }, () => harness.manager.ensureInstance(userCold, resolveSeed)),
    )
    expect(failedResults.every(result => result.status === 'rejected')).toBe(true)
    expect(coldSpawns).toBe(1)
    expect(resolveSeed).toHaveBeenCalledTimes(1)
    const pendingMap = getPendingEnsures(harness.manager)
    expect(pendingMap.size).toBe(0)

    const recovered = await harness.manager.ensureInstance(userCold, resolveSeed)
    expect(recovered.userId).toBe(userCold)
    expect(coldSpawns).toBe(2)
    expect(resolveSeed).toHaveBeenCalledTimes(2)
    expect(stub.records.find(record => record.userId === userOld)?.stopped).toBe(true)
    expect(stub.records.find(record => record.userId === userNew)?.stopped).toBe(false)
    expect(pendingMap.size).toBe(0)
  }, 20_000)
})
