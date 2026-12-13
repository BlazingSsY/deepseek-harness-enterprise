/** Exercise administrator authentication and the same-listener management shell. */
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { JSDOM } from 'jsdom'
import { assert, describe, expect, it, onTestFinished, vi } from 'vitest'
import { hashPassword } from '../src/crypto/password.ts'
import { openEnterpriseDb } from '../src/db/schema.ts'
import EnterpriseServer from '../src/index.ts'

const START = 1_763_600_000_000
const INVALID = { error: { code: 'invalid_credentials', message: '账号名或密码错误' } }
const ADMIN_REQUIRED = { error: { code: 'admin_required', message: '需要管理员权限' } }
const UNAUTHORIZED = { error: { code: 'unauthorized', message: '缺少有效的访问令牌' } }
const TOKEN_EXPIRED = { error: { code: 'token_expired', message: '访问令牌已过期' } }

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

  function post(path: string, data: object, token?: string): Promise<Response> {
    const headers = new Headers({ 'content-type': 'application/json; charset=utf-8' })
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
    adminLogin(password = initial, username = 'admin') { return post('/admin/api/login', { username, password }) },
    change(oldPassword: string, newPassword: string, token: string) {
      return post('/admin/api/change-password', { oldPassword, newPassword }, token)
    },
    users(token: string) { return fetch(origin + '/admin/api/users', { headers: { authorization: 'Bearer ' + token } }) },
    models(token: string) { return fetch(origin + '/admin/api/models', { headers: { authorization: 'Bearer ' + token } }) },
    readRows(sql: string) {
      using db = new DatabaseSync(dbConfig.dbPath, { readOnly: true })
      return db.prepare(sql).all()
    },
  }
}

async function accessBody(response: Response) {
  expect(response.status).toBe(200)
  const body: unknown = await response.json()
  assert(typeof body === 'object' && body !== null && 'accessToken' in body && typeof body.accessToken === 'string')
  return { ...body, accessToken: body.accessToken }
}

async function adminToken(response: Response, mustChangePassword: boolean): Promise<string> {
  const body = await accessBody(response)
  expect(body).toMatchObject({ username: 'admin', displayName: 'admin', mustChangePassword })
  expect(body).not.toHaveProperty('refreshToken')
  expect(body).not.toHaveProperty('refreshExpiresAt')
  const [, payload] = body.accessToken.split('.')
  assert(payload !== undefined)
  const claims: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  expect(claims).toHaveProperty('scope', mustChangePassword ? 'password-change' : 'full')
  return body.accessToken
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

    const shell = await fetch(fixture.origin)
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
    await expectError(await fixture.adminLogin(fixture.memberPassword, 'member'), 403, ADMIN_REQUIRED)
    expect(fixture.readRows('SELECT id FROM refresh_tokens')).toEqual([])
    const member = await accessBody(await fixture.post('/auth/login', { username: 'member', password: fixture.memberPassword, companyId: fixture.companyId }))
    const rows = fixture.readRows('SELECT id, revoked_at FROM refresh_tokens')
    await expectError(await fixture.users(member.accessToken), 403, ADMIN_REQUIRED)
    await expectError(await fixture.models(member.accessToken), 403, ADMIN_REQUIRED)
    await expectError(await fixture.change(fixture.memberPassword, randomBytes(24).toString('base64url'), member.accessToken),
      403, ADMIN_REQUIRED)
    expect(fixture.readRows('SELECT id, revoked_at FROM refresh_tokens')).toEqual(rows)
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

  it('T53 counts two admitted failures at the threshold and unlocks after fifteen minutes', async () => {
    const fixture = await adminFixture()
    const wrong = randomBytes(24).toString('base64url')
    for (let attempt = 0; attempt < 4; attempt++) {
      await expectError(await fixture.adminLogin(wrong), 401, INVALID)
    }
    const failures = await Promise.all([fixture.adminLogin(wrong), fixture.adminLogin(wrong)])
    for (const response of failures) await expectError(response, 401, INVALID)
    expect(fixture.readRows("SELECT failed_attempts, locked_until FROM users WHERE role = 'admin'"))
      .toEqual([{ failed_attempts: 6, locked_until: 1_763_600_900_000 }])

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
      .toEqual([{ failed_attempts: 1, must_change_password: 1 }])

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
})

describe('same-listener administration shell', () => {
  it('serves the Chinese HTML and local assets with conditional and HEAD responses', async () => {
    const { origin } = await adminFixture()
    const root = await fetch(origin)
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

    const conditional = await fetch(origin, { headers: { 'if-none-match': etag } })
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
