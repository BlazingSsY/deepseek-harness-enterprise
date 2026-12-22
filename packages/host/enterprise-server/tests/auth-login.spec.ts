/** Exercise the enterprise login route over HTTP with its real SQLite database. */
import { createHmac, randomBytes, scryptSync } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { assert, describe, expect, it, onTestFinished } from 'vitest'
import { openEnterpriseDb } from '../src/db/schema.ts'
import { verifyJwt } from '../src/crypto/jwt.ts'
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
    login(username: string, password: string, company?: string, ip?: string) {
      const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8' }
      if (ip !== undefined) headers['x-real-ip'] = ip
      return fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(company === undefined ? { username, password } : { username, password, companyId: company }),
      })
    },
    adminLogin(username: string, password: string) {
      return fetch(ctx.webServer.getOrigin() + '/admin/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ username, password }),
      })
    },
    write(sql: string) {
      using db = new DatabaseSync(dbConfig.dbPath, { timeout: 5_000 })
      db.exec(sql)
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
      sub: USER_ID, aud: 'client', scope: 'full', tv: 0, iat: 1_763_600_000, exp: 1_763_600_900,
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
      passwordChangeReason: 'initial',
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

  it('requires a change at exactly 90 days and keeps a user usable at 89 days and 23 hours', async () => {
    const fixture = await loginFixture()
    const day = 86_400_000
    fixture.advance(90 * day - 3_600_000)
    const beforeDeadline = await fixture.login('u1001', fixture.password, fixture.companyId)
    expect(beforeDeadline.status).toBe(200)
    const beforeBody: unknown = await beforeDeadline.json()
    expect(beforeBody).toMatchObject({ mustChangePassword: false, refreshToken: REFRESH_TOKEN })
    expect(beforeBody).not.toHaveProperty('passwordChangeReason')
    expect(jwtClaims((beforeBody as { accessToken: unknown }).accessToken)).toMatchObject({ scope: 'full' })

    fixture.advance(3_600_000)
    const atDeadline = await fixture.login('u1001', fixture.password, fixture.companyId)
    expect(atDeadline.status).toBe(200)
    const atBody: unknown = await atDeadline.json()
    expect(atBody).toMatchObject({ mustChangePassword: true, passwordChangeReason: 'expired' })
    expect(atBody).not.toHaveProperty('refreshToken')
    expect(atBody).not.toHaveProperty('refreshExpiresAt')
    expect(jwtClaims((atBody as { accessToken: unknown }).accessToken)).toMatchObject({ scope: 'password-change' })
    expect(fixture.readRows('SELECT id FROM refresh_tokens')).toHaveLength(1)
  })

  it('returns initial and expired passwordChangeReason for administrators on both login surfaces', async () => {
    const fixture = await loginFixture()
    const initialAdmin = await fixture.adminLogin('admin', fixture.bootstrapAdminPassword)
    expect(initialAdmin.status).toBe(200)
    const initialBody: unknown = await initialAdmin.json()
    expect(initialBody).toMatchObject({ mustChangePassword: true, passwordChangeReason: 'initial' })
    expect(initialBody).not.toHaveProperty('refreshToken')

    const day = 86_400_000
    fixture.write("UPDATE users SET must_change_password = 0, created_at = 1763600000000, updated_at = 1763600000000, password_changed_at = 1763600000000 WHERE username = 'admin'")
    fixture.advance(90 * day - 1)
    const stillValid = await fixture.login('admin', fixture.bootstrapAdminPassword)
    expect(stillValid.status).toBe(200)
    const stillBody: unknown = await stillValid.json()
    expect(stillBody).toMatchObject({ mustChangePassword: false })
    expect(stillBody).not.toHaveProperty('passwordChangeReason')

    fixture.advance(1)
    const expiredAdmin = await fixture.adminLogin('admin', fixture.bootstrapAdminPassword)
    expect(expiredAdmin.status).toBe(200)
    const expiredBody: unknown = await expiredAdmin.json()
    expect(expiredBody).toMatchObject({ mustChangePassword: true, passwordChangeReason: 'expired' })
    expect(expiredBody).not.toHaveProperty('refreshToken')
    expect(jwtClaims((expiredBody as { accessToken: unknown }).accessToken)).toMatchObject({ scope: 'password-change' })
  })

  it('T7 returns the same 401 for a wrong password and an unknown username and locks both identically', async () => {
    const fixture = await loginFixture()
    const lockedBody = { error: { code: 'account_locked', message: '账号已锁定', retryAfterSeconds: 900 } }
    for (const username of ['u1001', 'nobody']) {
      for (let attempt = 1; attempt <= 5; attempt++) {
        const response = await fixture.login(username, fixture.wrongPassword)
        expect(response.status).toBe(401)
        expect(await response.json()).toEqual(INVALID_CREDENTIALS)
      }
      const sixth = await fixture.login(username, username === 'u1001' ? fixture.password : fixture.wrongPassword)
      expect(sixth.status).toBe(423)
      expect(await sixth.json()).toEqual(lockedBody)
      const lockedAgain = await fixture.login(username, fixture.wrongPassword)
      expect(lockedAgain.status).toBe(423)
      expect(await lockedAgain.json()).toEqual(lockedBody)
    }
    expect(fixture.readRows("SELECT locked_until FROM users WHERE username = 'u1001'")).toEqual([{ locked_until: null }])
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
    const locked = await fixture.login('u1001', fixture.password, fixture.companyId)
    expect(locked.status).toBe(423)
    expect(await locked.json()).toEqual({
      error: { code: 'account_locked', message: '账号已锁定', retryAfterSeconds: 900 },
    })
    const lockedWrong = await fixture.login('u1001', fixture.wrongPassword, fixture.companyId)
    expect(lockedWrong.status).toBe(423)
    expect(await lockedWrong.json()).toEqual({
      error: { code: 'account_locked', message: '账号已锁定', retryAfterSeconds: 900 },
    })

    const otherIp = await fixture.login('u1001', fixture.password, fixture.companyId, '10.0.0.9')
    expect(otherIp.status).toBe(200)
    const token: unknown = expect.any(String)
    expect(await otherIp.json()).toMatchObject({ accessToken: token, refreshToken: token })

    fixture.advance(899_000)
    const stillLocked = await fixture.login('u1001', fixture.password, fixture.companyId)
    expect(stillLocked.status).toBe(423)
    expect(await stillLocked.json()).toEqual({
      error: { code: 'account_locked', message: '账号已锁定', retryAfterSeconds: 1 },
    })

    fixture.advance(2_000)
    const unlocked = await fixture.login('u1001', fixture.password, fixture.companyId)
    expect(unlocked.status).toBe(200)
    expect(await unlocked.json()).toMatchObject({ accessToken: token, refreshToken: token })
  })

  it('requires a company selection and rejects a mismatched company for client logins', async () => {
    const fixture = await loginFixture()
    const missing = await fixture.login('u1001', fixture.password)
    expect(missing.status).toBe(400)
    expect(await missing.json()).toEqual({ error: { code: 'company_required', message: '请选择单位' } })
    const mismatch = await fixture.login('u1001', fixture.password, 'cmp_wrong')
    expect(mismatch.status).toBe(403)
    expect(await mismatch.json()).toEqual({ error: { code: 'company_mismatch', message: '所选单位与账号所属单位不匹配' } })
  })

  it('T9 resets four failures on success and allows four more 401 responses', async () => {
    const fixture = await loginFixture()
    for (let attempt = 0; attempt < 4; attempt++) {
      const response = await fixture.login('u1001', fixture.wrongPassword)
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual(INVALID_CREDENTIALS)
    }

    const success = await fixture.login('u1001', fixture.password, fixture.companyId)
    expect(success.status).toBe(200)
    await success.json()

    for (let attempt = 0; attempt < 4; attempt++) {
      const response = await fixture.login('u1001', fixture.wrongPassword)
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual(INVALID_CREDENTIALS)
    }
    const stillAllowed = await fixture.login('u1001', fixture.password, fixture.companyId)
    expect(stillAllowed.status).toBe(200)
    await stillAllowed.json()

    for (let attempt = 0; attempt < 5; attempt++) {
      const response = await fixture.login('u1001', fixture.wrongPassword)
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual(INVALID_CREDENTIALS)
    }
    const locked = await fixture.login('u1001', fixture.password, fixture.companyId)
    expect(locked.status).toBe(423)
    expect(await locked.json()).toEqual({
      error: { code: 'account_locked', message: '账号已锁定', retryAfterSeconds: 900 },
    })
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
    const bodies = await Promise.all(responses.map(response => response.json()))
    expect(responses.map(response => response.status).sort()).toEqual([401, 423])
    expect(bodies).toEqual(expect.arrayContaining([
      INVALID_CREDENTIALS,
      { error: { code: 'account_locked', message: '账号已锁定', retryAfterSeconds: 900 } },
    ]))
    const locked = await fixture.login('u1001', fixture.password, fixture.companyId)
    expect(locked.status).toBe(423)
    expect(await locked.json()).toEqual({
      error: { code: 'account_locked', message: '账号已锁定', retryAfterSeconds: 900 },
    })
    const lockedWrong = await fixture.login('u1001', fixture.wrongPassword, fixture.companyId)
    expect(lockedWrong.status).toBe(423)
    expect(await lockedWrong.json()).toEqual({
      error: { code: 'account_locked', message: '账号已锁定', retryAfterSeconds: 900 },
    })
    expect(fixture.readRows('SELECT id FROM refresh_tokens')).toEqual([])
  })

  it('does not apply cross-IP global throttling to client-scope employee logins', async () => {
    const fixture = await loginFixture()
    for (let index = 1; index <= 20; index++) {
      const response = await fixture.login('u1001', fixture.wrongPassword, undefined, '10.20.0.' + String(index))
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual(INVALID_CREDENTIALS)
    }
    const freshIp = await fixture.login('u1001', fixture.password, fixture.companyId, '10.20.0.21')
    expect(freshIp.status).toBe(200)
    const token: unknown = expect.any(String)
    expect(await freshIp.json()).toMatchObject({ accessToken: token, refreshToken: token })
  })

  it('rejects access tokens whose audience metadata is missing, malformed, or cross-surface', async () => {
    const fixture = await loginFixture()
    const secret = fixture.readRows("SELECT value FROM settings WHERE key = 'jwt_secret'")[0]?.['value']
    assert(typeof secret === 'string')
    const craft = (claims: object): string => {
      const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
      const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
      const input = header + '.' + payload
      const signature = createHmac('sha256', Buffer.from(secret, 'hex')).update(input).digest('base64url')
      return input + '.' + signature
    }
    const base = { sub: USER_ID, scope: 'full', tv: 0, iat: 1_763_600_000, exp: 1_763_600_900 }
    const sid = 'adm_' + 'a'.repeat(32)
    for (const claims of [
      base,
      { ...base, aud: 'other' },
      { ...base, aud: 'admin' },
      { ...base, aud: 'admin', sid },
      { ...base, aud: 'admin', ssa: base.iat },
      { ...base, aud: 'admin', sid: 'adm_bad', ssa: base.iat },
      { ...base, aud: 'admin', sid, ssa: 'bad' },
      { ...base, aud: 'admin', sid, ssa: 0 },
      { ...base, aud: 'admin', sid, ssa: base.iat + 1 },
      { ...base, aud: 'client', sid },
      { ...base, aud: 'client', ssa: base.iat },
    ]) {
      expect(verifyJwt(craft(claims), secret)).toBeUndefined()
    }
    expect(verifyJwt(craft({ ...base, aud: 'client' }), secret)).toMatchObject({ aud: 'client' })
    expect(verifyJwt(craft({ ...base, aud: 'admin', sid, ssa: base.iat }), secret)).toMatchObject({
      aud: 'admin', sid, ssa: base.iat,
    })
    const craftRaw = (rawHeader: string, rawPayload: string): string => {
      const header = Buffer.from(rawHeader).toString('base64url')
      const payload = Buffer.from(rawPayload).toString('base64url')
      const input = header + '.' + payload
      const signature = createHmac('sha256', Buffer.from(secret, 'hex')).update(input).digest('base64url')
      return input + '.' + signature
    }
    expect(verifyJwt(craftRaw('{bad', JSON.stringify({ ...base, aud: 'client' })), secret)).toBeUndefined()
    expect(verifyJwt(craftRaw(JSON.stringify({ alg: 'none', typ: 'JWT' }), JSON.stringify({ ...base, aud: 'client' })), secret))
      .toBeUndefined()
  })
})
