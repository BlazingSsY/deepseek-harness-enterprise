/** Exercise the phase 2 admin APIs: overview, probing, key rotation, session maintenance, audit logs, SPA fallback, and hot-reload. */
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { assert, expect, onTestFinished, test } from 'vitest'
import { hashPassword } from '../src/crypto/password.ts'
import { openEnterpriseDb } from '../src/db/schema.ts'
import EnterpriseServer from '../src/index.ts'
import { ENTERPRISE_SERVICE_VERSION, OverviewService } from '../src/services/overview-service.ts'

const START = 1_763_600_000_000
const MEMBER_ID = 'usr_0123456789abcdef0123456789abcdef'

type UpstreamBehavior = 'ok' | 'reject-key' | 'silent'

async function operationsFixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-operations-'))
  const ctx = new Context()
  let behavior: UpstreamBehavior = 'ok'
  const authorizations: string[] = []
  const upstreamKey = 'sk-upstream-valid-' + randomBytes(8).toString('hex')

  const upstream = createServer((request, response) => {
    request.resume()
    if (behavior === 'silent') return
    const authorization = request.headers.authorization
    if (authorization !== undefined) authorizations.push(authorization)
    if (behavior === 'reject-key' || authorization === undefined || !authorization.startsWith('Bearer sk-upstream-')) {
      response.writeHead(401, { 'content-type': 'application/json; charset=utf-8' })
      response.end(JSON.stringify({ error: { message: 'bad key' } }))
      return
    }
    const url = new URL(request.url ?? '/', 'http://x')
    if (request.method === 'GET' && url.pathname === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      response.end(JSON.stringify({ object: 'list', data: [{ id: 'upstream-a', object: 'model' }] }))
      return
    }
    response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    response.end(JSON.stringify({
      id: 'chatcmpl-fixture', object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Fixture reply' }, finish_reason: 'stop' }],
    }))
  })
  onTestFinished(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      try {
        if (upstream.listening) await new Promise<void>((resolve, reject) => {
          upstream.close((error) => {
            if (error === undefined) resolve()
            else reject(error)
          })
          upstream.closeAllConnections()
        })
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }
  })
  const listening = once(upstream, 'listening')
  upstream.listen(0, '127.0.0.1')
  await listening
  const address = upstream.address()
  assert(address !== null && typeof address !== 'string')
  const upstreamBaseUrl = 'http://127.0.0.1:' + String(address.port) + '/v1'

  const bootstrapAdminPassword = randomBytes(24).toString('base64url')
  const memberPassword = randomBytes(24).toString('base64url')
  const clientKey = 'dsh_ck_' + randomBytes(32).toString('base64url')
  const dbPath = join(root, 'enterprise.sqlite')
  const dbConfig = { dbPath, bootstrapAdminUsername: 'admin', bootstrapAdminPassword, upstreamTimeoutMs: 30_000 }
  {
    using db = await openEnterpriseDb(dbConfig)
    db.exec("UPDATE users SET must_change_password = 0 WHERE username = 'admin'")
    db.prepare(`
      INSERT INTO companies (id, name, parent_id, sort_order, created_at, updated_at) VALUES
        ('cmp_operations_c1', 'C1', NULL, 0, ?, ?),
        ('cmp_operations_c2', 'C2', NULL, 0, ?, ?)
    `).run(START, START, START, START)
    db.prepare(`
      INSERT INTO departments (id, company_id, name, sort_order, created_at, updated_at) VALUES
        ('dept_operations_d1', 'cmp_operations_c1', 'D1', 0, ?, ?),
        ('dept_operations_d2', 'cmp_operations_c2', 'D2', 0, ?, ?)
    `).run(START, START, START, START)
    db.prepare(
      'INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department, password_hash, role, status, '
      + "must_change_password, created_at, updated_at) VALUES (?, 'u1001', '成员一', '1001', 'cmp_operations_c2', 'C2', 'dept_operations_d2', 'D2', ?, 'user', 'active', 0, ?, ?)",
    ).run(MEMBER_ID, hashPassword(memberPassword), START, START)
    db.prepare(`
      INSERT INTO client_keys (id, name, key_hash, last4, status, created_at)
      VALUES ('ck_0000000000000001', 'Fixture', ?, ?, 'active', ?)
    `).run(createHash('sha256').update(clientKey).digest('hex'), clientKey.slice(-4), START)
    const insert = db.prepare(`
      INSERT INTO models (id, display_name, upstream_base_url, upstream_api_key, upstream_model, context_length,
        max_output_tokens, supports_tools, supports_image, supports_reasoning, status, visibility, updated_at)
      VALUES (?, ?, ?, ?, ?, 64000, 8192, 1, 0, 0, 'online', 'all', ?)
    `)
    insert.run('A', '模型 A', upstreamBaseUrl, upstreamKey, 'upstream-a', START)
    insert.run('B', '模型 B', upstreamBaseUrl, upstreamKey, 'upstream-b', START)
  }

  let now = START
  await ctx.plugin(Timer)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(EnterpriseServer, EnterpriseServer.Config({
    ...dbConfig, maxJsonBodyBytes: 2_097_152, maxCsvBodyBytes: 10_485_760, cleanupIntervalMs: 3_600_000, clock: () => now,
  }))
  const origin = ctx.webServer.getOrigin()

  function json(path: string, method: string, data?: object, token?: string): Promise<Response> {
    const headers = new Headers()
    if (data !== undefined) headers.set('content-type', 'application/json')
    if (token !== undefined) headers.set('authorization', 'Bearer ' + token)
    return fetch(origin + path, { method, headers, body: data === undefined ? null : JSON.stringify(data) })
  }

  async function tokenBody(response: Response): Promise<{ accessToken: string }> {
    expect(response.status).toBe(200)
    const body: unknown = await response.json()
    assert(typeof body === 'object' && body !== null && 'accessToken' in body && typeof body.accessToken === 'string')
    return body as { accessToken: string }
  }

  const adminToken = (await tokenBody(await json('/admin/api/login', 'POST', {
    username: 'admin', password: bootstrapAdminPassword,
  }))).accessToken

  return {
    origin, dbPath, adminToken, memberPassword, upstreamKey, upstreamBaseUrl, json, tokenBody,
    setBehavior(next: UpstreamBehavior) { behavior = next },
    lastAuthorizations() { return authorizations[authorizations.length - 1] },
    advance(ms: number) { now += ms },
    rows(sql: string) {
      using db = new DatabaseSync(dbPath, { readOnly: true })
      return db.prepare(sql).all()
    },
    write(sql: string) {
      using db = new DatabaseSync(dbPath)
      db.exec(sql)
    },
    async chat(model = 'A') {
      return fetch(origin + '/v1/chat/completions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          authorization: 'Bearer ' + (await memberAccessToken()),
          'x-dsh-client-key': clientKey,
        },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
      })
    },
    async memberLogin() {
      return json('/auth/login', 'POST', { username: 'u1001', password: memberPassword, companyId: 'cmp_operations_c2' })
    },
  }

  async function memberAccessToken(): Promise<string> {
    return (await tokenBody(await json('/auth/login', 'POST', {
      username: 'u1001', password: memberPassword, companyId: 'cmp_operations_c2',
    }))).accessToken
  }
}

async function readOk(response: Response): Promise<Record<string, unknown>> {
  expect(response.status).toBe(200)
  const body: unknown = await response.json()
  assert(typeof body === 'object' && body !== null)
  return body as Record<string, unknown>
}

test('T90 overview returns counts, service queue, runtime summary, and recent audit logs', async () => {
  const fixture = await operationsFixture()
  const overview = await readOk(await fixture.json('/admin/api/overview', 'GET', undefined, fixture.adminToken))

  expect(overview['counts']).toEqual({
    models: { total: 2, online: 2, offline: 0 },
    users: { total: 2, active: 2, locked: 0, mustChangePassword: 0 },
    clientKeys: { active: 1, latestUsedAt: null },
    refreshTokens: { active: 0 },
  })
  const queue = overview['queue'] as Record<string, unknown>
  expect(queue['lockedAccounts']).toEqual([])
  expect(queue['offlineModels']).toEqual([])
  expect(queue['noOnlineModels']).toBe(false)
  expect(queue['activeAdminCount']).toBe(1)
  expect(queue['staleClientKeys']).toEqual([])
  const runtime = overview['runtime'] as Record<string, unknown>
  expect(runtime['serviceVersion']).toBe('0.1.2')
  expect(runtime['schemaVersion']).toBe(8)
  expect(runtime['healthy']).toBe(true)
  expect(runtime['settings']).toEqual({
    lockThreshold: 5, lockSeconds: 900, accessTtlSeconds: 900, refreshTtlSeconds: 2_592_000, upstreamTimeoutMs: 30_000,
    passwordMaxAgeDays: 90, providerDisplayName: '机载',
  })
  const recent = overview['recentAuditLogs'] as unknown[]
  expect(recent.length).toBeGreaterThanOrEqual(1)
  expect((recent[0] as Record<string, unknown>)['action']).toBe('admin.login')

  // Locked accounts, offline models, stale keys, and audit timeline appear after writes.
  fixture.write('UPDATE users SET failed_attempts = 3, locked_until = ' + String(START + 60_000)
    + " WHERE id = '" + MEMBER_ID + "'")
  fixture.write("UPDATE models SET status = 'offline' WHERE id = 'B'")
  fixture.write('UPDATE client_keys SET last_used_at = ' + String(START - 40 * 24 * 60 * 60 * 1000))
  // The user listing carries the full account metadata the UI filters and exports.
  const listed = await fixture.json('/admin/api/users', 'GET', undefined, fixture.adminToken)
  expect(listed.status).toBe(200)
  const listedBody = await listed.json() as unknown[]
  const member = listedBody.find((row): row is Record<string, unknown> =>
    typeof row === 'object' && row !== null && (row as Record<string, unknown>)['username'] === 'u1001')
  expect(member).toMatchObject({
    id: MEMBER_ID, username: 'u1001', displayName: '成员一', company: 'C2', department: 'D2', role: 'user',
    status: 'active', mustChangePassword: false, failedAttempts: 3, lockedUntil: START + 60_000,
    createdAt: START, updatedAt: START,
  })

  const updated = await readOk(await fixture.json('/admin/api/overview', 'GET', undefined, fixture.adminToken))
  const updatedQueue = updated['queue'] as Record<string, unknown>
  expect(updatedQueue['lockedAccounts']).toEqual([{
    userId: MEMBER_ID, username: 'u1001', displayName: '成员一', lockedUntil: START + 60_000,
  }])
  expect(updatedQueue['offlineModels']).toEqual([{ id: 'B', displayName: '模型 B', updatedAt: START }])
  expect((updated['counts'] as Record<string, unknown>)['users']).toMatchObject({ locked: 1 })
  const stale = updatedQueue['staleClientKeys'] as unknown[]
  expect(stale).toHaveLength(1)
  // A later administrative write extends the recent audit timeline.
  await fixture.json('/admin/api/users/' + MEMBER_ID + '/unlock', 'POST', {}, fixture.adminToken)
  const afterUnlock = await readOk(await fixture.json('/admin/api/overview', 'GET', undefined, fixture.adminToken))
  expect((afterUnlock['recentAuditLogs'] as unknown[]).length).toBeGreaterThanOrEqual(2)

  // Zero online models raises the onboarding warning.
  fixture.write("UPDATE models SET status = 'offline' WHERE id = 'A'")
  const offline = await readOk(await fixture.json('/admin/api/overview', 'GET', undefined, fixture.adminToken))
  expect(((offline['queue'] as Record<string, unknown>)['noOnlineModels'])).toBe(true)

  // An empty catalog (no models at all) still raises the onboarding warning.
  fixture.write('DELETE FROM models')
  const empty = await readOk(await fixture.json('/admin/api/overview', 'GET', undefined, fixture.adminToken))
  expect((empty['counts'] as Record<string, unknown>)['models']).toEqual({ total: 0, online: 0, offline: 0 })
  expect(((empty['queue'] as Record<string, unknown>)['noOnlineModels'])).toBe(true)

  expect((await fixture.json('/admin/api/overview', 'GET')).status).toBe(401)

  // OverviewService reports healthy: false when the liveness probe fails while preserving the 0.1.2 version.
  using probeDb = new DatabaseSync(fixture.dbPath, { readOnly: true })
  const failingProbeDb = new Proxy(probeDb, {
    get(target, prop): unknown {
      if (prop === 'prepare') {
        return (sql: string) => {
          if (sql === 'SELECT 1') throw new Error('probe failed')
          return target.prepare(sql)
        }
      }
      return Reflect.get(target, prop, target)
    },
  })
  const degraded = new OverviewService(failingProbeDb, () => START, 8).read()
  expect(degraded.runtime.serviceVersion).toBe(ENTERPRISE_SERVICE_VERSION)
  expect(degraded.runtime.serviceVersion).toBe('0.1.2')
  expect(degraded.runtime.healthy).toBe(false)
})

test('T91 probes upstream gateways with sanitized outcomes and no secret leakage', async () => {
  const fixture = await operationsFixture()

  // Invalid URLs are rejected with the shared validation rules.
  for (const upstreamBaseUrl of ['ftp://127.0.0.1/x', fixture.upstreamBaseUrl + '?x=1', 'not a url', '']) {
    const response = await fixture.json('/admin/api/models/probe', 'POST', { upstreamBaseUrl }, fixture.adminToken)
    expect(response.status, upstreamBaseUrl).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'invalid_request', field: 'upstreamBaseUrl' } })
  }

  // Ad hoc probe with the valid credential succeeds.
  const adHoc = await readOk(await fixture.json('/admin/api/models/probe', 'POST', {
    upstreamBaseUrl: fixture.upstreamBaseUrl, upstreamApiKey: fixture.upstreamKey, upstreamModel: 'upstream-a',
  }, fixture.adminToken))
  expect(adHoc['ok']).toBe(true)
  expect(adHoc['statusCode']).toBe(200)
  expect(typeof adHoc['latencyMs']).toBe('number')
  expect(adHoc['detail']).toBe('连通正常，支持图片输入')
  expect(adHoc['supportsImage']).toBe(true)
  expect(adHoc['modalityLabel']).toBe('文本、图片')

  // Stored model probes reuse the persisted credential.
  const stored = await readOk(await fixture.json('/admin/api/models/A/probe', 'POST', {}, fixture.adminToken))
  expect(stored['ok']).toBe(true)
  expect(fixture.lastAuthorizations()).toBe('Bearer ' + fixture.upstreamKey)

  // A generic probe may select a stored model by ID.
  const byId = await readOk(await fixture.json('/admin/api/models/probe', 'POST', { modelId: 'B' }, fixture.adminToken))
  expect(byId['ok']).toBe(true)
  expect((await fixture.json('/admin/api/models/missing/probe', 'POST', {}, fixture.adminToken)).status).toBe(404)

  // An invalid key yields the sanitized 401 reason and no upstream payload.
  fixture.setBehavior('reject-key')
  const rejected = await readOk(await fixture.json('/admin/api/models/A/probe', 'POST', {}, fixture.adminToken))
  expect(rejected['ok']).toBe(false)
  expect(rejected['statusCode']).toBe(401)
  expect(rejected['detail']).toBe('上游 API Key 无效或未授权 (401)')

  // An unreachable gateway yields the sanitized network reason.
  const unreachablePort = 1
  const network = await readOk(await fixture.json('/admin/api/models/probe', 'POST', {
    upstreamBaseUrl: 'http://127.0.0.1:' + String(unreachablePort) + '/v1',
    upstreamApiKey: fixture.upstreamKey, upstreamModel: 'upstream-a',
  }, fixture.adminToken))
  expect(network['ok']).toBe(false)
  expect(network['statusCode']).toBeNull()
  expect(network['detail']).toBe('网络连接失败')

  // The probe endpoint never echoes the credential.
  const audit = await readOk(await fixture.json('/admin/api/audit-logs?action=model.probe', 'GET', undefined, fixture.adminToken))
  const wire = JSON.stringify(audit)
  expect(wire.includes(fixture.upstreamKey)).toBe(false)
})

test('T91b refuses to send a stored model key to a different base URL', async () => {
  const fixture = await operationsFixture()
  const attackerHits: string[] = []
  const attacker = createServer((request, response) => {
    attackerHits.push(String(request.headers.authorization))
    request.resume()
    response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    response.end('{}')
  })
  onTestFinished(async () => {
    if (!attacker.listening) return
    await new Promise<void>((resolve, reject) => {
      attacker.close((error) => {
        if (error === undefined) resolve()
        else reject(error)
      })
      attacker.closeAllConnections()
    })
  })
  const listening = once(attacker, 'listening')
  attacker.listen(0, '127.0.0.1')
  await listening
  const attackerAddress = attacker.address()
  assert(attackerAddress !== null && typeof attackerAddress !== 'string')
  const attackerBaseUrl = 'http://127.0.0.1:' + String(attackerAddress.port) + '/v1'

  // Redirecting a stored model's probe to another gateway without supplying a
  // replacement key is refused instead of leaking the stored credential.
  for (const path of ['/admin/api/models/probe', '/admin/api/models/A/probe']) {
    const hijack = await fixture.json(path, 'POST', { modelId: 'A', upstreamBaseUrl: attackerBaseUrl }, fixture.adminToken)
    expect(hijack.status, path).toBe(400)
    expect(await hijack.json()).toMatchObject({ error: { code: 'cross_origin_api_key_required' } })
  }
  await delay(150)
  expect(attackerHits).toEqual([])
  expect(fixture.rows("SELECT upstream_api_key FROM models WHERE id = 'A'")).toEqual([{ upstream_api_key: fixture.upstreamKey }])

  // The refusal is audited without any credential material.
  const audit = await readOk(await fixture.json(
    '/admin/api/audit-logs?action=model.probe&result=rejected', 'GET', undefined, fixture.adminToken,
  ))
  expect((audit['items'] as unknown[]).length).toBeGreaterThanOrEqual(2)
  expect(JSON.stringify(audit).includes(fixture.upstreamKey)).toBe(false)

  // Overriding with the same gateway (ignoring the trailing slash) still reuses the stored key.
  const sameBase = await readOk(await fixture.json('/admin/api/models/A/probe', 'POST', {
    upstreamBaseUrl: fixture.upstreamBaseUrl + '/',
  }, fixture.adminToken))
  expect(sameBase['ok']).toBe(true)
  expect(fixture.lastAuthorizations()).toBe('Bearer ' + fixture.upstreamKey)
  expect(attackerHits).toEqual([])

  // An explicit replacement key may target any base URL.
  const redirected = await readOk(await fixture.json('/admin/api/models/A/probe', 'POST', {
    upstreamBaseUrl: attackerBaseUrl, upstreamApiKey: fixture.upstreamKey,
  }, fixture.adminToken))
  expect(redirected['ok']).toBe(true)
  expect(attackerHits).toEqual(['Bearer ' + fixture.upstreamKey, 'Bearer ' + fixture.upstreamKey])
})

test('T92 rotates upstream keys atomically with an optional probe-first check', async () => {
  const fixture = await operationsFixture()
  const replacement = 'sk-upstream-rotated-' + randomBytes(8).toString('hex')

  // probeFirst with a failing probe leaves the database untouched.
  fixture.setBehavior('reject-key')
  const refused = await fixture.json('/admin/api/models/rotate-upstream-key', 'POST', {
    upstreamBaseUrl: fixture.upstreamBaseUrl, upstreamApiKey: replacement, probeFirst: true,
  }, fixture.adminToken)
  expect(refused.status).toBe(502)
  expect(await refused.json()).toMatchObject({ error: { code: 'upstream_error' } })
  expect(fixture.rows("SELECT upstream_api_key FROM models WHERE id = 'A'")).toEqual([{ upstream_api_key: fixture.upstreamKey }])

  // A successful probe rotates every model on the gateway in one transaction.
  fixture.setBehavior('ok')
  const rotated = await readOk(await fixture.json('/admin/api/models/rotate-upstream-key', 'POST', {
    upstreamBaseUrl: fixture.upstreamBaseUrl, upstreamApiKey: replacement, probeFirst: true,
  }, fixture.adminToken))
  expect(rotated['updated']).toBe(2)
  const models = rotated['models'] as Array<Record<string, unknown>>
  expect(models).toHaveLength(2)
  for (const model of models) {
    expect(model['hasUpstreamApiKey']).toBe(true)
    expect(model['upstreamKeyLast4']).toBe(replacement.slice(-4))
  }
  const rotatedWire = JSON.stringify(rotated)
  expect(rotatedWire.includes(replacement)).toBe(false)
  expect(fixture.rows('SELECT upstream_api_key, upstream_key_last4 AS last4 FROM models ORDER BY id')).toEqual([
    { upstream_api_key: replacement, last4: replacement.slice(-4) },
    { upstream_api_key: replacement, last4: replacement.slice(-4) },
  ])
  // The gateway uses the new credential immediately.
  expect((await fixture.chat('A')).status).toBe(200)
  expect(fixture.lastAuthorizations()).toBe('Bearer ' + replacement)

  // Explicit model IDs rotate only the selected models.
  const second = 'sk-upstream-single-' + randomBytes(8).toString('hex')
  const single = await readOk(await fixture.json('/admin/api/models/rotate-upstream-key', 'POST', {
    modelIds: ['A'], upstreamApiKey: second,
  }, fixture.adminToken))
  expect(single['updated']).toBe(1)
  expect(fixture.rows("SELECT upstream_api_key FROM models WHERE id = 'B'")).toEqual([{ upstream_api_key: replacement }])

  // Invalid selections are rejected without mutation.
  for (const [body, field] of [
    [{ upstreamApiKey: 'x' }, 'modelIds'],
    [{ upstreamApiKey: 'x', modelIds: ['A'], upstreamBaseUrl: fixture.upstreamBaseUrl }, 'upstreamBaseUrl'],
    [{ upstreamApiKey: 'x', modelIds: 'A' }, 'modelIds'],
  ] as const) {
    const response = await fixture.json('/admin/api/models/rotate-upstream-key', 'POST', body, fixture.adminToken)
    expect(response.status, JSON.stringify(body)).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'invalid_request', field } })
  }
  const missing = await fixture.json('/admin/api/models/rotate-upstream-key', 'POST', {
    upstreamBaseUrl: 'http://127.0.0.1:1/v1', upstreamApiKey: 'x',
  }, fixture.adminToken)
  expect(missing.status).toBe(404)
  expect((await fixture.json('/admin/api/models/rotate-upstream-key', 'POST', { upstreamApiKey: 'x' })).status).toBe(401)
})

test('T93 prunes expired and revoked refresh tokens on demand', async () => {
  const fixture = await operationsFixture()
  const expired = START - 40 * 24 * 60 * 60 * 1000
  fixture.write(`
    INSERT INTO refresh_tokens (id, user_id, token_hash, created_at, last_used_at, revoked_at, replaced_by)
    VALUES ('rt_expired', '${MEMBER_ID}', '${'aa'.repeat(32)}', ${expired}, ${expired}, NULL, NULL),
      ('rt_revoked', '${MEMBER_ID}', '${'bb'.repeat(32)}', ${START}, ${START}, ${START + 1}, NULL)
  `)

  const pruned = await readOk(await fixture.json('/admin/api/sessions/prune', 'POST', {}, fixture.adminToken))
  expect(pruned['prunedCount']).toBe(2)
  expect(pruned['activeCount']).toBe(0)
  expect(fixture.rows('SELECT id FROM refresh_tokens')).toEqual([])
  expect((await fixture.json('/admin/api/sessions/prune', 'GET', undefined, fixture.adminToken)).status).toBe(405)
  expect((await fixture.json('/admin/api/sessions/prune', 'POST')).status).toBe(401)

  // Pruning again is a no-op.
  const again = await readOk(await fixture.json('/admin/api/sessions/prune', 'POST', {}, fixture.adminToken))
  expect(again['prunedCount']).toBe(0)
  expect(again['activeCount']).toBe(0)
})

test('T94 records admin writes in the searchable audit log without secrets', async () => {
  const fixture = await operationsFixture()
  const replacement = randomBytes(24).toString('base64url')

  // A rejected admin login is recorded with the submitted username.
  await fixture.json('/admin/api/login', 'POST', { username: 'admin', password: 'wrong-password' })
  await fixture.json('/admin/api/settings', 'PATCH', { lockThreshold: 6 }, fixture.adminToken)
  await fixture.json('/admin/api/users/' + MEMBER_ID + '/unlock', 'POST', {}, fixture.adminToken)
  await fixture.json('/admin/api/users/' + MEMBER_ID + '/reset-password', 'POST', { password: replacement }, fixture.adminToken)
  await fixture.json('/admin/api/models/A/probe', 'POST', {}, fixture.adminToken)

  const page = await readOk(await fixture.json(
    '/admin/api/audit-logs?page=1&pageSize=3&result=ok&keyword=unlock', 'GET', undefined, fixture.adminToken,
  ))
  expect(page['page']).toBe(1)
  expect(page['pageSize']).toBe(3)
  expect(page['total']).toBe(1)
  const items = page['items'] as Array<Record<string, unknown>>
  expect(items).toHaveLength(1)
  expect(items[0]).toMatchObject({ action: 'user.unlock', targetId: MEMBER_ID, result: 'ok', adminUsername: 'admin' })
  expect(items[0]).toHaveProperty('id')
  expect(items[0]).toHaveProperty('timestamp')

  const rejected = await readOk(await fixture.json(
    '/admin/api/audit-logs?result=rejected&adminUsername=admin', 'GET', undefined, fixture.adminToken,
  ))
  const rejectedItems = rejected['items'] as Array<Record<string, unknown>>
  expect(rejectedItems.length).toBeGreaterThanOrEqual(1)
  expect(rejectedItems.every(item => item['result'] === 'rejected' && item['adminUsername'] === 'admin')).toBe(true)
  expect(rejectedItems.some(item => item['action'] === 'admin.login')).toBe(true)

  const actionPage = await readOk(await fixture.json(
    '/admin/api/audit-logs?action=model.probe&page=2&pageSize=1', 'GET', undefined, fixture.adminToken,
  ))
  expect(actionPage['total']).toBe(1)
  expect(actionPage['items']).toEqual([])

  const wire = JSON.stringify({ page, rejected, actionPage })
  expect(wire.includes(replacement)).toBe(false)
  expect(wire.includes(fixture.upstreamKey)).toBe(false)
  expect(wire.includes('wrong-password')).toBe(false)
  expect((await fixture.json('/admin/api/audit-logs', 'GET')).status).toBe(401)
  expect((await fixture.json('/admin/api/audit-logs', 'POST', {}, fixture.adminToken)).status).toBe(405)
})

test('T95 serves the admin SPA fallback with a strict offline CSP', async () => {
  const fixture = await operationsFixture()

  for (const path of ['/admin', '/admin/queue', '/admin/users', '/admin/models/X/edit', '/admin/audit']) {
    const response = await fetch(fixture.origin + path)
    expect(response.status, path).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(await response.text()).toContain('管理后台')
  }
  const head = await fetch(fixture.origin + '/admin/queue', { method: 'HEAD' })
  expect(head.status).toBe(200)

  const page = await fetch(fixture.origin + '/admin/queue')
  const csp = page.headers.get('content-security-policy') ?? ''
  expect(csp).toContain("default-src 'self'")
  expect(csp).toContain("script-src 'self'")
  expect(csp).toContain("style-src 'self' 'unsafe-inline'")
  expect(csp).toContain("img-src 'self' data: blob:")
  expect(csp).toContain("font-src 'self' data:")
  expect(csp).toContain("connect-src 'self'")

  // API paths and missing assets never fall back to the SPA.
  expect((await fetch(fixture.origin + '/admin/api/unknown')).status).toBe(401)
  expect((await fetch(fixture.origin + '/admin/api/unknown', {
    headers: { authorization: 'Bearer ' + fixture.adminToken },
  })).status).toBe(404)
  expect((await fetch(fixture.origin + '/admin/assets/missing.js')).status).toBe(404)
  expect((await fetch(fixture.origin + '/admin/queue.js')).status).toBe(404)
  expect((await fetch(fixture.origin + '/')).status).toBe(200)
  expect((await fetch(fixture.origin + '/healthz')).status).toBe(200)
})

test('T96 applies hot-reloaded upstream timeouts without a restart', { timeout: 40_000 }, async () => {
  const fixture = await operationsFixture()

  // The effective timeout starts at the seeded startup value.
  expect(await readOk(await fixture.json('/admin/api/settings', 'GET', undefined, fixture.adminToken)))
    .toMatchObject({ upstreamTimeoutMs: 30_000 })

  // Shrinking the timeout shortens the upstream silence window immediately: the
  // request fails after the new 5s deadline instead of the seeded 30s one.
  const patched = await fixture.json('/admin/api/settings', 'PATCH', { upstreamTimeoutMs: 5_000 }, fixture.adminToken)
  expect(patched.status).toBe(200)
  fixture.setBehavior('silent')
  const started = performance.now()
  const slow = await fixture.chat('A')
  const elapsed = performance.now() - started
  expect(slow.status).toBe(502)
  expect(elapsed).toBeGreaterThanOrEqual(4_500)
  expect(elapsed).toBeLessThan(15_000)

  // Out-of-range values are rejected and leave the effective timeout unchanged.
  for (const upstreamTimeoutMs of [4_999, 600_001]) {
    const response = await fixture.json('/admin/api/settings', 'PATCH', { upstreamTimeoutMs }, fixture.adminToken)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'invalid_request', field: 'upstreamTimeoutMs' } })
  }
  expect(await readOk(await fixture.json('/admin/api/settings', 'GET', undefined, fixture.adminToken)))
    .toMatchObject({ upstreamTimeoutMs: 5_000 })
})
