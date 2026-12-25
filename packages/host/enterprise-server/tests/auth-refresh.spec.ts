/** Exercise refresh rotation over HTTP with the enterprise service and SQLite. */
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { Context, LoggerLevel } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { assert, describe, expect, it, onTestFinished } from 'vitest'
import { openEnterpriseDb } from '../src/db/schema.ts'
import EnterpriseServer from '../src/index.ts'

const START = 1_763_600_000_000
const DAY = 86_400_000
const INVALID_TOKEN = { error: { code: 'refresh_token_invalid', message: '刷新令牌无效' } }

async function refreshFixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-refresh-'))
  const ctx = new Context()
  onTestFinished(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  const bootstrapAdminPassword = randomBytes(24).toString('base64url')
  const dbConfig = { dbPath: join(root, 'enterprise.sqlite'), bootstrapAdminUsername: 'u1001', bootstrapAdminPassword }
  const db = await openEnterpriseDb(dbConfig)
  onTestFinished(() => { db.close() })
  db.exec("UPDATE users SET role = 'user', display_name = '张三', company = 'C1', department = 'D1', must_change_password = 0")
  const userId = db.prepare('SELECT id FROM users').get()?.['id']
  assert(typeof userId === 'string')
  const companyId = db.prepare("SELECT company_id FROM users WHERE username = 'u1001'").get()?.['company_id']
  assert(typeof companyId === 'string')

  const logs: string[] = []
  ctx.logger.exporter({
    levels: { default: LoggerLevel.DEBUG },
    export(message) { logs.push(inspect(message.args, { depth: null })) },
  })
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

  function post(path: 'login' | 'refresh', body: object): Promise<Response> {
    return fetch(origin + '/auth/' + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(body),
    })
  }

  return {
    db,
    userId,
    companyId,
    logs,
    advance(ms: number) { now += ms },
    async login() {
      const response = await post('login', { username: 'u1001', password: bootstrapAdminPassword, companyId })
      return (await readTokenSet(response)).refreshToken
    },
    refresh(body: { refreshToken?: string }) {
      return post('refresh', body)
    },
  }
}

async function readTokenSet(response: Response): Promise<{ refreshToken: string }> {
  expect(response.status).toBe(200)
  const body: unknown = await response.json()
  assert(typeof body === 'object' && body !== null && 'refreshToken' in body && typeof body.refreshToken === 'string')
  expect(body.refreshToken).toMatch(/^[A-Za-z0-9_-]{43}$/u)
  return { ...body, refreshToken: body.refreshToken }
}

async function expectInvalidToken(response: Response): Promise<void> {
  expect(response.status).toBe(401)
  expect(await response.json()).toEqual(INVALID_TOKEN)
}

describe('POST /auth/refresh', () => {
  it('T16 keeps the successor chain alive for a grace-window replay and revokes it after the window expires', async () => {
    const fixture = await refreshFixture()
    const original = await fixture.login()
    fixture.advance(1_000)
    fixture.db.exec("UPDATE users SET display_name = '李四', company = 'C2', department = 'D2'")

    const rotated = await readTokenSet(await fixture.refresh({ refreshToken: original }))
    expect(rotated.refreshToken).not.toBe(original)
    expect(rotated).toMatchObject({
      userId: fixture.userId,
      username: 'u1001',
      displayName: '李四',
      company: 'C2',
      department: 'D2',
      mustChangePassword: false,
      accessExpiresAt: 1_763_600_901_000,
      refreshExpiresAt: 1_766_192_000_000,
    })
    // (a) Replay inside the 5s grace window rejects only the old token; the successor remains active.
    await expectInvalidToken(await fixture.refresh({ refreshToken: original }))
    const successor = await readTokenSet(await fixture.refresh({ refreshToken: rotated.refreshToken }))
    expect(successor.refreshToken).not.toBe(rotated.refreshToken)

    // (b) Replay after the grace window revokes the entire retained chain.
    fixture.advance(6_000)
    await expectInvalidToken(await fixture.refresh({ refreshToken: original }))
    await expectInvalidToken(await fixture.refresh({ refreshToken: successor.refreshToken }))
    expect(fixture.db.prepare('SELECT revoked_at FROM refresh_tokens WHERE revoked_at IS NOT NULL ORDER BY revoked_at').all())
      .toEqual([
        { revoked_at: 1_763_600_001_000 },
        { revoked_at: 1_763_600_001_000 },
        { revoked_at: 1_763_600_007_000 },
      ])
  })

  it('T18 refreshes at 29 days and revokes tokens idle for exactly 30 days or longer', async () => {
    const fixture = await refreshFixture()
    const beforeExpiry = await fixture.login()
    const atExpiry = await fixture.login()
    const afterExpiry = await fixture.login()

    fixture.advance(29 * DAY)
    await readTokenSet(await fixture.refresh({ refreshToken: beforeExpiry }))
    fixture.advance(DAY)
    await expectInvalidToken(await fixture.refresh({ refreshToken: atExpiry }))
    fixture.advance(DAY)
    await expectInvalidToken(await fixture.refresh({ refreshToken: afterExpiry }))

    expect(fixture.db.prepare('SELECT revoked_at FROM refresh_tokens WHERE revoked_at IS NOT NULL AND replaced_by IS NULL ORDER BY revoked_at').all())
      .toEqual([{ revoked_at: 1_766_192_000_000 }, { revoked_at: 1_766_278_400_000 }])
    expect(fixture.db.prepare('SELECT count(*) AS count FROM refresh_tokens WHERE revoked_at IS NULL').get())
      .toEqual({ count: 1 })
  })

  it('T19 reports the disabled account before rejecting its old token after reactivation', async () => {
    const fixture = await refreshFixture()
    const original = await fixture.login()
    fixture.db.exec("UPDATE users SET status = 'disabled'")
    fixture.db.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
      .run(START, fixture.userId)

    const disabled = await fixture.refresh({ refreshToken: original })
    expect(disabled.status).toBe(403)
    expect(await disabled.json()).toEqual({ error: { code: 'account_disabled', message: '账号已停用' } })
    fixture.db.exec("UPDATE users SET status = 'active'")
    await expectInvalidToken(await fixture.refresh({ refreshToken: original }))
    expect(await fixture.login()).not.toBe(original)
  })

  it('T20 rejects empty, fabricated, and missing tokens without logging submitted credentials', async () => {
    const fixture = await refreshFixture()
    const fabricated = randomBytes(32).toString('base64url')

    await expectInvalidToken(await fixture.refresh({ refreshToken: '' }))
    await expectInvalidToken(await fixture.refresh({ refreshToken: fabricated }))
    const missing = await fixture.refresh({})
    expect(missing.status).toBe(400)
    expect(await missing.json()).toEqual({
      error: { code: 'invalid_request', message: '请求参数无效', field: 'refreshToken' },
    })
    expect(fixture.logs.some(line => line.includes(fabricated))).toBe(false)
    expect(fixture.db.prepare('SELECT id FROM refresh_tokens').all()).toEqual([])
  })

  it('rejects refresh at the credential maximum age with 403 password_change_required and revokes the token', async () => {
    const fixture = await refreshFixture()
    const DAY = 86_400_000
    fixture.db.prepare('UPDATE users SET password_changed_at = ?, created_at = ?').run(START, START)
    fixture.db.prepare("UPDATE settings SET value = ? WHERE key = 'refresh_ttl_seconds'").run(String(365 * 86_400))
    fixture.db.prepare("UPDATE settings SET value = '1' WHERE key = 'password_max_age_days'").run()
    const original = await fixture.login()
    fixture.advance(DAY)

    const expired = await fixture.refresh({ refreshToken: original })
    expect(expired.status).toBe(403)
    expect(await expired.json()).toEqual({
      error: { code: 'password_change_required', message: '请先修改密码' },
    })
    expect(fixture.db.prepare('SELECT revoked_at, replaced_by FROM refresh_tokens').all()).toEqual([
      { revoked_at: START + DAY, replaced_by: null },
    ])
    await expectInvalidToken(await fixture.refresh({ refreshToken: original }))
  })

  it('rejects refresh when the rotation chain reaches its 30-day absolute lifetime', async () => {
    const fixture = await refreshFixture()
    let current = await fixture.login()
    for (let step = 0; step < 2; step++) {
      fixture.advance(10 * DAY)
      const response = await fixture.refresh({ refreshToken: current })
      expect(response.status).toBe(200)
      const tokenSet = await response.json() as { refreshToken: string; refreshExpiresAt: number }
      expect(tokenSet.refreshExpiresAt).toBe(START + 30 * DAY)
      current = tokenSet.refreshToken
    }
    fixture.advance(10 * DAY)
    await expectInvalidToken(await fixture.refresh({ refreshToken: current }))
    expect(fixture.db.prepare('SELECT revoked_at, replaced_by FROM refresh_tokens WHERE revoked_at IS NOT NULL AND replaced_by IS NULL').all())
      .toEqual([{ revoked_at: START + 30 * DAY, replaced_by: null }])
  })

  it('T21 commits exactly one successor for simultaneous refresh requests and revokes it only after replay window expiry', async () => {
    const fixture = await refreshFixture()
    const original = await fixture.login()
    fixture.advance(1_000)

    const responses = await Promise.all([
      fixture.refresh({ refreshToken: original }),
      fixture.refresh({ refreshToken: original }),
    ])
    expect(responses.map(response => response.status).sort()).toEqual([200, 401])
    const winner = responses.find(response => response.ok)
    const loser = responses.find(response => !response.ok)
    assert(winner !== undefined && loser !== undefined)
    const rotated = await readTokenSet(winner)
    expect(rotated.refreshToken).not.toBe(original)
    await expectInvalidToken(loser)

    const rows = fixture.db.prepare('SELECT id, user_id, token_hash, created_at, last_used_at, revoked_at, replaced_by FROM refresh_tokens ORDER BY last_used_at, id').all()
    expect(rows).toHaveLength(2)
    const [oldRow, newRow] = rows
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(rotated.refreshToken))
    expect(newRow).toMatchObject({
      user_id: fixture.userId,
      token_hash: Buffer.from(digest).toString('hex'),
      created_at: START,
      last_used_at: 1_763_600_001_000,
      revoked_at: null,
      replaced_by: null,
    })
    expect(oldRow).toMatchObject({
      user_id: fixture.userId,
      revoked_at: 1_763_600_001_000,
      replaced_by: newRow?.['id'],
    })

    const successor = await readTokenSet(await fixture.refresh({ refreshToken: rotated.refreshToken }))
    expect(successor.refreshToken).not.toBe(rotated.refreshToken)
    fixture.advance(6_000)
    await expectInvalidToken(await fixture.refresh({ refreshToken: original }))
    await expectInvalidToken(await fixture.refresh({ refreshToken: successor.refreshToken }))
    expect(fixture.db.prepare('SELECT count(*) AS count FROM refresh_tokens WHERE revoked_at IS NULL').get())
      .toEqual({ count: 0 })
  })
})
