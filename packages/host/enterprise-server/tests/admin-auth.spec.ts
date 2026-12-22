/** Exercise administrator authentication and the same-listener management shell. */
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context, LoggerLevel, Service } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { WebServer, type WebResource } from '@deepseek-ai/dsh-host-webserver'
import { JSDOM } from 'jsdom'
import { assert, describe, expect, it, onTestFinished, vi } from 'vitest'
import { hashPassword } from '../src/crypto/password.ts'
import { openEnterpriseDb } from '../src/db/schema.ts'
import EnterpriseServer, { HostedWebManager, type Config as EnterpriseServerConfig } from '../src/index.ts'

const START = 1_763_600_000_000
const INVALID = { error: { code: 'invalid_credentials', message: '账号名或密码错误' } }
const ADMIN_REQUIRED = { error: { code: 'admin_required', message: '需要管理员权限' } }
const UNAUTHORIZED = { error: { code: 'unauthorized', message: '缺少有效的访问令牌' } }
const TOKEN_EXPIRED = { error: { code: 'token_expired', message: '访问令牌已过期' } }
const ACCOUNT_DISABLED = { error: { code: 'account_disabled', message: '账号已停用' } }
const CHANGE_REQUIRED = { error: { code: 'password_change_required', message: '请先修改密码' } }

async function adminFixture(firstChange = false) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-admin-'))
  const ctx = new Context()
  onTestFinished(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  const initial = randomBytes(24).toString('base64url')
  const memberPassword = randomBytes(24).toString('base64url')
  const dbConfig = { dbPath: join(root, 'enterprise.sqlite'), bootstrapAdminUsername: 'admin', bootstrapAdminPassword: initial }
  const companyId = await (async () => {
    using db = await openEnterpriseDb(dbConfig)
    if (!firstChange) db.exec("UPDATE users SET must_change_password = 0 WHERE username = 'admin'")
    const companyId = db.prepare('SELECT id FROM companies LIMIT 1').get()?.['id']
    const departmentId = db.prepare('SELECT id FROM departments LIMIT 1').get()?.['id']
    assert(typeof companyId === 'string' && typeof departmentId === 'string')
    db.prepare(
      'INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department, password_hash, role, status, '
      + "must_change_password, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'user', 'active', 0, ?, ?)",
    ).run('usr_0123456789abcdef0123456789abcdef', 'member', '普通用户', 'member', companyId, '默认单位', departmentId, '默认部门',
      hashPassword(memberPassword), START, START)
    return companyId
  })()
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
  }))
  const origin = ctx.webServer.getOrigin()

  function post(path: string, data: object, token?: string, headersOverride?: Record<string, string>): Promise<Response> {
    const headers = new Headers({ 'content-type': 'application/json; charset=utf-8', ...headersOverride })
    if (token !== undefined) headers.set('authorization', 'Bearer ' + token)
    return fetch(origin + path, { method: 'POST', headers, body: JSON.stringify(data) })
  }

  return {
    initial,
    memberPassword,
    companyId,
    origin,
    post,
    advance(ms: number) { now += ms },
    adminLogin(password = initial, username = 'admin', ip?: string) {
      const headers = ip === undefined ? undefined : { 'x-real-ip': ip }
      return post('/admin/api/login', { username, password }, undefined, headers)
    },
    adminPost(path: string, token?: string, body?: string) {
      const headers = new Headers()
      if (token !== undefined) headers.set('authorization', 'Bearer ' + token)
      if (body !== undefined) headers.set('content-type', 'application/json; charset=utf-8')
      return fetch(origin + path, { method: 'POST', headers, ...(body === undefined ? {} : { body }) })
    },
    change(oldPassword: string, newPassword: string, token: string) {
      return post('/admin/api/change-password', { oldPassword, newPassword }, token)
    },
    users(token: string) { return fetch(origin + '/admin/api/users', { headers: { authorization: 'Bearer ' + token } }) },
    models(token: string) { return fetch(origin + '/admin/api/models', { headers: { authorization: 'Bearer ' + token } }) },
    readRows(sql: string) {
      using db = new DatabaseSync(dbConfig.dbPath, { readOnly: true })
      return db.prepare(sql).all()
    },
    write(sql: string) {
      using db = new DatabaseSync(dbConfig.dbPath, { timeout: 5_000 })
      db.exec(sql)
    },
  }
}

async function accessBody(response: Response): Promise<Record<string, unknown> & { accessToken: string }> {
  expect(response.status).toBe(200)
  const body: unknown = await response.json()
  assert(typeof body === 'object' && body !== null && 'accessToken' in body && typeof body.accessToken === 'string')
  return Object.assign({}, body as Record<string, unknown>, { accessToken: body.accessToken })
}

async function adminToken(response: Response, mustChangePassword: boolean): Promise<string> {
  const body = await accessBody(response)
  expect(body).toMatchObject({ username: 'admin', displayName: 'admin', mustChangePassword })
  expect(body).not.toHaveProperty('refreshToken')
  expect(body).not.toHaveProperty('refreshExpiresAt')
  const claims = decodeClaims(body.accessToken)
  expect(claims).toMatchObject({ aud: 'admin', scope: mustChangePassword ? 'password-change' : 'full' })
  expect(claims.sid).toMatch(/^adm_[0-9a-f]{32}$/u)
  expect(claims.ssa).toBe(claims.iat)
  expect(body['sessionExpiresAt']).toBe(((claims.ssa ?? 0) + 28_800) * 1000)
  return body.accessToken
}

interface DecodedClaims {
  sub: string
  aud: 'client' | 'admin'
  scope: 'full' | 'password-change'
  tv: number
  iat: number
  exp: number
  sid?: string
  ssa?: number
}

function decodeClaims(token: string): DecodedClaims {
  const [, payload] = token.split('.')
  assert(payload !== undefined)
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as DecodedClaims
}

function craftToken(secretHex: string, claims: object): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  const input = header + '.' + payload
  const signature = createHmac('sha256', Buffer.from(secretHex, 'hex')).update(input).digest('base64url')
  return input + '.' + signature
}

async function expectError(response: Response, status: number, envelope: object): Promise<void> {
  expect(response.status).toBe(status)
  expect(await response.json()).toEqual(envelope)
}

async function expectAdminList(response: Response): Promise<void> {
  expect(response.status).toBe(200)
  const users: unknown = await response.json()
  assert(Array.isArray(users))
  expect(users).toHaveLength(2)
  expect(users).toEqual(expect.arrayContaining([
    expect.objectContaining({
      id: expect.stringMatching(/^usr_[0-9a-f]{32}$/u) as string,
      username: 'admin', displayName: 'admin', role: 'admin', status: 'active', mustChangePassword: false,
    }),
    expect.objectContaining({
      id: 'usr_0123456789abcdef0123456789abcdef',
      username: 'member', displayName: '普通用户', role: 'user', status: 'active', mustChangePassword: false,
    }),
  ]))
}

describe('enterprise administrator authentication', () => {
  it('T49 admits an administrator session to user and model routes and serves the shell root', async () => {
    const fixture = await adminFixture()
    const token = await adminToken(await fixture.adminLogin(), false)

    await expectAdminList(await fixture.users(token))
    const models = await fixture.models(token)
    expect(models.status).toBe(200)
    expect(await models.json()).toEqual([])
    expect(fixture.readRows('SELECT id FROM refresh_tokens')).toEqual([])

    const shell = await fetch(fixture.origin + '/admin')
    expect(shell.status).toBe(200)
    const html = await shell.text()
    expect(html).toContain('管理后台')
    expect(html).toContain('src="/admin/assets/index.js"')

    const asset = await fetch(fixture.origin + '/admin/assets/index.js')
    expect(asset.status).toBe(200)
    expect(asset.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    const script = await asset.text()
    expect(script).toContain('/admin/users')
    expect(script).toContain('/admin/models')
  })

  it('T50 denies ordinary users at login, the management guard, and administrator password change', async () => {
    const fixture = await adminFixture()
    await expectError(await fixture.adminLogin(fixture.memberPassword, 'member'), 401, INVALID)
    await expectError(await fixture.adminLogin(randomBytes(24).toString('base64url'), 'member'), 401, INVALID)
    fixture.write("UPDATE users SET status = 'disabled' WHERE username = 'member'")
    await expectError(await fixture.adminLogin(fixture.memberPassword, 'member'), 401, INVALID)
    fixture.write("UPDATE users SET status = 'active' WHERE username = 'member'")
    expect(fixture.readRows('SELECT id FROM refresh_tokens')).toEqual([])
    const member = await accessBody(await fixture.post('/auth/login', { username: 'member', password: fixture.memberPassword, companyId: fixture.companyId }))
    const rows = fixture.readRows('SELECT id, revoked_at FROM refresh_tokens')
    await expectError(await fixture.users(member.accessToken), 401, UNAUTHORIZED)
    await expectError(await fixture.models(member.accessToken), 401, UNAUTHORIZED)
    await expectError(await fixture.change(fixture.memberPassword, randomBytes(24).toString('base64url'), member.accessToken),
      401, UNAUTHORIZED)
    expect(fixture.readRows('SELECT id, revoked_at FROM refresh_tokens')).toEqual(rows)

    const admin = await adminToken(await fixture.adminLogin(), false)
    await expectAdminList(await fixture.users(admin))
    fixture.write("UPDATE users SET role = 'user' WHERE username = 'admin'")
    await expectError(await fixture.users(admin), 403, ADMIN_REQUIRED)
    await expectError(await fixture.models(admin), 403, ADMIN_REQUIRED)
    await expectError(await fixture.change(fixture.initial, randomBytes(24).toString('base64url'), admin), 403, ADMIN_REQUIRED)
  })

  it('rejects an administrator token on client-scoped authentication routes', async () => {
    const fixture = await adminFixture()
    const admin = await adminToken(await fixture.adminLogin(), false)
    await expectError(await fixture.post('/auth/change-password', {
      oldPassword: fixture.initial, newPassword: randomBytes(24).toString('base64url'),
    }, admin), 401, UNAUTHORIZED)
    const clientKey = randomBytes(32).toString('base64url')
    fixture.write(`INSERT INTO client_keys (id, name, key_hash, last4, status, created_at) VALUES ('ck_admin_surface', 'test', '${createHash('sha256').update(clientKey).digest('hex')}', '${clientKey.slice(-4)}', 'active', ${START})`)
    const appSession = await fetch(fixture.origin + '/app/session', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + admin, 'x-dsh-client-key': clientKey },
    })
    expect(appSession.status).toBe(401)
    expect(await appSession.json()).toEqual(UNAUTHORIZED)
  })

  it('T51 rejects an expired administrator access token across guarded endpoints and returns the shell to login', async () => {
    const fixture = await adminFixture()
    const session = await accessBody(await fixture.adminLogin())

    fixture.advance(899_000)
    await expectAdminList(await fixture.users(session.accessToken))

    fixture.advance(61_000)
    await expectError(await fixture.users(session.accessToken), 401, TOKEN_EXPIRED)
    await expectError(await fixture.models(session.accessToken), 401, TOKEN_EXPIRED)
    await expectError(await fixture.change(fixture.initial, randomBytes(24).toString('base64url'), session.accessToken),
      401, TOKEN_EXPIRED)

    const url = fixture.origin + '/admin/users'
    expect((await fetch(url)).status).toBe(200)
    const dom = new JSDOM('', { url })
    const key = 'dsh.enterprise.admin'
    const { sessionStorage } = dom.window
    sessionStorage.setItem(key, JSON.stringify({ ...session, accessExpiresAt: Date.now() + 60_000 }))
    const request = fetch
    vi.stubGlobal('sessionStorage', sessionStorage)
    vi.stubGlobal('fetch', (path: string, init?: RequestInit) => request(new URL(path, url), init))
    try {
      // Computed paths keep the browser-only sources out of the Host type program.
      const source = (name: string): string => new URL('../admin-ui/src/' + name, import.meta.url).href
      const { api } = await import(source('api.ts')) as { api: (path: string) => Promise<unknown> }
      const { getSession, sessionNotice } = await import(source('session.ts')) as {
        getSession: () => unknown
        sessionNotice: () => string | undefined
      }
      expect(getSession()).toMatchObject({ accessToken: session.accessToken })
      await expect(api('/users')).rejects.toMatchObject({ status: 401, code: 'token_expired' })
      expect(getSession()).toBeUndefined()
      expect(sessionNotice()).toContain('登录已过期')
      expect(sessionStorage.getItem(key)).toBeNull()
    } finally {
      vi.unstubAllGlobals()
      dom.window.close()
    }
  })

  it('T52 admits both administrator sessions to the management API guard', async () => {
    const fixture = await adminFixture()
    const first = await adminToken(await fixture.adminLogin(), false)
    fixture.advance(1_000)
    const second = await adminToken(await fixture.adminLogin(), false)
    expect(second).not.toBe(first)

    for (const token of [first, second]) await expectAdminList(await fixture.users(token))
    expect(fixture.readRows('SELECT id FROM refresh_tokens')).toEqual([])
  })

  it('T53 isolates administrator failures per IP and unlocks after fifteen minutes', async () => {
    const fixture = await adminFixture()
    const wrong = randomBytes(24).toString('base64url')
    for (let attempt = 0; attempt < 4; attempt++) {
      await expectError(await fixture.adminLogin(wrong), 401, INVALID)
    }
    const failures = await Promise.all([fixture.adminLogin(wrong), fixture.adminLogin(wrong)])
    const failureBodies = await Promise.all(failures.map(response => response.json()))
    expect(failures.map(response => response.status).sort()).toEqual([401, 423])
    expect(failureBodies).toEqual(expect.arrayContaining([
      INVALID,
      { error: { code: 'account_locked', message: '账号已锁定', retryAfterSeconds: 900 } },
    ]))
    expect(fixture.readRows("SELECT failed_attempts, locked_until FROM users WHERE role = 'admin'"))
      .toEqual([{ failed_attempts: 0, locked_until: null }])

    await expectError(await fixture.adminLogin(), 423, {
      error: { code: 'account_locked', message: '账号已锁定', retryAfterSeconds: 900 },
    })
    await expectError(await fixture.adminLogin(wrong), 423, {
      error: { code: 'account_locked', message: '账号已锁定', retryAfterSeconds: 900 },
    })
    await adminToken(await fixture.adminLogin(fixture.initial, 'admin', '10.20.30.40'), false)
    await expectError(await fixture.adminLogin(), 423, {
      error: { code: 'account_locked', message: '账号已锁定', retryAfterSeconds: 900 },
    })
    fixture.advance(899_000)
    await expectError(await fixture.adminLogin(), 423, {
      error: { code: 'account_locked', message: '账号已锁定', retryAfterSeconds: 1 },
    })
    fixture.advance(1_000)
    await adminToken(await fixture.adminLogin(), false)
    expect(fixture.readRows("SELECT failed_attempts, locked_until FROM users WHERE role = 'admin'"))
      .toEqual([{ failed_attempts: 0, locked_until: null }])
    expect(fixture.readRows('SELECT id FROM refresh_tokens')).toEqual([])
  })

  it('keeps unlocked administrator failures for 24 hours and expires them lazily after that window', async () => {
    const fixture = await adminFixture()
    const wrong = randomBytes(24).toString('base64url')
    await expectError(await fixture.adminLogin(wrong), 401, INVALID)
    fixture.advance(61_000)
    for (let attempt = 0; attempt < 4; attempt++) {
      await expectError(await fixture.adminLogin(wrong), 401, INVALID)
    }
    await expectError(await fixture.adminLogin(), 423, {
      error: { code: 'account_locked', message: '账号已锁定', retryAfterSeconds: 900 },
    })
    fixture.advance(900_000)
    await adminToken(await fixture.adminLogin(), false)

    const expired = await adminFixture()
    await expectError(await expired.adminLogin(wrong), 401, INVALID)
    expired.advance(24 * 60 * 60 * 1000 + 1_000)
    for (let attempt = 0; attempt < 4; attempt++) {
      await expectError(await expired.adminLogin(wrong), 401, INVALID)
    }
    await adminToken(await expired.adminLogin(), false)
  })

  it('T6 rate-limits cross-IP administrator failures for untrusted IPs while trusted office IPs keep logging in', async () => {
    const fixture = await adminFixture()
    const wrong = randomBytes(24).toString('base64url')
    await adminToken(await fixture.adminLogin(fixture.initial, 'admin', '10.90.0.1'), false)
    for (let index = 0; index < 15; index++) {
      await expectError(await fixture.adminLogin(wrong, 'admin', '10.90.1.' + String(index + 1)), 401, INVALID)
    }
    const limitedBody = {
      error: { code: 'too_many_requests', message: '请求过于频繁，请稍后重试', retryAfterSeconds: 900 },
    }
    const limited = await fixture.adminLogin(fixture.initial, 'admin', '10.90.2.1')
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBe('900')
    expect(await limited.json()).toEqual(limitedBody)
    const limitedWrong = await fixture.adminLogin(wrong, 'admin', '10.90.2.2')
    expect(limitedWrong.status).toBe(429)
    expect(limitedWrong.headers.get('retry-after')).toBe('900')
    expect(await limitedWrong.json()).toEqual(limitedBody)
    for (let index = 0; index < 15; index++) {
      await expectError(await fixture.adminLogin(wrong, 'ghost-admin', '10.91.1.' + String(index + 1)), 401, INVALID)
    }
    const ghostLimited = await fixture.adminLogin(wrong, 'ghost-admin', '10.91.2.1')
    expect(ghostLimited.status).toBe(429)
    expect(ghostLimited.headers.get('retry-after')).toBe('900')
    expect(await ghostLimited.json()).toEqual(limitedBody)
    await adminToken(await fixture.adminLogin(fixture.initial, 'admin', '10.90.0.1'), false)
  })

  it('completes first and voluntary administrator changes without creating refresh records', async () => {
    const fixture = await adminFixture(true)
    const limited = await adminToken(await fixture.adminLogin(), true)
    await expectError(await fixture.users(limited), 403, {
      error: { code: 'password_change_required', message: '请先修改密码' },
    })
    const next = randomBytes(24).toString('base64url')
    const latest = randomBytes(24).toString('base64url')
    await expectError(await fixture.change(fixture.initial, fixture.initial, limited), 400, {
      error: { code: 'password_unchanged', message: '新密码不能与旧密码相同' },
    })
    await expectError(await fixture.change(randomBytes(24).toString('base64url'), next, limited), 401, INVALID)
    expect(fixture.readRows("SELECT failed_attempts, must_change_password FROM users WHERE role = 'admin'"))
      .toEqual([{ failed_attempts: 0, must_change_password: 1 }])

    const full = await adminToken(await fixture.change(fixture.initial, next, limited), false)
    await expectError(await fixture.change(fixture.initial, next, limited), 401, UNAUTHORIZED)
    const renewed = await adminToken(await fixture.change(next, latest, full), false)
    await expectError(await fixture.users(full), 401, UNAUTHORIZED)
    await expectAdminList(await fixture.users(renewed))
    expect(fixture.readRows("SELECT token_version, must_change_password, failed_attempts FROM users WHERE role = 'admin'"))
      .toEqual([{ token_version: 2, must_change_password: 0, failed_attempts: 0 }])
    expect(fixture.readRows('SELECT id FROM refresh_tokens')).toEqual([])
    await adminToken(await fixture.adminLogin(latest), false)
  })

  it('allows an administrator whose credential exceeds the maximum age to change password and resets its timestamp', async () => {
    const day = 86_400_000
    const fixture = await adminFixture()
    const full = await adminToken(await fixture.adminLogin(), false)
    fixture.write(`UPDATE users SET created_at = ${1_763_600_000_000 - 90 * day}, updated_at = ${1_763_600_000_000 - 90 * day}, password_changed_at = ${1_763_600_000_000 - 90 * day} WHERE username = 'admin'`)

    await expectError(await fixture.users(full), 403, {
      error: { code: 'password_change_required', message: '请先修改密码' },
    })
    const next = randomBytes(24).toString('base64url')
    const issued = await adminToken(await fixture.change(fixture.initial, next, full), false)
    await expectAdminList(await fixture.users(issued))
    expect(fixture.readRows(
      "SELECT password_changed_at AS changedAt, token_version AS tokenVersion FROM users WHERE username = 'admin'",
    )).toEqual([{ changedAt: 1_763_600_000_000, tokenVersion: 1 }])
  })

  it('rejects a short administrator replacement credential without mutating the account', async () => {
    const fixture = await adminFixture()
    const token = await adminToken(await fixture.adminLogin(), false)
    await expectError(await fixture.change(fixture.initial, 'short', token), 400, {
      error: { code: 'invalid_request', message: '请求参数无效', field: 'newPassword' },
    })
    expect(fixture.readRows("SELECT token_version FROM users WHERE username = 'admin'")).toEqual([{ token_version: 0 }])
  })

  it('renews administrator access tokens without rotating the session and revokes them on logout', async () => {
    const fixture = await adminFixture()
    const firstToken = await adminToken(await fixture.adminLogin(), false)
    const firstClaims = decodeClaims(firstToken)
    expect(firstClaims).toMatchObject({
      aud: 'admin', scope: 'full', iat: 1_763_600_000, exp: 1_763_600_900,
    })
    expect(firstClaims.ssa).toBe(firstClaims.iat)
    fixture.advance(600_000)
    const refreshed = await fixture.adminPost('/admin/api/auth/refresh', firstToken)
    expect(refreshed.status).toBe(200)
    const body = await refreshed.json() as {
      accessToken: string
      expiresIn: number
      accessExpiresAt: number
      expiresAt: number
      sessionExpiresAt: number
    }
    expect(body).toMatchObject({
      expiresIn: 900,
      accessExpiresAt: 1_763_601_500_000,
      expiresAt: 1_763_601_500_000,
      sessionExpiresAt: 1_763_628_800_000,
    })
    const secondClaims = decodeClaims(body.accessToken)
    expect(secondClaims).toMatchObject({
      sub: firstClaims.sub, aud: 'admin', scope: 'full', tv: 0,
      sid: firstClaims.sid, ssa: firstClaims.ssa, iat: 1_763_600_600, exp: 1_763_601_500,
    })
    const again = await fixture.adminPost('/admin/api/auth/refresh', firstToken, '{}')
    expect(again.status).toBe(200)
    await again.json()

    const loggedOut = await fixture.adminPost('/admin/api/auth/logout', firstToken, '{}')
    expect(loggedOut.status).toBe(200)
    expect(await loggedOut.json()).toEqual({ ok: true })
    for (const token of [firstToken, body.accessToken]) {
      await expectError(await fixture.adminPost('/admin/api/auth/refresh', token), 401, UNAUTHORIZED)
      await expectError(await fixture.adminPost('/admin/api/auth/logout', token), 401, UNAUTHORIZED)
    }
    await expectError(await fixture.users(firstToken), 401, UNAUTHORIZED)
    expect(fixture.readRows(
      "SELECT admin_user_id AS adminUserId, action, result FROM admin_audit_logs WHERE action = 'admin.logout'",
    )).toEqual([{ adminUserId: firstClaims.sub, action: 'admin.logout', result: 'ok' }])

    const getRefresh = await fetch(fixture.origin + '/admin/api/auth/refresh', { method: 'GET' })
    expect(getRefresh.status).toBe(405)
    expect(getRefresh.headers.get('allow')).toBe('POST')
    expect(await getRefresh.json()).toEqual({ error: { code: 'method_not_allowed', message: '不支持此请求方法' } })
    const getLogout = await fetch(fixture.origin + '/admin/api/auth/logout', { method: 'GET' })
    expect(getLogout.status).toBe(405)
    expect(getLogout.headers.get('allow')).toBe('POST')
    await expectError(await fixture.adminPost('/admin/api/auth/refresh'), 401, UNAUTHORIZED)
    await expectError(await fixture.adminPost('/admin/api/auth/logout'), 401, UNAUTHORIZED)
    fixture.advance(8 * 60 * 60 * 1000)
    await expectError(await fixture.adminPost('/admin/api/auth/refresh', firstToken), 401, TOKEN_EXPIRED)
  })

  it('allows a password_change-scoped administrator token to logout', async () => {
    const fixture = await adminFixture(true)
    const limited = await adminToken(await fixture.adminLogin(), true)
    const response = await fixture.adminPost('/admin/api/auth/logout', limited)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    await expectError(await fixture.adminPost('/admin/api/auth/refresh', limited), 401, UNAUTHORIZED)
  })

  it('rejects admin refresh for expired tokens, changed versions, unknown users, wrong surface, and the absolute session cap', async () => {
    const fixture = await adminFixture()
    const token = await adminToken(await fixture.adminLogin(), false)
    fixture.advance(900_000)
    await expectError(await fixture.adminPost('/admin/api/auth/refresh', token), 401, TOKEN_EXPIRED)
    await expectError(await fixture.adminPost('/admin/api/auth/logout', token), 401, TOKEN_EXPIRED)

    const second = await adminToken(await fixture.adminLogin(), false)
    fixture.write("UPDATE users SET token_version = token_version + 1 WHERE username = 'admin'")
    await expectError(await fixture.adminPost('/admin/api/auth/refresh', second), 401, UNAUTHORIZED)

    const secret = fixture.readRows("SELECT value FROM settings WHERE key = 'jwt_secret'")[0]?.['value']
    assert(typeof secret === 'string')
    const nowSec = 1_763_600_900
    const nonexistent = craftToken(secret, {
      sub: 'usr_' + '0'.repeat(32), aud: 'admin', scope: 'full', tv: 999,
      iat: nowSec, exp: nowSec + 900, sid: 'adm_' + 'b'.repeat(32), ssa: nowSec,
    })
    await expectError(await fixture.adminPost('/admin/api/auth/refresh', nonexistent), 401, UNAUTHORIZED)
    await expectError(await fixture.users(nonexistent), 401, UNAUTHORIZED)

    const member = await accessBody(await fixture.post('/auth/login', {
      username: 'member', password: fixture.memberPassword, companyId: fixture.companyId,
    }))
    await expectError(await fixture.adminPost('/admin/api/auth/refresh', member.accessToken), 401, UNAUTHORIZED)
    await expectError(await fixture.adminPost('/admin/api/auth/refresh', second + 'x'), 401, UNAUTHORIZED)

    const [adminRow] = fixture.readRows("SELECT id, token_version FROM users WHERE username = 'admin'")
    assert(adminRow !== undefined)
    fixture.advance(28_800_000 - 900_000)
    const absolute = craftToken(secret, {
      sub: adminRow['id'], aud: 'admin', scope: 'full', tv: adminRow['token_version'],
      iat: 1_763_600_000, exp: 1_763_640_000, sid: 'adm_' + 'c'.repeat(32), ssa: 1_763_600_000,
    })
    await expectError(await fixture.adminPost('/admin/api/auth/refresh', absolute), 401, TOKEN_EXPIRED)
  })

  it('rejects disabled and demoted administrators on refresh and logout', async () => {
    const disabled = await adminFixture()
    const token = await adminToken(await disabled.adminLogin(), false)
    disabled.write("UPDATE users SET status = 'disabled' WHERE username = 'admin'")
    await expectError(await disabled.adminPost('/admin/api/auth/refresh', token), 403, ACCOUNT_DISABLED)
    await expectError(await disabled.adminPost('/admin/api/auth/logout', token), 403, ACCOUNT_DISABLED)

    const demoted = await adminFixture()
    const demotedToken = await adminToken(await demoted.adminLogin(), false)
    demoted.write("UPDATE users SET role = 'user' WHERE username = 'admin'")
    await expectError(await demoted.adminPost('/admin/api/auth/refresh', demotedToken), 403, ADMIN_REQUIRED)
  })

  it('rejects refresh for restricted-scope or expired-credential administrator tokens', async () => {
    const restricted = await adminFixture(true)
    const limited = await adminToken(await restricted.adminLogin(), true)
    await expectError(await restricted.adminPost('/admin/api/auth/refresh', limited), 403, CHANGE_REQUIRED)

    const aged = await adminFixture()
    const full = await adminToken(await aged.adminLogin(), false)
    aged.write("UPDATE users SET created_at = 1755824000000, password_changed_at = 1755824000000 WHERE username = 'admin'")
    await expectError(await aged.adminPost('/admin/api/auth/refresh', full), 403, CHANGE_REQUIRED)
  })
})

describe('same-listener administration shell', () => {
  it('serves the Chinese HTML and local assets with conditional and HEAD responses', async () => {
    const { origin } = await adminFixture()
    const root = await fetch(origin + '/admin')
    expect(root.status).toBe(200)
    expect(root.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(root.headers.get('cache-control')).toBe('no-cache')
    expect(root.headers.get('x-content-type-options')).toBe('nosniff')
    expect(root.headers.get('content-security-policy')).toContain("default-src 'self'")
    const etag = root.headers.get('etag')
    assert(etag !== null)
    expect(etag).toMatch(/^W\//u)
    const html = await root.text()
    expect(html).toContain('lang="zh-CN"')
    expect(html).toContain('管理后台')
    expect(html).not.toMatch(/(?:src|href)="(?:https?:)?\/\//iu)
    // The policy forbids inline scripts, so every script must come from a file.
    expect(html).not.toMatch(/<script(?![^>]*\ssrc=)/iu)

    const conditional = await fetch(origin + '/admin', { headers: { 'if-none-match': etag } })
    expect(conditional.status).toBe(304)
    const head = await fetch(origin + '/admin/users', { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(await head.text()).toBe('')

    const references = [...html.matchAll(/(?:src|href)="([^"]+)"/gu)].map(match => match[1] ?? '')
    expect(references.some(path => path.endsWith('.js'))).toBe(true)
    expect(references.some(path => path.endsWith('.css'))).toBe(true)
    for (const path of references) {
      const response = await fetch(origin + path)
      expect(response.status, path).toBe(200)
      expect(response.headers.get('content-type'), path).not.toContain('text/html')
      if (path.endsWith('.css')) expect(await response.text()).not.toMatch(/@import|url\(\s*["']?(?:https?:)?\/\//iu)
      else await response.arrayBuffer()
    }
  })

  it.each(['/admin', '/admin/login', '/admin/queue', '/admin/users', '/admin/models', '/admin/api-keys',
    '/admin/settings', '/admin/audit'])('serves the application page at %s', async (path) => {
    const { origin } = await adminFixture()
    const response = await fetch(origin + path)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(await response.text()).toContain('<div id="root"></div>')
  })

  it('keeps missing APIs, asset requests, and traversal outside the page fallback', async () => {
    const { origin } = await adminFixture()
    const api = await fetch(origin + '/admin/api/users')
    await expectError(api, 401, UNAUTHORIZED)
    for (const path of ['/v1/missing', '/auth/missing', '/assets/missing.js']) {
      expect((await fetch(origin + path)).status).toBe(404)
    }
    expect((await fetch(origin + '/assets/%2e%2e%2fpackage.json')).status).toBe(403)
    const method = await fetch(origin, { method: 'POST' })
    expect(method.status).toBe(405)
    expect(method.headers.get('allow')).toBe('GET, HEAD')
  })

  it('includes the source static directory and locale files in the published package', async () => {
    const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { files: string[] }
    expect(manifest.files).toContain('static/**')
    expect(manifest.files).toContain('locale/*.json')
  })
})

describe('Enterprise server index lifecycle coverage', () => {
  function rawConfig(overrides: Partial<EnterpriseServerConfig> = {}): EnterpriseServerConfig {
    return {
      dbPath: ':memory:',
      bootstrapAdminUsername: 'admin',
      bootstrapAdminPassword: randomBytes(24).toString('base64url'),
      upstreamTimeoutMs: 30_000,
      maxJsonBodyBytes: 2_097_152,
      maxCsvBodyBytes: 10_485_760,
      cleanupIntervalMs: 86_400_000,
      releases: { maxArtifactBytes: 1_000_000, maxChunkBytes: 1_000_000, uploadTtlMs: 1_000 },
      clock: () => START,
      ...overrides,
    }
  }

  it('applies raw config defaults, maps a failing health probe to 503, and rejects non-loopback HTTP', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-index-defaults-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await ctx.plugin(Timer)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    let healthzResource: WebResource | undefined
    const originalRegister = ctx.webServer.register.bind(ctx.webServer)
    const registerSpy = vi.spyOn(ctx.webServer, 'register').mockImplementation((...args) => {
      const route = args[0]
      if (typeof route === 'object' && 'resource' in route && route.path === '/healthz') {
        healthzResource = route.resource
      }
      return originalRegister(...args)
    })
    try {
      const config = rawConfig({ dbPath: join(root, 'enterprise.sqlite') })
      delete config.hostedWeb
      delete config.downloads
      delete config.portalStaticDir
      delete config.adminStaticDir
      const server = new EnterpriseServer(ctx, config)
      await server[Service.init]()
    } finally {
      registerSpy.mockRestore()
    }
    assert(healthzResource !== undefined)
    await ctx.fiber.dispose()
    const health = await healthzResource(new Request('http://127.0.0.1/healthz'))
    expect(health.status).toBe(503)
    expect(await health.json()).toEqual({ ok: false })

    const nonLoopback = new Context()
    onTestFinished(async () => { await nonLoopback.fiber.dispose() })
    await nonLoopback.plugin(Timer)
    nonLoopback.provide('webServer', { protocol: 'http:', host: '203.0.113.5' } as never)
    await expect(nonLoopback.plugin(EnterpriseServer, EnterpriseServer.Config(rawConfig())))
      .rejects.toThrow('requires a loopback bind')
  }, 20_000)

  it('logs rejected hosted web idle reaper runs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-index-reaper-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const reaperSpy = vi.spyOn(HostedWebManager.prototype, 'reapIdleInstances').mockRejectedValue(new Error('reaper boom'))
    onTestFinished(() => { reaperSpy.mockRestore() })
    const warnings: string[] = []
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    ctx.logger.exporter({
      levels: { default: LoggerLevel.DEBUG },
      export(message) { warnings.push(String(message.args[0])) },
    })
    await ctx.plugin(Timer)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(EnterpriseServer, EnterpriseServer.Config(rawConfig({
      dbPath: join(root, 'enterprise.sqlite'),
      hostedWeb: {
        enabled: true, dataDir: join(root, 'hosted'), maxInstances: 1, idleTimeoutMs: 1, startupTimeoutMs: 1_000,
        gatewayBaseUrl: 'https://harness.jz', dshBinPath: '/bin/true',
        launcher: async () => { throw new Error('unused launcher') },
      },
    })))
    const deadline = Date.now() + 3_000
    while (!warnings.includes('Hosted web idle reaper failed') && Date.now() < deadline) {
      await new Promise(resolveDelay => setTimeout(resolveDelay, 25))
    }
    expect(warnings).toContain('Hosted web idle reaper failed')
  }, 20_000)

  it('logs refresh-token cleanup failures without aborting boot', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-index-cleanup-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const dbPath = join(root, 'enterprise.sqlite')
    const bootstrapPassword = randomBytes(24).toString('base64url')
    {
      using db = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin', bootstrapAdminPassword: bootstrapPassword })
      const adminId = db.prepare('SELECT id FROM users LIMIT 1').get()?.['id']
      assert(typeof adminId === 'string')
      db.prepare("INSERT INTO refresh_tokens (id, user_id, token_hash, created_at, last_used_at, revoked_at) VALUES ('rt_cleanup', ?, 'h', 0, 0, 0)").run(adminId)
      db.exec("CREATE TRIGGER fail_cleanup BEFORE DELETE ON refresh_tokens BEGIN SELECT RAISE(ABORT, 'cleanup boom'); END")
    }
    const warnings: string[] = []
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    ctx.logger.exporter({
      levels: { default: LoggerLevel.DEBUG },
      export(message) { warnings.push(String(message.args[0])) },
    })
    await ctx.plugin(Timer)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await ctx.plugin(EnterpriseServer, EnterpriseServer.Config(rawConfig({
      dbPath, bootstrapAdminPassword: bootstrapPassword, hostedWeb: { enabled: false }, downloads: { enabled: false },
    })))
    expect(warnings).toContain('Enterprise refresh-token cleanup failed')
  }, 20_000)
})
