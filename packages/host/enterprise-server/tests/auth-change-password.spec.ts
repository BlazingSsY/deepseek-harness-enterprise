/** Exercise forced and voluntary enterprise password changes over HTTP. */
import { randomBytes } from 'node:crypto'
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

const START = 1_763_600_000_000
const USERNAME = 'u3001'
const INVALID_CREDENTIALS = { error: { code: 'invalid_credentials', message: '账号名或密码错误' } }
const UNAUTHORIZED = { error: { code: 'unauthorized', message: '缺少有效的访问令牌' } }
const REFRESH_INVALID = { error: { code: 'refresh_token_invalid', message: '刷新令牌无效' } }

async function changeFixture(options: { active?: boolean; accessTtlSeconds?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-change-'))
  const ctx = new Context()
  onTestFinished(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  const initial = randomBytes(24).toString('base64url')
  const dbConfig = {
    dbPath: join(root, 'enterprise.sqlite'),
    bootstrapAdminUsername: USERNAME,
    bootstrapAdminPassword: initial,
  }
  {
    using db = await openEnterpriseDb(dbConfig)
    if (options.active === true) db.exec('UPDATE users SET must_change_password = 0')
    if (options.accessTtlSeconds !== undefined) {
      db.prepare("UPDATE settings SET value = ? WHERE key = 'access_ttl_seconds'").run(String(options.accessTtlSeconds))
    }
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

  function post(
    path: 'login' | 'change-password' | 'refresh', payload: object, accessToken?: string,
    headersOverride?: Record<string, string>,
  ): Promise<Response> {
    const headers = new Headers({ 'content-type': 'application/json; charset=utf-8', ...headersOverride })
    if (accessToken !== undefined) headers.set('authorization', 'Bearer ' + accessToken)
    return fetch(origin + '/auth/' + path, { method: 'POST', headers, body: JSON.stringify(payload) })
  }

  return {
    initial,
    origin,
    advance(ms: number) { now += ms },
    login(password = initial) { return post('login', { username: USERNAME, password }) },
    adminLogin(password = initial) {
      return fetch(origin + '/admin/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ username: USERNAME, password }),
      })
    },
    change(oldPassword: string, newPassword: string, accessToken?: string, ip?: string) {
      return post('change-password', { oldPassword, newPassword }, accessToken, ip === undefined ? undefined : { 'x-real-ip': ip })
    },
    adminChange(oldPassword: string, newPassword: string, accessToken: string, ip?: string) {
      const headers = new Headers({ 'content-type': 'application/json; charset=utf-8', authorization: 'Bearer ' + accessToken })
      if (ip !== undefined) headers.set('x-real-ip', ip)
      return fetch(origin + '/admin/api/change-password', {
        method: 'POST', headers, body: JSON.stringify({ oldPassword, newPassword }),
      })
    },
    refresh(refreshToken: string) { return post('refresh', { refreshToken }) },
    account() {
      using db = new DatabaseSync(dbConfig.dbPath, { readOnly: true })
      const row = db.prepare(
        'SELECT id, password_hash, must_change_password, password_changed_at, failed_attempts, locked_until, token_version FROM users WHERE username = ?',
      ).get(USERNAME)
      assert(row !== undefined)
      return row
    },
    write(sql: string) {
      using db = new DatabaseSync(dbConfig.dbPath, { timeout: 5_000 })
      db.exec(sql)
    },
    refreshRows() {
      using db = new DatabaseSync(dbConfig.dbPath, { readOnly: true })
      return db.prepare('SELECT id, user_id, revoked_at FROM refresh_tokens ORDER BY id').all()
    },
  }
}

async function accessBody(response: Response) {
  expect(response.status).toBe(200)
  const body: unknown = await response.json()
  assert(typeof body === 'object' && body !== null && 'accessToken' in body && typeof body.accessToken === 'string')
  expect(body.accessToken).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/u)
  return { ...body, accessToken: body.accessToken }
}

async function restrictedToken(response: Response): Promise<string> {
  const body = await accessBody(response)
  expect(body).toHaveProperty('mustChangePassword', true)
  expect(body).not.toHaveProperty('refreshToken')
  return body.accessToken
}

async function tokenSet(response: Response) {
  const body = await accessBody(response)
  expect(body).toHaveProperty('mustChangePassword', false)
  assert('refreshToken' in body && typeof body.refreshToken === 'string')
  expect(body.refreshToken).toMatch(/^[\w-]{43}$/u)
  return { ...body, refreshToken: body.refreshToken }
}

function claims(token: string): unknown {
  const [, payload] = token.split('.')
  assert(payload !== undefined)
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
}

function withInvalidSignature(token: string): string {
  const [header, payload, signature] = token.split('.')
  assert(header !== undefined && payload !== undefined && signature !== undefined)
  const first = signature.startsWith('A') ? 'B' : 'A'
  return [header, payload, first + signature.slice(1)].join('.')
}

async function expectError(response: Response, status: number, envelope: object): Promise<void> {
  expect(response.status).toBe(status)
  expect(await response.json()).toEqual(envelope)
}

describe('POST /auth/change-password', () => {
  it('T27 completes first change, issues full tokens, and replaces the stored hash', async () => {
    const fixture = await changeFixture()
    const next = randomBytes(24).toString('base64url')
    const before = fixture.account()
    const restricted = await restrictedToken(await fixture.login())

    const issued = await tokenSet(await fixture.change(fixture.initial, next, restricted))
    expect(issued).toMatchObject({ userId: before['id'], username: USERNAME })
    expect(claims(issued.accessToken)).toMatchObject({ sub: before['id'], scope: 'full', tv: 1 })
    const after = fixture.account()
    expect(after).toMatchObject({ must_change_password: 0, failed_attempts: 0, locked_until: null, token_version: 1 })
    const storedHash = after['password_hash']
    assert(typeof storedHash === 'string')
    expect(storedHash).not.toBe(before['password_hash'])
    expect(storedHash).toMatch(/^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/u)
    expect(storedHash.includes(next)).toBe(false)
    expect(fixture.refreshRows()).toMatchObject([{ user_id: before['id'], revoked_at: null }])

    await expectError(await fixture.login(), 401, INVALID_CREDENTIALS)
    await tokenSet(await fixture.login(next))
  })

  it('T28 rejects the same new password and preserves the first-change requirement', async () => {
    const fixture = await changeFixture()
    const restricted = await restrictedToken(await fixture.login())
    const before = fixture.account()

    await expectError(await fixture.change(fixture.initial, fixture.initial, restricted), 400, {
      error: { code: 'password_unchanged', message: '新密码不能与旧密码相同' },
    })
    expect(fixture.account()).toEqual(before)
    expect(fixture.refreshRows()).toEqual([])
    await restrictedToken(await fixture.login())
  })

  it('T29 rejects an incorrect old password without DB writes and rejects missing and forged authorization before writing', async () => {
    const fixture = await changeFixture()
    const restricted = await restrictedToken(await fixture.login())
    const before = fixture.account()
    const next = randomBytes(24).toString('base64url')
    const wrong = randomBytes(24).toString('base64url')

    await expectError(await fixture.change(wrong, next, restricted), 401, INVALID_CREDENTIALS)
    await expectError(await fixture.change(fixture.initial, next), 401, UNAUTHORIZED)
    await expectError(await fixture.change(fixture.initial, next, withInvalidSignature(restricted)), 401, UNAUTHORIZED)

    expect(fixture.account()).toEqual(before)
    expect(fixture.refreshRows()).toEqual([])
    await restrictedToken(await fixture.login())
  })

  it('T30 rejects replay of the original limited token after a successful change', async () => {
    const fixture = await changeFixture()
    const restricted = await restrictedToken(await fixture.login())
    const next = randomBytes(24).toString('base64url')

    await tokenSet(await fixture.change(fixture.initial, next, restricted))
    const changed = fixture.account()
    const refreshRows = fixture.refreshRows()
    await expectError(await fixture.change(fixture.initial, next, restricted), 401, UNAUTHORIZED)
    expect(fixture.account()).toEqual(changed)
    expect(fixture.refreshRows()).toEqual(refreshRows)
    await tokenSet(await fixture.login(next))
  })

  it('T31 commits exactly one competing password change and one token set', async () => {
    const fixture = await changeFixture()
    const restricted = await restrictedToken(await fixture.login())
    const candidates = [randomBytes(24).toString('base64url'), randomBytes(24).toString('base64url')]
    const results = await Promise.all(candidates.map(async candidate => ({
      candidate,
      response: await fixture.change(fixture.initial, candidate, restricted),
    })))
    expect(results.filter(result => result.response.status === 200)).toHaveLength(1)
    const winner = results.find(result => result.response.status === 200)
    const loser = results.find(result => result.response.status !== 200)
    assert(winner !== undefined && loser !== undefined)

    await tokenSet(winner.response)
    if (loser.response.status === 401) {
      await expectError(loser.response, 401, UNAUTHORIZED)
    } else {
      await expectError(loser.response, 409, {
        error: { code: 'conflict', message: '数据已变更，请重新读取后重试' },
      })
    }
    expect(fixture.account()).toMatchObject({ must_change_password: 0, failed_attempts: 0, locked_until: null, token_version: 1 })
    expect(fixture.refreshRows()).toMatchObject([{ revoked_at: null }])

    await expectError(await fixture.login(loser.candidate), 401, INVALID_CREDENTIALS)
    await tokenSet(await fixture.login(winner.candidate))
  })

  it('does not write DB failure state or lock login after repeated wrong old password changes', async () => {
    const fixture = await changeFixture({ accessTtlSeconds: 3600 })
    const restricted = await restrictedToken(await fixture.login())
    const before = fixture.account()
    const wrong = randomBytes(24).toString('base64url')
    const next = randomBytes(24).toString('base64url')

    for (let attempt = 0; attempt < 5; attempt++) {
      await expectError(await fixture.change(wrong, next, restricted), 401, INVALID_CREDENTIALS)
    }
    expect(fixture.account()).toEqual(before)
    expect(fixture.account()).toMatchObject({ failed_attempts: 0, locked_until: null, token_version: 0 })
    expect(fixture.refreshRows()).toEqual([])
    await restrictedToken(await fixture.login())
    const locked = await fixture.change(fixture.initial, next, restricted)
    await expectError(locked, 429, {
      error: { code: 'too_many_requests', message: '请求过于频繁，请稍后重试', retryAfterSeconds: 900 },
    })
    expect(locked.headers.get('retry-after')).toBe('900')
    fixture.advance(900_000)
    await tokenSet(await fixture.change(fixture.initial, next, restricted))
    expect(fixture.account()).toMatchObject({ failed_attempts: 0, locked_until: null, token_version: 1 })
  })

  it('rate-limits password changes per IP on both client and administrator routes with Retry-After', async () => {
    const clientFixture = await changeFixture({ accessTtlSeconds: 3600 })
    const restricted = await restrictedToken(await clientFixture.login())
    const wrong = randomBytes(24).toString('base64url')
    const next = randomBytes(24).toString('base64url')
    for (let attempt = 0; attempt < 5; attempt++) {
      await expectError(await clientFixture.change(wrong, next, restricted, '10.70.0.1'), 401, INVALID_CREDENTIALS)
    }
    for (let attempt = 5; attempt < 30; attempt++) {
      const locked = await clientFixture.change(wrong, next, restricted, '10.70.0.1')
      expect(locked.status).toBe(429)
      expect(locked.headers.get('retry-after')).toBe('900')
    }
    const limited = await clientFixture.change(wrong, next, restricted, '10.70.0.1')
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBe('60')
    expect(await limited.json()).toEqual({
      error: { code: 'too_many_requests', message: '请求过于频繁，请稍后重试', retryAfterSeconds: 60 },
    })

    const adminFixture = await changeFixture({ accessTtlSeconds: 3600 })
    const adminLogin = await adminFixture.adminLogin()
    expect(adminLogin.status).toBe(200)
    const adminBody: unknown = await adminLogin.json()
    assert(typeof adminBody === 'object' && adminBody !== null && 'accessToken' in adminBody && typeof adminBody.accessToken === 'string')
    const adminToken = adminBody.accessToken
    for (let attempt = 0; attempt < 5; attempt++) {
      await expectError(await adminFixture.adminChange(wrong, next, adminToken, '10.71.0.1'), 401, INVALID_CREDENTIALS)
    }
    for (let attempt = 5; attempt < 30; attempt++) {
      const locked = await adminFixture.adminChange(wrong, next, adminToken, '10.71.0.1')
      expect(locked.status).toBe(429)
      expect(locked.headers.get('retry-after')).toBe('900')
    }
    const adminLimited = await adminFixture.adminChange(wrong, next, adminToken, '10.71.0.1')
    expect(adminLimited.status).toBe(429)
    expect(adminLimited.headers.get('retry-after')).toBe('60')
    expect(await adminLimited.json()).toEqual({
      error: { code: 'too_many_requests', message: '请求过于频繁，请稍后重试', retryAfterSeconds: 60 },
    })
  })

  it('accepts a full token for voluntary change and invalidates old tokens from both devices', async () => {
    const fixture = await changeFixture({ active: true })
    const first = await tokenSet(await fixture.login())
    const second = await tokenSet(await fixture.login())
    const next = randomBytes(24).toString('base64url')
    fixture.advance(1_000)

    const issued = await tokenSet(await fixture.change(fixture.initial, next, first.accessToken))
    const rows = fixture.refreshRows()
    expect(rows.filter(row => row['revoked_at'] === 1_763_600_001_000)).toHaveLength(2)
    expect(rows.filter(row => row['revoked_at'] === null)).toHaveLength(1)
    expect(fixture.account()).toMatchObject({ token_version: 1 })
    for (const previous of [first, second]) {
      await expectError(await fixture.refresh(previous.refreshToken), 401, REFRESH_INVALID)
      await expectError(await fixture.change(next, fixture.initial, previous.accessToken), 401, UNAUTHORIZED)
    }
    await tokenSet(await fixture.refresh(issued.refreshToken))
  })

  it('accepts a full token at 90 days for a valid change and resets the credential change timestamp', async () => {
    const day = 86_400_000
    const fixture = await changeFixture({ active: true, accessTtlSeconds: 90 * 86_400 + 60 })
    fixture.write('UPDATE users SET created_at = 1763600000000, updated_at = 1763600000000, password_changed_at = 1763600000000')
    const original = await tokenSet(await fixture.login())
    fixture.advance(90 * day)

    const next = randomBytes(24).toString('base64url')
    const issued = await tokenSet(await fixture.change(fixture.initial, next, original.accessToken))
    expect(issued).toMatchObject({ mustChangePassword: false })
    expect(claims(issued.accessToken)).toMatchObject({ scope: 'full', tv: 1 })
    expect(fixture.account()).toMatchObject({
      must_change_password: 0,
      password_changed_at: 1_763_600_000_000 + 90 * day,
      token_version: 1,
    })
    await tokenSet(await fixture.login(next))
  })
})
