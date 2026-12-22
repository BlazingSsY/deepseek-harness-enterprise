/** Exercise the dynamic client provider display name through SQLite, admin settings, and GET /v1/models. */
import { createHash, randomBytes } from 'node:crypto'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { afterEach, assert, describe, expect, it, onTestFinished } from 'vitest'
import { actionLabel } from '../admin-ui/src/audit-labels.ts'
import { hashPassword } from '../src/crypto/password.ts'
import { readProviderDisplayName, readSecuritySettings } from '../src/db/repository.ts'
import { DEFAULT_PROVIDER_DISPLAY_NAME, openEnterpriseDb, SCHEMA_V5_SQL } from '../src/db/schema.ts'
import EnterpriseServer from '../src/index.ts'

const START = 1_763_600_000_000
const SETTINGS_PATH = '/admin/api/settings'
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function freshDbPath(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-provider-'))
  roots.push(root)
  return join(root, 'data', 'enterprise.sqlite')
}

async function createV5Fixture(): Promise<string> {
  const dbPath = await freshDbPath()
  await mkdir(dirname(dbPath), { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') await chmod(dirname(dbPath), 0o700)
  await writeFile(dbPath, '', { flag: 'wx', mode: 0o600 })
  if (process.platform !== 'win32') await chmod(dbPath, 0o600)
  {
    using db = new DatabaseSync(dbPath)
    db.exec(SCHEMA_V5_SQL)
    db.exec('PRAGMA user_version = 5')
  }
  return dbPath
}

async function serverFixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-provider-api-'))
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
  const clientKey = randomBytes(32).toString('base64url')
  const dbPath = join(root, 'enterprise.sqlite')
  const dbConfig = { dbPath, bootstrapAdminUsername: 'admin', bootstrapAdminPassword: initial }
  let companyId: string | undefined
  {
    using db = await openEnterpriseDb(dbConfig)
    db.exec("UPDATE users SET must_change_password = 0 WHERE username = 'admin'")
    const rawCompanyId = db.prepare('SELECT id FROM companies LIMIT 1').get()?.['id']
    const rawDepartmentId = db.prepare('SELECT id FROM departments LIMIT 1').get()?.['id']
    companyId = typeof rawCompanyId === 'string' ? rawCompanyId : undefined
    assert(typeof companyId === 'string' && typeof rawDepartmentId === 'string')
    db.prepare(`
      INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department, password_hash,
        role, status, must_change_password, created_at, updated_at)
      VALUES ('usr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'u1001', '成员', '1001', ?, '默认单位', ?, '默认部门', ?, 'user', 'active', 0, ?, ?)
    `).run(companyId, rawDepartmentId, hashPassword(memberPassword), START, START)
    db.prepare(`
      INSERT INTO models (
        id, display_name, description, upstream_base_url, upstream_api_key, upstream_model, context_length, max_output_tokens,
        supports_tools, supports_image, supports_reasoning, status, visibility, updated_at
      ) VALUES ('A', '模型 A', '支持看图的模型', 'https://upstream.invalid/v1', 'upstream-key', 'fixture-a', 64000, 8192,
        1, 1, 0, 'online', 'all', ?)
    `).run(START)
    db.prepare(`
      INSERT INTO client_keys (id, name, key_hash, last4, status, created_at)
      VALUES ('ck_0000000000000001', 'Fixture', ?, ?, 'active', ?)
    `).run(createHash('sha256').update(clientKey).digest('hex'), clientKey.slice(-4), START)
  }

  await ctx.plugin(Timer)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(EnterpriseServer, EnterpriseServer.Config({
    ...dbConfig,
    upstreamTimeoutMs: 30_000,
    maxJsonBodyBytes: 2_097_152,
    maxCsvBodyBytes: 10_485_760,
    cleanupIntervalMs: 3_600_000,
    clock: () => START,
  }))
  const origin = ctx.webServer.getOrigin()

  function request(path: string, method = 'GET', token?: string, body?: object): Promise<Response> {
    const headers = new Headers()
    if (token !== undefined) headers.set('authorization', 'Bearer ' + token)
    if (body !== undefined) headers.set('content-type', 'application/json')
    return fetch(origin + path, { method, headers, body: body === undefined ? null : JSON.stringify(body) })
  }

  async function tokenFrom(response: Response): Promise<string> {
    expect(response.status).toBe(200)
    const body: unknown = await response.json()
    assert(typeof body === 'object' && body !== null && 'accessToken' in body && typeof body.accessToken === 'string')
    return body.accessToken
  }

  return {
    request,
    async adminToken(): Promise<string> {
      return tokenFrom(await request('/admin/api/login', 'POST', undefined, { username: 'admin', password: initial }))
    },
    async memberToken(): Promise<string> {
      return tokenFrom(await request('/auth/login', 'POST', undefined, {
        username: 'u1001', password: memberPassword, companyId,
      }))
    },
    models(token: string): Promise<Response> {
      return fetch(origin + '/v1/models', { headers: { authorization: 'Bearer ' + token, 'x-dsh-client-key': clientKey } })
    },
    readRows(sql: string) {
      using db = new DatabaseSync(dbPath, { readOnly: true })
      return db.prepare(sql).all()
    },
  }
}

describe('dynamic provider display name', () => {
  it('defaults on fresh databases and falls back to the default on migrated legacy databases', async () => {
    const fresh = await freshDbPath()
    {
      using db = await openEnterpriseDb({
        dbPath: fresh,
        bootstrapAdminUsername: 'admin',
        bootstrapAdminPassword: randomBytes(24).toString('base64url'),
      })
      expect(readSecuritySettings(db).providerDisplayName).toBe(DEFAULT_PROVIDER_DISPLAY_NAME)
      expect(readProviderDisplayName(db)).toBe(DEFAULT_PROVIDER_DISPLAY_NAME)
      expect(db.prepare("SELECT value FROM settings WHERE key = 'provider_display_name'").get())
        .toEqual({ value: DEFAULT_PROVIDER_DISPLAY_NAME })
    }

    const legacy = await createV5Fixture()
    {
      using db = await openEnterpriseDb({ dbPath: legacy, bootstrapAdminUsername: 'admin' })
      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 8 })
      expect(db.prepare("SELECT value FROM settings WHERE key = 'provider_display_name'").get()).toBeUndefined()
      expect(readSecuritySettings(db).providerDisplayName).toBe(DEFAULT_PROVIDER_DISPLAY_NAME)
      expect(readProviderDisplayName(db)).toBe(DEFAULT_PROVIDER_DISPLAY_NAME)
    }
  })

  it('persists admin updates with a Chinese audit label and serves them live through GET /v1/models', async () => {
    const fixture = await serverFixture()
    const admin = await fixture.adminToken()
    const member = await fixture.memberToken()
    const original = {
      id: 'A', object: 'model', displayName: '模型 A', display_name: '模型 A', description: '支持看图的模型',
      contextLength: 64000, maxOutputTokens: 8192,
      capabilities: { tools: true, image: true, reasoning: false },
      input_modalities: ['text', 'image'],
    }
    const before = await fixture.models(member)
    expect(before.status).toBe(200)
    expect(await before.json()).toEqual({
      object: 'list', providerDisplayName: DEFAULT_PROVIDER_DISPLAY_NAME, data: [original],
    })

    const renamed = '中航机载大模型'
    const patched = await fixture.request(SETTINGS_PATH, 'PATCH', admin, { providerDisplayName: renamed })
    expect(patched.status).toBe(200)
    expect(await patched.json()).toMatchObject({ providerDisplayName: renamed })
    expect(fixture.readRows("SELECT value FROM settings WHERE key = 'provider_display_name'"))
      .toEqual([{ value: renamed }])
    expect(fixture.readRows(
      "SELECT action, target_id AS targetId, result FROM admin_audit_logs WHERE action = 'settings.update' ORDER BY id DESC LIMIT 1",
    )).toEqual([{ action: 'settings.update', targetId: 'security', result: 'ok' }])
    expect(actionLabel('settings.update')).toBe('修改运行参数')

    const after = await fixture.models(member)
    expect(after.status).toBe(200)
    expect(await after.json()).toEqual({
      object: 'list', providerDisplayName: renamed, data: [original],
    })

    const put = await fixture.request(SETTINGS_PATH, 'PUT', admin, { providerDisplayName: '中航工业模型' })
    expect(put.status).toBe(200)
    expect(await put.json()).toMatchObject({ providerDisplayName: '中航工业模型' })

    for (const invalid of ['', '   ', 'x'.repeat(41), 123]) {
      const rejected = await fixture.request(SETTINGS_PATH, 'PATCH', admin, { providerDisplayName: invalid })
      expect(rejected.status).toBe(400)
      expect(await rejected.json()).toMatchObject({
        error: { code: 'invalid_request', field: 'providerDisplayName' },
      })
    }
    expect(fixture.readRows("SELECT value FROM settings WHERE key = 'provider_display_name'"))
      .toEqual([{ value: '中航工业模型' }])

    const combined = await fixture.request(SETTINGS_PATH, 'PATCH', admin, {
      providerDisplayName: '航空工业大模型', lockThreshold: 7,
    })
    expect(combined.status).toBe(200)
    expect(await combined.json()).toMatchObject({ providerDisplayName: '航空工业大模型', lockThreshold: 7 })
  })
})
