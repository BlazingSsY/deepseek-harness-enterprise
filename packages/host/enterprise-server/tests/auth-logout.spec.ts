/** Exercise device logout through the enterprise HTTP routes and SQLite. */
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
const DAY = 86_400_000

async function logoutFixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-logout-'))
  const ctx = new Context()
  onTestFinished(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  const username = 'logout-test'
  const bootstrapAdminPassword = randomBytes(24).toString('base64url')
  const dbConfig = { dbPath: join(root, 'enterprise.sqlite'), bootstrapAdminUsername: username, bootstrapAdminPassword }
  {
    using db = await openEnterpriseDb(dbConfig)
    db.prepare('UPDATE users SET must_change_password = 0 WHERE username = ?').run(username)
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

  function post(path: 'login' | 'refresh' | 'logout', body: object): Promise<Response> {
    return fetch(origin + '/auth/' + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(body),
    })
  }

  return {
    post,
    advance(ms: number) { now += ms },
    async login() {
      return readRefreshToken(await post('login', { username, password: bootstrapAdminPassword }))
    },
    tokens() {
      using db = new DatabaseSync(dbConfig.dbPath, { readOnly: true })
      return db.prepare('SELECT id, created_at, revoked_at, replaced_by FROM refresh_tokens ORDER BY created_at, id').all()
    },
  }
}

async function readRefreshToken(response: Response): Promise<string> {
  expect(response.status).toBe(200)
  const body: unknown = await response.json()
  assert(typeof body === 'object' && body !== null && 'refreshToken' in body && typeof body.refreshToken === 'string')
  return body.refreshToken
}

async function expectLoggedOut(response: Response): Promise<void> {
  expect(response.status).toBe(204)
  expect(await response.text()).toBe('')
}

async function expectRefreshRejected(response: Response): Promise<void> {
  expect(response.status).toBe(401)
  expect(await response.json()).toEqual({
    error: { code: 'refresh_token_invalid', message: '刷新令牌无效' },
  })
}

describe('POST /auth/logout', () => {
  it('T22 revokes one device and lets a second device refresh', async () => {
    const fixture = await logoutFixture()
    const first = await fixture.login()
    const second = await fixture.login()

    await expectLoggedOut(await fixture.post('logout', { refreshToken: first }))
    await expectRefreshRejected(await fixture.post('refresh', { refreshToken: first }))
    expect(await readRefreshToken(await fixture.post('refresh', { refreshToken: second }))).not.toBe(second)
  })

  it('T23 returns the same empty 204 for repeated and unknown tokens', async () => {
    const fixture = await logoutFixture()
    const first = await fixture.login()
    const second = await fixture.login()
    await expectLoggedOut(await fixture.post('logout', { refreshToken: first }))
    const before = fixture.tokens()

    fixture.advance(1_000)
    await expectLoggedOut(await fixture.post('logout', { refreshToken: first }))
    await expectLoggedOut(await fixture.post('logout', { refreshToken: randomBytes(32).toString('base64url') }))
    expect(fixture.tokens()).toEqual(before)
    expect(await readRefreshToken(await fixture.post('refresh', { refreshToken: second }))).not.toBe(second)
  })

  it('T24 records revocation of an expired token without changing the other device', async () => {
    const fixture = await logoutFixture()
    const expired = await fixture.login()
    fixture.advance(31 * DAY)
    const second = await fixture.login()

    await expectLoggedOut(await fixture.post('logout', { refreshToken: expired }))
    expect(fixture.tokens()).toMatchObject([
      { created_at: START, revoked_at: 1_766_278_400_000, replaced_by: null },
      { created_at: 1_766_278_400_000, revoked_at: null, replaced_by: null },
    ])
    expect(await readRefreshToken(await fixture.post('refresh', { refreshToken: second }))).not.toBe(second)
  })

  it('T25 rejects missing and empty token fields without writing to the database', async () => {
    const fixture = await logoutFixture()
    await fixture.login()
    const before = fixture.tokens()

    for (const body of [{}, { refreshToken: '' }]) {
      const response = await fixture.post('logout', body)
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({
        error: { code: 'invalid_request', message: '请求参数无效', field: 'refreshToken' },
      })
    }
    expect(fixture.tokens()).toEqual(before)
  })

  it('T26 leaves no active token when logout and refresh race', async () => {
    const fixture = await logoutFixture()
    const original = await fixture.login()
    fixture.advance(1_000)

    const [logout, refresh] = await Promise.all([
      fixture.post('logout', { refreshToken: original }),
      fixture.post('refresh', { refreshToken: original }),
    ])
    await expectLoggedOut(logout)
    if (refresh.status === 200) {
      const successor = await readRefreshToken(refresh)
      await expectRefreshRejected(await fixture.post('refresh', { refreshToken: successor }))
      expect(fixture.tokens()).toHaveLength(2)
    } else {
      await expectRefreshRejected(refresh)
      expect(fixture.tokens()).toHaveLength(1)
    }
    expect(fixture.tokens().filter(row => row['revoked_at'] === null)).toEqual([])
    await expectRefreshRejected(await fixture.post('refresh', { refreshToken: original }))
  })

  it('T26 reaches the latest successor when refresh commits before logout', async () => {
    const fixture = await logoutFixture()
    const original = await fixture.login()
    fixture.advance(1_000)
    const successor = await readRefreshToken(await fixture.post('refresh', { refreshToken: original }))
    fixture.advance(1_000)
    const latest = await readRefreshToken(await fixture.post('refresh', { refreshToken: successor }))
    fixture.advance(1_000)

    await expectLoggedOut(await fixture.post('logout', { refreshToken: original }))
    expect(fixture.tokens().map(row => row['revoked_at']).sort((a, b) => Number(a) - Number(b))).toEqual([
      1_763_600_001_000, 1_763_600_002_000, 1_763_600_003_000,
    ])
    await expectRefreshRejected(await fixture.post('refresh', { refreshToken: latest }))
  })
})
