/** Exercise client key management through the enterprise HTTP listener and SQLite. */
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { inspect } from 'node:util'
import { Context, LoggerLevel } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { assert, describe, expect, it, onTestFinished } from 'vitest'
import { hashPassword } from '../src/crypto/password.ts'
import { openEnterpriseDb } from '../src/db/schema.ts'
import EnterpriseServer from '../src/index.ts'

const START = 1_763_600_000_000
const PATH = '/admin/api/client-keys'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-client-keys-'))
  const ctx = new Context()
  onTestFinished(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  const logs: string[] = []
  ctx.logger.exporter({
    levels: { default: LoggerLevel.DEBUG },
    export(message) { logs.push(inspect(message.args, { depth: null })) },
  })

  const initial = randomBytes(24).toString('base64url')
  const memberPassword = randomBytes(24).toString('base64url')
  const memberHash = hashPassword(memberPassword)
  const dbPath = join(root, 'enterprise.sqlite')
  const dbConfig = { dbPath, bootstrapAdminUsername: 'admin', bootstrapAdminPassword: initial }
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
    logs,
    request,
    login(username: string, audience: 'admin' | 'client', credential = username === 'admin' ? initial : memberPassword) {
      return request(audience === 'admin' ? '/admin/api/login' : '/auth/login', 'POST', undefined,
        { username, password: credential, ...(audience === 'client' && companyId !== undefined ? { companyId } : {}) })
    },
    advance(ms: number) { now += ms },
    models(token: string, clientKey: string) {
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

async function create(endpoint: Awaited<ReturnType<typeof fixture>>, token: string, name: string) {
  const response = await endpoint.request(PATH, 'POST', token, { name })
  expect(response.status).toBe(201)
  expect(response.headers.get('cache-control')).toBe('no-store')
  const body: unknown = await response.json()
  assert(typeof body === 'object' && body !== null && 'id' in body && typeof body.id === 'string'
    && 'key' in body && typeof body.key === 'string')
  return { id: body.id, key: body.key }
}

function disablePath(id: string): string {
  return PATH + '/' + id + '/disable'
}

describe('enterprise client key administration', () => {
  it('T75 accepts both keys through S8 and immediately rejects the disabled key', async () => {
    const server = await fixture()
    const admin = await accessToken(await server.login('admin', 'admin'))
    const member = await accessToken(await server.login('u1001', 'client'))
    const k1 = await create(server, admin, 'K1')
    const k2 = await create(server, admin, 'K2')

    server.advance(1_000)
    expect((await server.models(member, k1.key)).status).toBe(200)
    expect((await server.models(member, k2.key)).status).toBe(200)
    expect((await server.request(disablePath(k1.id), 'POST', admin)).status).toBe(200)
    await expectError(await server.models(member, k1.key), 401, 'client_key_invalid')
    expect((await server.models(member, k2.key)).status).toBe(200)
    const list = await server.request(PATH, 'GET', admin)
    expect(list.status).toBe(200)
    expect(await list.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: k1.id, status: 'disabled', lastUsedAt: 1_763_600_001_000 }),
      expect.objectContaining({ id: k2.id, status: 'active', lastUsedAt: 1_763_600_001_000 }),
    ]))
  })

  it('T76 exposes the key only on creation and stores its digest without logging plaintext', async () => {
    const server = await fixture()
    const admin = await accessToken(await server.login('admin', 'admin'))
    const created = await create(server, admin, 'K3')
    expect(created.id).toMatch(/^ck_[0-9a-f]{16}$/u)
    expect(/^dsh_ck_[A-Za-z0-9_-]{43}$/u.test(created.key)).toBe(true)

    const rows = server.readRows('SELECT * FROM client_keys')
    expect(rows).toHaveLength(1)
    const digest = createHash('sha256').update(created.key).digest('hex')
    expect(rows[0]?.['key_hash'] === digest).toBe(true)
    expect(JSON.stringify(rows).includes(created.key)).toBe(false)

    const list = await server.request(PATH, 'GET', admin)
    expect(list.status).toBe(200)
    const wire = await list.text()
    expect(wire.includes(created.key) || wire.includes(digest)).toBe(false)
    expect(JSON.parse(wire)).toEqual([{
      id: created.id, name: 'K3', status: 'active', last4: created.key.slice(-4), createdAt: START, lastUsedAt: null,
    }])

    const logDump = server.logs.join('\n')
    expect(logDump).toContain('enterprise.admin.audit')
    expect(logDump.includes(created.key)).toBe(false)
  })

  it('T77 keeps the last key active and tells the administrator to create another', async () => {
    const server = await fixture()
    const admin = await accessToken(await server.login('admin', 'admin'))
    const member = await accessToken(await server.login('u1001', 'client'))
    const k1 = await create(server, admin, 'K1')
    const rejection = await server.request(disablePath(k1.id), 'POST', admin)
    expect(rejection.status).toBe(409)
    expect(await rejection.json()).toMatchObject({ error: { code: 'last_client_key', message: expect.stringContaining('新增') as string } })
    expect(server.readRows('SELECT status FROM client_keys')).toEqual([{ status: 'active' }])
    expect((await server.models(member, k1.key)).status).toBe(200)
  })

  it('T78 treats repeated disable as success even with only one active key left', async () => {
    const server = await fixture()
    const admin = await accessToken(await server.login('admin', 'admin'))
    const k1 = await create(server, admin, 'K1')
    await create(server, admin, 'K2')
    expect((await server.request(disablePath(k1.id), 'POST', admin)).status).toBe(200)
    expect((await server.request(disablePath(k1.id), 'POST', admin)).status).toBe(200)
    expect(server.readRows('SELECT name, status FROM client_keys ORDER BY name')).toEqual([
      { name: 'K1', status: 'disabled' }, { name: 'K2', status: 'active' },
    ])
  })

  it('T79 serializes two concurrent attempts to disable the remaining keys', async () => {
    const server = await fixture()
    const admin = await accessToken(await server.login('admin', 'admin'))
    const k1 = await create(server, admin, 'K1')
    const k2 = await create(server, admin, 'K2')
    const responses = await Promise.all([k1, k2].map(({ id }) => server.request(disablePath(id), 'POST', admin)))
    expect(responses.map(response => response.status).sort()).toEqual([200, 409])
    const rejected = responses.find(response => response.status === 409)
    assert(rejected !== undefined)
    await expectError(rejected, 409, 'last_client_key')
    expect(server.readRows('SELECT status FROM client_keys ORDER BY status')).toEqual([
      { status: 'active' }, { status: 'disabled' },
    ])
  })

  it('T85 rejects missing or blank names and an unknown key without changing the store', async () => {
    const server = await fixture()
    const admin = await accessToken(await server.login('admin', 'admin'))
    await create(server, admin, 'K1')
    await create(server, admin, 'K2')
    await expectError(await server.request(PATH, 'POST', admin, {}), 400, 'invalid_request', 'name')
    await expectError(await server.request(PATH, 'POST', admin, { name: '' }), 400, 'invalid_request', 'name')
    await expectError(await server.request(PATH, 'POST', admin, { name: ' ' }), 400, 'invalid_request', 'name')
    await expectError(await server.request(disablePath('K9'), 'POST', admin), 404, 'not_found')
    expect(server.readRows('SELECT name, status FROM client_keys ORDER BY name')).toEqual([
      { name: 'K1', status: 'active' }, { name: 'K2', status: 'active' },
    ])
  })

  it('requires a current full administrator token and serves the client-key shell asset', async () => {
    const server = await fixture()
    const admin = await accessToken(await server.login('admin', 'admin'))
    const existing = await create(server, admin, 'K1')
    server.advance(900_000)
    for (const [token, status, code] of [
      [undefined, 401, 'unauthorized'], [admin, 401, 'token_expired'],
    ] as const) {
      await expectError(await server.request(PATH, 'GET', token), status, code)
      await expectError(await server.request(PATH, 'POST', token, { name: 'Blocked' }), status, code)
      await expectError(await server.request(disablePath(existing.id), 'POST', token), status, code)
    }
    for (const [token, status, code] of [
      [await accessToken(await server.login('u1001', 'client')), 401, 'unauthorized'],
      [await accessToken(await server.login('limited', 'admin')), 403, 'password_change_required'],
    ] as const) {
      await expectError(await server.request(PATH, 'GET', token), status, code)
      await expectError(await server.request(PATH, 'POST', token, { name: 'Blocked' }), status, code)
      await expectError(await server.request(disablePath(existing.id), 'POST', token), status, code)
    }
    expect(server.readRows('SELECT name, status FROM client_keys')).toEqual([{ name: 'K1', status: 'active' }])

    const page = await fetch(server.origin + '/admin/client-keys')
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('src="/admin/assets/index.js"')
    const view = await fetch(server.origin + '/admin/assets/index.js')
    expect(view.status).toBe(200)
    expect(view.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(await view.text()).toContain('/client-keys')
  })

  it('rejects malformed client key bodies, methods, and bad disable ids', async () => {
    const server = await fixture()
    const admin = await accessToken(await server.login('admin', 'admin'))
    const malformed = await fetch(server.origin + PATH, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + admin, 'content-type': 'application/json' },
      body: '{',
    })
    await expectError(malformed, 400, 'invalid_request')
    const listMethod = await server.request(PATH, 'PUT', admin)
    expect(listMethod.status).toBe(405)
    expect(listMethod.headers.get('allow')).toBe('GET, POST')
    await expectError(await server.request(PATH + '/extra/path', 'GET', admin), 404, 'not_found')
    await expectError(await server.request(PATH + '/%E0%A4%A/disable', 'GET', admin), 404, 'not_found')
    const disableGet = await server.request(PATH + '/missing/disable', 'GET', admin)
    expect(disableGet.status).toBe(405)
    expect(disableGet.headers.get('allow')).toBe('POST')
  })
})
