/** Exercise security settings through the enterprise HTTP listener and SQLite. */
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { assert, describe, expect, it, onTestFinished } from 'vitest'
import { hashPassword } from '../src/crypto/password.ts'
import { openEnterpriseDb } from '../src/db/schema.ts'
import {
  listAdminModels, listAdminUsers, queryAdminAuditLogs, readAdminOverview, readAuthSetting, readPasswordMaxAgeDays,
  readProviderDisplayName, readUpstreamTimeoutMs, rotateUpstreamKeys, writeSecuritySettings, type SecuritySettings,
} from '../src/db/repository.ts'
import EnterpriseServer from '../src/index.ts'

const START = 1_763_600_000_000
const PATH = '/admin/api/settings'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-settings-'))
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
  const memberHash = hashPassword(memberPassword)
  const dbPath = join(root, 'enterprise.sqlite')
  const dbConfig = { dbPath, bootstrapAdminUsername: 'admin', bootstrapAdminPassword: initial }
  const clientKey = randomBytes(32).toString('base64url')
  let companyId: string | undefined
  {
    using db = await openEnterpriseDb(dbConfig)
    db.exec("UPDATE users SET must_change_password = 0 WHERE username = 'admin'")
    const rawCompanyId = db.prepare('SELECT id FROM companies LIMIT 1').get()?.['id']
    companyId = typeof rawCompanyId === 'string' ? rawCompanyId : undefined
    const departmentId = db.prepare('SELECT id FROM departments LIMIT 1').get()?.['id']
    assert(typeof companyId === 'string' && typeof departmentId === 'string')
    const insert = db.prepare(`
      INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department, password_hash,
        role, status, must_change_password, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'C1', ?, 'D1', ?, ?, 'active', ?, ?, ?)
    `)
    insert.run('usr_11111111111111111111111111111111', 'u1001', '张三', 'u1001', companyId, departmentId, memberHash, 'user', 0, START, START)
    insert.run('usr_22222222222222222222222222222222', 'limited', '首次登录', 'limited', companyId, departmentId, memberHash, 'admin', 1, START, START)
    insert.run('usr_33333333333333333333333333333333', 'admin2', '第二管理员', 'admin2', companyId, departmentId, memberHash, 'admin', 0, START, START)
    insert.run('usr_44444444444444444444444444444444', 'u2001', '李四', 'u2001', companyId, departmentId, memberHash, 'user', 0, START, START)
    db.prepare(`
      INSERT INTO client_keys (id, name, key_hash, last4, status, created_at)
      VALUES ('ck_0000000000000001', 'Fixture', ?, ?, 'active', ?)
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
  }))
  const origin = ctx.webServer.getOrigin()

  function request(path: string, method = 'GET', token?: string, body?: object): Promise<Response> {
    const headers = new Headers()
    if (token !== undefined) headers.set('authorization', 'Bearer ' + token)
    if (body !== undefined) headers.set('content-type', 'application/json')
    return fetch(origin + path, { method, headers, body: body === undefined ? null : JSON.stringify(body) })
  }

  return {
    origin,
    request,
    login(username: string, audience: 'admin' | 'client', credential = username === 'admin' ? initial : memberPassword) {
      return request(audience === 'admin' ? '/admin/api/login' : '/auth/login', 'POST', undefined,
        { username, password: credential, ...(audience === 'client' && companyId !== undefined ? { companyId } : {}) })
    },
    advance(ms: number) { now += ms },
    models(token: string) {
      return fetch(origin + '/v1/models', { headers: { authorization: 'Bearer ' + token, 'x-dsh-client-key': clientKey } })
    },
    readRows(sql: string) {
      using db = new DatabaseSync(dbPath, { readOnly: true })
      return db.prepare(sql).all()
    },
  }
}

async function accessToken(response: Response): Promise<string> {
  expect(response.status).toBe(200)
  const body: unknown = await response.json()
  assert(typeof body === 'object' && body !== null && 'accessToken' in body && typeof body.accessToken === 'string')
  return body.accessToken
}

async function expectError(response: Response, status: number, code: string, field?: string): Promise<void> {
  expect(response.status).toBe(status)
  expect(await response.json()).toEqual({
    error: { code, message: expect.any(String) as string, ...(field === undefined ? {} : { field }) },
  })
}

const DEFAULTS = {
  lockThreshold: 5, lockSeconds: 900, accessTtlSeconds: 900, refreshTtlSeconds: 2_592_000, upstreamTimeoutMs: 30_000,
  passwordMaxAgeDays: 90, providerDisplayName: '机载',
}

async function readSettings(response: Response): Promise<unknown> {
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toBe('no-store')
  return response.json()
}

async function checkLock(server: Awaited<ReturnType<typeof fixture>>, failures: number, retryAfterSeconds: number) {
  const wrong = randomBytes(24).toString('base64url')
  for (let attempt = 1; attempt <= failures; attempt++) {
    await expectError(await server.login('u1001', 'client', wrong), 401, 'invalid_credentials')
  }
  const locked = await server.login('u1001', 'client')
  expect(locked.status).toBe(423)
  expect(await locked.json()).toEqual({
    error: { code: 'account_locked', message: expect.any(String) as string, retryAfterSeconds },
  })
}

describe('enterprise security settings administration', () => {
  it('T80 applies the new threshold and lock duration to subsequent login attempts', async () => {
    const server = await fixture()
    const admin = await accessToken(await server.login('admin', 'admin'))
    expect(await readSettings(await server.request(PATH, 'GET', admin))).toEqual(DEFAULTS)
    expect(await readSettings(await server.request(PATH, 'PATCH', admin, { lockThreshold: 3, lockSeconds: 25 })))
      .toEqual({ ...DEFAULTS, lockThreshold: 3, lockSeconds: 25 })
    await checkLock(server, 3, 25)
    server.advance(25_000)
    await accessToken(await server.login('u1001', 'client'))
  })

  it('T81 applies the new access lifetime to newly issued tokens through S8', async () => {
    const server = await fixture()
    const admin = await accessToken(await server.login('admin', 'admin'))
    const prior = await accessToken(await server.login('u1001', 'client'))
    expect((await server.request(PATH, 'PATCH', admin, { accessTtlSeconds: 300 })).status).toBe(200)
    const issued = await accessToken(await server.login('u1001', 'client'))
    server.advance(299_000)
    expect((await server.models(issued)).status).toBe(200)
    server.advance(61_000)
    await expectError(await server.models(issued), 401, 'token_expired')
    expect((await server.models(prior)).status).toBe(200)
  })

  it('T82 rejects invalid values and unknown fields without applying the valid portion or exposing JWT material', async () => {
    const server = await fixture()
    const admin = await accessToken(await server.login('admin', 'admin'))
    const signingKey = server.readRows("SELECT value FROM settings WHERE key = 'jwt_secret'")[0]?.['value']
    assert(typeof signingKey === 'string')
    for (const [field, value] of [
      ['lockThreshold', 0], ['lockSeconds', -1], ['accessTtlSeconds', 0], ['refreshTtlSeconds', 'abc'],
      ['lockSeconds', 2.5], ['refreshTtlSeconds', 9_007_199_254_740_992],
      ['upstreamTimeoutMs', 4_999], ['upstreamTimeoutMs', 600_001], ['upstreamTimeoutMs', 30_000.5],
      ['passwordMaxAgeDays', 0], ['passwordMaxAgeDays', -1], ['passwordMaxAgeDays', 3651], ['passwordMaxAgeDays', '90'],
    ] as const) {
      await expectError(await server.request(PATH, 'PATCH', admin, { [field]: value }), 400, 'invalid_request', field)
    }
    const rejected = await server.request(PATH, 'PATCH', admin, { lockThreshold: 3, jwt_secret: signingKey })
    expect(rejected.status).toBe(400)
    const wire = await rejected.text()
    expect(wire.includes(signingKey)).toBe(false)
    expect(JSON.parse(wire)).toEqual({ error: { code: 'invalid_request', message: expect.any(String) as string } })
    expect(server.readRows("SELECT value FROM settings WHERE key = 'jwt_secret'")[0]?.['value'] === signingKey).toBe(true)
    expect(await readSettings(await server.request(PATH, 'GET', admin))).toEqual(DEFAULTS)
  })

  it('T83 keeps an identical repeated submission idempotent', async () => {
    const server = await fixture()
    const admin = await accessToken(await server.login('admin', 'admin'))
    for (let request = 0; request < 2; request++) {
      expect(await readSettings(await server.request(PATH, 'PATCH', admin, { lockThreshold: 3 })))
        .toEqual({ ...DEFAULTS, lockThreshold: 3 })
    }
    expect(await readSettings(await server.request(PATH, 'GET', admin))).toEqual({ ...DEFAULTS, lockThreshold: 3 })
  })

  it('T84 commits each concurrent settings update as a whole and applies the final policy', async () => {
    const server = await fixture()
    const admin1 = await accessToken(await server.login('admin', 'admin'))
    const admin2 = await accessToken(await server.login('admin2', 'admin'))
    const first = { lockThreshold: 3, lockSeconds: 30 }
    const second = { lockThreshold: 4, lockSeconds: 40 }
    const [one, two] = await Promise.all([
      server.request(PATH, 'PATCH', admin1, first), server.request(PATH, 'PATCH', admin2, second),
    ])
    expect(await readSettings(one)).toEqual({ ...DEFAULTS, ...first })
    expect(await readSettings(two)).toEqual({ ...DEFAULTS, ...second })
    const latest = await readSettings(await server.request(PATH, 'GET', admin1))
    expect([{ ...DEFAULTS, ...first }, { ...DEFAULTS, ...second }]).toContainEqual(latest)
    expect(await readSettings(await server.request(PATH, 'GET', admin2))).toEqual(latest)
    assert(typeof latest === 'object' && latest !== null && 'lockThreshold' in latest)
    if (latest.lockThreshold === 3) await checkLock(server, 3, 30)
    else await checkLock(server, 4, 40)
  })

  it('T86 accepts a single failure and a one-minute access lifetime through S8', async () => {
    const server = await fixture()
    const admin = await accessToken(await server.login('admin', 'admin'))
    expect(await readSettings(await server.request(PATH, 'PATCH', admin, { lockThreshold: 1, accessTtlSeconds: 60 })))
      .toEqual({ ...DEFAULTS, lockThreshold: 1, accessTtlSeconds: 60 })
    await checkLock(server, 1, 900)
    const issued = await accessToken(await server.login('u2001', 'client'))
    expect((await server.models(issued)).status).toBe(200)
    server.advance(61_000)
    await expectError(await server.models(issued), 401, 'token_expired')
  })

  it('applies a one-second refresh lifetime to issuance and rotation', async () => {
    const server = await fixture()
    const admin = await accessToken(await server.login('admin', 'admin'))
    expect((await server.request(PATH, 'PATCH', admin, { refreshTtlSeconds: 1 })).status).toBe(200)
    const response = await server.login('u1001', 'client')
    expect(response.status).toBe(200)
    const issued: unknown = await response.json()
    assert(typeof issued === 'object' && issued !== null && 'refreshToken' in issued && typeof issued.refreshToken === 'string')
    expect(issued).toHaveProperty('refreshExpiresAt', 1_763_600_001_000)
    server.advance(999)
    const rotated = await server.request('/auth/refresh', 'POST', undefined, { refreshToken: issued.refreshToken })
    expect(rotated.status).toBe(200)
    const body: unknown = await rotated.json()
    assert(typeof body === 'object' && body !== null && 'refreshToken' in body && typeof body.refreshToken === 'string')
    expect(body).toHaveProperty('refreshExpiresAt', 1_763_600_001_999)
    server.advance(1_000)
    await expectError(await server.request('/auth/refresh', 'POST', undefined, { refreshToken: body.refreshToken }),
      401, 'refresh_token_invalid')
  })

  it('keeps derived deadlines usable at the largest accepted values', async () => {
    const server = await fixture()
    const admin = await accessToken(await server.login('admin', 'admin'))
    const maximum = 9_007_199_254_740_991
    const policy = { lockThreshold: 1, lockSeconds: maximum, accessTtlSeconds: maximum, refreshTtlSeconds: maximum }
    expect(await readSettings(await server.request(PATH, 'PATCH', admin, policy))).toEqual({ ...DEFAULTS, ...policy })

    const renewed = await server.login('admin', 'admin')
    expect(renewed.status).toBe(200)
    const body: unknown = await renewed.json()
    assert(typeof body === 'object' && body !== null && 'accessToken' in body && typeof body.accessToken === 'string')
    expect(body).toHaveProperty('accessExpiresAt', 1_763_628_800_000)
    expect(body).toHaveProperty('sessionExpiresAt', 1_763_628_800_000)
    expect(await readSettings(await server.request(PATH, 'GET', body.accessToken))).toEqual({ ...DEFAULTS, ...policy })

    const member = await server.login('u1001', 'client')
    expect(member.status).toBe(200)
    expect(await member.json()).toHaveProperty('refreshExpiresAt', 1_766_192_000_000)
    const wrong = randomBytes(24).toString('base64url')
    await expectError(await server.login('u2001', 'client', wrong), 401, 'invalid_credentials')
    expect((await server.login('u2001', 'client')).status).toBe(423)
  })

  it('accepts the inclusive password maximum age range and persists it into settings', async () => {
    const server = await fixture()
    const admin = await accessToken(await server.login('admin', 'admin'))
    for (const passwordMaxAgeDays of [1, 90, 3650]) {
      expect(await readSettings(await server.request(PATH, 'PATCH', admin, { passwordMaxAgeDays })))
        .toEqual({ ...DEFAULTS, passwordMaxAgeDays })
    }
    expect(server.readRows("SELECT value FROM settings WHERE key = 'password_max_age_days'")).toEqual([{ value: '3650' }])
  })

  it('accepts the inclusive upstream timeout range and persists it into settings', async () => {
    const server = await fixture()
    const admin = await accessToken(await server.login('admin', 'admin'))
    for (const upstreamTimeoutMs of [5_000, 600_000]) {
      expect(await readSettings(await server.request(PATH, 'PATCH', admin, { upstreamTimeoutMs })))
        .toEqual({ ...DEFAULTS, upstreamTimeoutMs })
    }
    expect(server.readRows("SELECT value FROM settings WHERE key = 'upstream_timeout_ms'")).toEqual([{ value: '600000' }])
  })

  it('requires a current full administrator token and serves the settings shell asset', async () => {
    const server = await fixture()
    const expired = await accessToken(await server.login('admin', 'admin'))
    server.advance(900_000)
    const member = await accessToken(await server.login('u1001', 'client'))
    const limited = await accessToken(await server.login('limited', 'admin'))
    for (const [token, status, code] of [
      [undefined, 401, 'unauthorized'], [expired, 401, 'token_expired'],
      [member, 401, 'unauthorized'], [limited, 403, 'password_change_required'],
    ] as const) {
      await expectError(await server.request(PATH, 'GET', token), status, code)
      await expectError(await server.request(PATH, 'PATCH', token, { lockThreshold: 1 }), status, code)
    }
    const admin = await accessToken(await server.login('admin', 'admin'))
    expect(await readSettings(await server.request(PATH, 'GET', admin))).toEqual(DEFAULTS)

    const page = await fetch(server.origin + '/admin/settings')
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('src="/admin/assets/index.js"')
    const view = await fetch(server.origin + '/admin/assets/index.js')
    expect(view.status).toBe(200)
    expect(view.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(await view.text()).toContain('/settings')
  })

  it('rejects malformed setting bodies, unsupported methods, and overview methods', async () => {
    const server = await fixture()
    const admin = await accessToken(await server.login('admin', 'admin'))
    const malformed = await fetch(server.origin + PATH, {
      method: 'PATCH',
      headers: { authorization: 'Bearer ' + admin, 'content-type': 'application/json' },
      body: '{',
    })
    await expectError(malformed, 400, 'invalid_request')
    const method = await server.request(PATH, 'DELETE', admin)
    expect(method.status).toBe(405)
    expect(method.headers.get('allow')).toBe('GET, PATCH, PUT')
    const overview = await server.request('/admin/api/overview', 'POST', admin)
    expect(overview.status).toBe(405)
    expect(overview.headers.get('allow')).toBe('GET')
  })

  it('covers repository setting fallbacks, user filters, model grants, audit queries, overview, and rotation', async () => {
    const db = await openEnterpriseDb({
      dbPath: ':memory:', bootstrapAdminUsername: 'admin', bootstrapAdminPassword: randomBytes(24).toString('base64url'),
    })
    try {
      db.exec('PRAGMA ignore_check_constraints = ON')
      db.exec("DELETE FROM settings WHERE key = 'jwt_secret'")
      expect(() => readAuthSetting(db, 'jwt_secret')).toThrow(/Missing enterprise authentication setting/u)
      db.exec("DELETE FROM settings WHERE key = 'provider_display_name'")
      expect(readProviderDisplayName(db, 'fallback')).toBe('fallback')
      db.prepare("INSERT INTO settings (key, value) VALUES ('provider_display_name', '   ')").run()
      expect(readProviderDisplayName(db, 'fallback')).toBe('fallback')
      db.prepare("UPDATE settings SET value = ? WHERE key = 'provider_display_name'").run('x'.repeat(65))
      expect(readProviderDisplayName(db, 'fallback')).toBe('fallback')
      db.prepare("UPDATE settings SET value = 'Provider' WHERE key = 'provider_display_name'").run()
      expect(readProviderDisplayName(db, 'fallback')).toBe('Provider')

      db.exec("DELETE FROM settings WHERE key = 'upstream_timeout_ms'")
      expect(readUpstreamTimeoutMs(db, 1234)).toBe(1234)
      db.prepare("INSERT INTO settings (key, value) VALUES ('upstream_timeout_ms', 'abc')").run()
      expect(readUpstreamTimeoutMs(db, 1234)).toBe(1234)
      db.prepare("UPDATE settings SET value = '0' WHERE key = 'upstream_timeout_ms'").run()
      expect(readUpstreamTimeoutMs(db, 1234)).toBe(1234)
      db.prepare("UPDATE settings SET value = '999' WHERE key = 'upstream_timeout_ms'").run()
      expect(readUpstreamTimeoutMs(db, 1234)).toBe(999)

      db.exec("DELETE FROM settings WHERE key = 'password_max_age_days'")
      expect(readPasswordMaxAgeDays(db, 90)).toBe(90)
      db.prepare("INSERT INTO settings (key, value) VALUES ('password_max_age_days', 'abc')").run()
      expect(readPasswordMaxAgeDays(db, 90)).toBe(90)
      db.prepare("UPDATE settings SET value = '0' WHERE key = 'password_max_age_days'").run()
      expect(readPasswordMaxAgeDays(db, 90)).toBe(90)
      db.prepare("UPDATE settings SET value = '3651' WHERE key = 'password_max_age_days'").run()
      expect(readPasswordMaxAgeDays(db, 90)).toBe(90)
      db.prepare("UPDATE settings SET value = '30' WHERE key = 'password_max_age_days'").run()
      expect(readPasswordMaxAgeDays(db, 90)).toBe(30)

      const undefinedPatch: Partial<SecuritySettings> = {}
      Object.defineProperty(undefinedPatch, 'lockThreshold', { value: undefined, enumerable: true })
      writeSecuritySettings(db, undefinedPatch)

      expect(listAdminUsers(db, {})).toHaveLength(1)
      const departmentId = db.prepare('SELECT id FROM departments LIMIT 1').get()?.['id']
      assert(typeof departmentId === 'string')
      expect(listAdminUsers(db, { departmentId })).toHaveLength(1)
      expect(listAdminUsers(db, { departmentId: '' })).toHaveLength(1)

      db.exec('PRAGMA foreign_keys = OFF')
      db.prepare(`
        INSERT INTO models (
          id, display_name, description, upstream_base_url, upstream_api_key, upstream_model, context_length,
          supports_tools, supports_image, supports_reasoning, status, visibility, updated_at
        ) VALUES ('M', NULL, '', 'https://upstream.test/v1', 'key', 'm', 1000, 0, 0, 0, 'online', 'companies', ?)
      `).run(START)
      db.prepare("INSERT INTO model_grants (model_id, company_id) VALUES ('M', 'cmp_missing')").run()
      expect(listAdminModels(db)[0]?.grantedCompanies).toEqual([{ id: 'cmp_missing', name: 'cmp_missing' }])
      expect(queryAdminAuditLogs(db, {}, 10, 0).total).toBe(0)

      db.exec('DELETE FROM model_grants; DELETE FROM models; DELETE FROM refresh_tokens; DELETE FROM client_keys; DELETE FROM users')
      const overview = readAdminOverview(db, START)
      expect(overview.counts.models).toEqual({ total: 0, online: 0, offline: 0 })
      expect(overview.counts.users).toEqual({ total: 0, active: 0, locked: 0, mustChangePassword: 0 })
      expect(rotateUpstreamKeys(db, [], 'key', null, START)).toBe(0)
    } finally {
      db.close()
    }
  })
})
