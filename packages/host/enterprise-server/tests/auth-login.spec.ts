/** Exercise the enterprise login route over HTTP with its real SQLite database. */
import { randomBytes, scryptSync } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { assert, describe, expect, it, onTestFinished } from 'vitest'
import { openEnterpriseDb } from '../src/db/schema.ts'
import EnterpriseServer from '../src/index.ts'

const USER_ID = 'usr_0123456789abcdef0123456789abcdef'
const START = 1_763_600_000_000
const INVALID_CREDENTIALS = { error: { code: 'invalid_credentials', message: '账号名或密码错误' } }
const JWT: unknown = expect.stringMatching(/^[\w-]+\.[\w-]+\.[\w-]+$/u)
const REFRESH_TOKEN: unknown = expect.stringMatching(/^[\w-]{43}$/u)

function fixtureCompanyId(dbPath: string): [string | undefined] {
  using db = new DatabaseSync(dbPath, { readOnly: true })
  const companyId = db.prepare("SELECT company_id AS companyId FROM users WHERE username = 'u1001'").get()?.['companyId']
  assert(typeof companyId === 'string')
  return [companyId]
}

async function loginFixture(status: 'active' | 'disabled' = 'active') {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-login-'))
  const ctx = new Context()
  onTestFinished(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  const bootstrapAdminPassword = randomBytes(24).toString('base64url')
  const password = randomBytes(24).toString('base64url')
  const wrongPassword = randomBytes(24).toString('base64url')
  const dbConfig = { dbPath: join(root, 'enterprise.sqlite'), bootstrapAdminUsername: 'admin', bootstrapAdminPassword }
  const salt = randomBytes(16)
  const digest = scryptSync(password, salt, 64, { N: 16_384, r: 8, p: 1 })
  {
    using db = await openEnterpriseDb(dbConfig)
    const companyId = db.prepare('SELECT id FROM companies LIMIT 1').get()?.['id']
    const departmentId = db.prepare('SELECT id FROM departments LIMIT 1').get()?.['id']
    assert(typeof companyId === 'string' && typeof departmentId === 'string')
    db.prepare(`
      INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department,
        password_hash, role, status, must_change_password, failed_attempts, locked_until,
        token_version, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'C1', ?, 'D1', ?, 'user', ?, 0, 0, NULL, 0, ?, ?)
    `).run(USER_ID, 'u1001', '张三', '1001', companyId, departmentId,
      ['scrypt', 16_384, 8, 1, salt.toString('hex'), digest.toString('hex')].join('$'), status, START, START)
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
  const url = ctx.webServer.getOrigin() + '/auth/login'
  const [companyId] = fixtureCompanyId(dbConfig.dbPath)

  return {
    password,
    wrongPassword,
    bootstrapAdminPassword,
    companyId,
    advance(ms: number) { now += ms },
    login(username: string, password: string, company?: string) {
      return fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(company === undefined ? { username, password } : { username, password, companyId: company }),
      })
    },
    readRows(sql: string) {
      using db = new DatabaseSync(dbConfig.dbPath, { readOnly: true })
      return db.prepare(sql).all()
    },
    lockState() {
      using db = new DatabaseSync(dbConfig.dbPath, { readOnly: true })
      return db.prepare("SELECT failed_attempts, locked_until FROM users WHERE username = 'u1001'").get()
    },
  }
}

function jwtClaims(token: unknown): unknown {
  assert(typeof token === 'string')
  const [, claims] = token.split('.')
  assert(claims !== undefined)
  return JSON.parse(Buffer.from(claims, 'base64url').toString('utf8'))
}

describe('POST /auth/login', () => {
  it('T6 returns the stored identity and full tokens for a user who has changed their password', async () => {
    const fixture = await loginFixture()
    const response = await fixture.login('u1001', fixture.password, fixture.companyId)

    expect(response.status).toBe(200)
    const body: unknown = await response.json()
    const [companyId] = fixture.readRows('SELECT id FROM companies LIMIT 1').map(row => row['id'])
    expect(body).toEqual({
      userId: USER_ID,
      accessToken: JWT,
      accessExpiresAt: 1_763_600_900_000,
      refreshToken: REFRESH_TOKEN,
      refreshExpiresAt: 1_766_192_000_000,
      mustChangePassword: false,
      username: 'u1001',
      displayName: '张三',
      employeeNo: '1001',
      companyId,
      company: 'C1',
      department: 'D1',
    })
    assert(typeof body === 'object' && body !== null && 'accessToken' in body && 'refreshToken' in body)
    assert(typeof body.refreshToken === 'string')
    const refreshDigest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body.refreshToken))
    expect(jwtClaims(body.accessToken)).toEqual({
      sub: USER_ID, scope: 'full', tv: 0, iat: 1_763_600_000, exp: 1_763_600_900,
    })
    expect(fixture.readRows('SELECT user_id, token_hash FROM refresh_tokens')).toEqual([{
      user_id: USER_ID,
      token_hash: Buffer.from(refreshDigest).toString('hex'),
    }])
  })

  it('returns the existing administrator identity and a password-change token on first login', async () => {
    const fixture = await loginFixture()
    const [admin] = fixture.readRows("SELECT id FROM users WHERE username = 'admin'")
    const response = await fixture.login('admin', fixture.bootstrapAdminPassword)

    expect(response.status).toBe(200)
    const body: unknown = await response.json()
    const [adminRow] = fixture.readRows("SELECT id, employee_no AS employeeNo, company_id AS companyId, company, department FROM users WHERE username = 'admin'")
    expect(body).toEqual({
      userId: admin?.['id'],
      accessToken: JWT,
      accessExpiresAt: 1_763_600_900_000,
      mustChangePassword: true,
      username: 'admin',
      displayName: 'admin',
      employeeNo: adminRow?.['employeeNo'],
      companyId: adminRow?.['companyId'],
      company: adminRow?.['company'],
      department: adminRow?.['department'],
    })
    assert(typeof body === 'object' && body !== null && 'accessToken' in body)
    expect(jwtClaims(body.accessToken)).toMatchObject({ sub: admin?.['id'], scope: 'password-change' })
    expect(fixture.readRows('SELECT id FROM refresh_tokens')).toEqual([])
  })

  it('T7 returns the same 401 for a wrong password and an unknown username', async () => {
    const fixture = await loginFixture()
    for (const username of ['u1001', 'nobody']) {
      const response = await fixture.login(username, fixture.wrongPassword)
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual(INVALID_CREDENTIALS)
    }
    expect(fixture.lockState()).toEqual({ failed_attempts: 1, locked_until: null })
    expect(fixture.readRows("SELECT id FROM users WHERE username = 'nobody'")).toEqual([])
    expect(fixture.readRows('SELECT id FROM refresh_tokens')).toEqual([])
  })

  it('T8 locks after the fifth failure and clears the lock after expiry and a correct password', async () => {
    const fixture = await loginFixture()
    for (let attempt = 1; attempt <= 5; attempt++) {
      const response = await fixture.login('u1001', fixture.wrongPassword)
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual(INVALID_CREDENTIALS)
    }
    expect(fixture.lockState()).toEqual({ failed_attempts: 5, locked_until: 1_763_600_900_000 })

    const locked = await fixture.login('u1001', fixture.password)
    expect(locked.status).toBe(423)
    expect(await locked.json()).toEqual({
      error: { code: 'account_locked', message: '账号已锁定', retryAfterSeconds: 900 },
    })
    fixture.advance(899_000)
    const stillLocked = await fixture.login('u1001', fixture.password)
    expect(stillLocked.status).toBe(423)
    expect(await stillLocked.json()).toEqual({
      error: { code: 'account_locked', message: '账号已锁定', retryAfterSeconds: 1 },
    })
    expect(fixture.lockState()).toEqual({ failed_attempts: 5, locked_until: 1_763_600_900_000 })

    fixture.advance(2_000)
    const unlocked = await fixture.login('u1001', fixture.password, fixture.companyId)
    expect(unlocked.status).toBe(200)
    const token: unknown = expect.any(String)
    expect(await unlocked.json()).toMatchObject({ accessToken: token, refreshToken: token })
    expect(fixture.lockState()).toEqual({ failed_attempts: 0, locked_until: null })
  })

  it('T9 resets four failures on success and allows four more 401 responses', async () => {
    const fixture = await loginFixture()
    for (let attempt = 0; attempt < 4; attempt++) {
      const response = await fixture.login('u1001', fixture.wrongPassword)
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual(INVALID_CREDENTIALS)
    }
    expect(fixture.lockState()).toEqual({ failed_attempts: 4, locked_until: null })

    const success = await fixture.login('u1001', fixture.password, fixture.companyId)
    expect(success.status).toBe(200)
    await success.json()
    expect(fixture.lockState()).toEqual({ failed_attempts: 0, locked_until: null })

    for (let attempt = 0; attempt < 4; attempt++) {
      const response = await fixture.login('u1001', fixture.wrongPassword)
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual(INVALID_CREDENTIALS)
    }
    expect(fixture.lockState()).toEqual({ failed_attempts: 4, locked_until: null })
  })

  it('T10 rejects the correct password of a disabled user and masks a wrong password', async () => {
    const fixture = await loginFixture('disabled')
    const wrong = await fixture.login('u1001', fixture.wrongPassword)
    expect(wrong.status).toBe(401)
    expect(await wrong.json()).toEqual(INVALID_CREDENTIALS)

    const response = await fixture.login('u1001', fixture.password)
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: { code: 'account_disabled', message: '账号已停用' } })
    expect(fixture.lockState()).toEqual({ failed_attempts: 0, locked_until: null })
    expect(fixture.readRows('SELECT id FROM refresh_tokens')).toEqual([])
  })

  it('T13 counts both concurrent failures at the lock threshold', async () => {
    const fixture = await loginFixture()
    for (let attempt = 0; attempt < 4; attempt++) {
      const response = await fixture.login('u1001', fixture.wrongPassword)
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual(INVALID_CREDENTIALS)
    }

    const responses = await Promise.all([
      fixture.login('u1001', fixture.wrongPassword),
      fixture.login('u1001', fixture.wrongPassword),
    ])
    for (const response of responses) {
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual(INVALID_CREDENTIALS)
    }
    expect(fixture.lockState()).toEqual({ failed_attempts: 6, locked_until: 1_763_600_900_000 })
    const locked = await fixture.login('u1001', fixture.password)
    expect(locked.status).toBe(423)
    expect(await locked.json()).toEqual({
      error: { code: 'account_locked', message: '账号已锁定', retryAfterSeconds: 900 },
    })
    expect(fixture.readRows('SELECT id FROM refresh_tokens')).toEqual([])
  })
})
