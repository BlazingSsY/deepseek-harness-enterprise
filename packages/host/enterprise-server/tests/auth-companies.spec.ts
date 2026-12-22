/** Exercise the public company options endpoint and login company enforcement (LGN-02). */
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
const COMPANY_REQUIRED = { error: { code: 'company_required', message: '请选择单位' } }
const COMPANY_MISMATCH = { error: { code: 'company_mismatch', message: '所选单位与账号所属单位不匹配' } }

const COMPANY_ROWS = [
  ['cmp_companies_root', '总部集团', null, 0],
  ['cmp_companies_child', '总部子公司', 'cmp_companies_root', 1],
  ['cmp_companies_grand', '下辖研究所', 'cmp_companies_child', 0],
  ['cmp_companies_other', '兄弟单位', 'cmp_companies_root', 0],
] as const

async function companiesFixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-companies-'))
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
  {
    using db = await openEnterpriseDb(dbConfig)
    const departmentId = db.prepare('SELECT id FROM departments LIMIT 1').get()?.['id']
    assert(typeof departmentId === 'string')
    for (const [id, name, parentId, sortOrder] of COMPANY_ROWS) {
      db.prepare('INSERT INTO companies (id, name, parent_id, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, name, parentId, sortOrder, START, START)
    }
    const salt = randomBytes(16)
    const digest = scryptSync(password, salt, 64, { N: 16_384, r: 8, p: 1 })
    db.prepare(`
      INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department,
        password_hash, role, status, must_change_password, failed_attempts, locked_until,
        token_version, created_at, updated_at)
      VALUES (?, 'u2001', '李四', '2001', 'cmp_companies_grand', '下辖研究所', ?, 'D1', ?, 'user', 'active', 0, 0, NULL, 0, ?, ?)
    `).run(USER_ID, departmentId, ['scrypt', 16_384, 8, 1, salt.toString('hex'), digest.toString('hex')].join('$'), START, START)
    db.exec("UPDATE users SET must_change_password = 0 WHERE username = 'admin'")
  }

  const now = START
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

  return {
    origin,
    password,
    wrongPassword,
    bootstrapAdminPassword,
    companies() {
      return fetch(origin + '/auth/companies')
    },
    login(body: object) {
      return fetch(origin + '/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(body),
      })
    },
    lockState() {
      using db = new DatabaseSync(dbConfig.dbPath, { readOnly: true })
      return db.prepare("SELECT failed_attempts, locked_until FROM users WHERE username = 'u2001'").get()
    },
    write(sql: string) {
      using db = new DatabaseSync(dbConfig.dbPath, { timeout: 5_000 })
      db.exec(sql)
    },
  }
}

describe('GET /auth/companies', () => {
  it('LGN-02 lists pure company options in root-first tree order without a token', async () => {
    const fixture = await companiesFixture()
    const response = await fixture.companies()

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const body = await response.json() as { companies: Array<{ id: string; name: string }> }
    // Roots and siblings follow `sort_order ASC, name ASC`; each parent precedes its descendants.
    // The fixture tree is 总部集团 → {兄弟单位, 总部子公司 → 下辖研究所} plus the filtered bootstrap 默认单位 root.
    expect(body.companies.map(company => company.name)).toEqual(['总部集团', '兄弟单位', '总部子公司', '下辖研究所'])
    expect(body.companies.find(company => company.name === '下辖研究所')).toMatchObject({ id: 'cmp_companies_grand' })
    for (const company of body.companies) {
      expect(Object.keys(company).sort()).toEqual(['id', 'name'])
      expect(company.id).toMatch(/^cmp_/u)
      expect(company.name).not.toMatch(/级别|层级/u)
    }
  })

  it('shows the bootstrap company again after it is renamed away from 默认单位', async () => {
    const fixture = await companiesFixture()
    fixture.write("UPDATE companies SET name = '重命名后的单位' WHERE name = '默认单位'")
    const response = await fixture.companies()
    expect(response.status).toBe(200)
    const body = await response.json() as { companies: Array<{ id: string; name: string }> }
    expect(body.companies.map(company => company.name)).toContain('重命名后的单位')
    expect(body.companies.map(company => company.name)).not.toContain('默认单位')
  })

  it('keeps child companies attached under 默认单位 visible while hiding only the default parent', async () => {
    const fixture = await companiesFixture()
    fixture.write("INSERT INTO companies (id, name, parent_id, sort_order, created_at, updated_at) SELECT 'cmp_default_child', '默认单位子单位', id, 0, 1763600000000, 1763600000000 FROM companies WHERE name = '默认单位'")
    const response = await fixture.companies()
    expect(response.status).toBe(200)
    const body = await response.json() as { companies: Array<{ id: string; name: string }> }
    expect(body.companies.map(company => company.name)).not.toContain('默认单位')
    expect(body.companies).toContainEqual({ id: 'cmp_default_child', name: '默认单位子单位' })
  })

  it('LGN-02 rejects non-GET methods with a safe 405 envelope', async () => {
    const fixture = await companiesFixture()
    const posted = await fetch(fixture.origin + '/auth/companies', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(posted.status).toBe(405)
    expect(posted.headers.get('allow')).toBe('GET')
    expect(await posted.json()).toEqual({ error: { code: 'method_not_allowed', message: '不支持此请求方法' } })
  })
})

describe('POST /auth/login company enforcement', () => {
  it('LGN-02 rejects a regular user without a company and never counts it as a credential failure', async () => {
    const fixture = await companiesFixture()
    for (const body of [{ username: 'u2001', password: fixture.password },
      { username: 'u2001', password: fixture.password, companyId: '   ' }]) {
      const response = await fixture.login(body)
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual(COMPANY_REQUIRED)
    }
    expect(fixture.lockState()).toEqual({ failed_attempts: 0, locked_until: null })
  })

  it('LGN-02 rejects a mismatched company without counting a credential failure', async () => {
    const fixture = await companiesFixture()
    const response = await fixture.login({ username: 'u2001', password: fixture.password, companyId: 'cmp_companies_root' })

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual(COMPANY_MISMATCH)
    expect(fixture.lockState()).toEqual({ failed_attempts: 0, locked_until: null })
  })

  it('LGN-02 keeps invalid_credentials authoritative over company errors for a wrong password', async () => {
    const fixture = await companiesFixture()
    for (const companyId of [undefined, 'cmp_companies_root']) {
      const response = await fixture.login({ username: 'u2001', password: fixture.wrongPassword, ...(companyId === undefined ? {} : { companyId }) })
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual(INVALID_CREDENTIALS)
    }
    expect(fixture.lockState()).toEqual({ failed_attempts: 0, locked_until: null })
    // The first two wrong credentials are tracked only in the in-memory per-(clientIp, username) table.
    for (let attempt = 3; attempt <= 5; attempt++) {
      const response = await fixture.login({ username: 'u2001', password: fixture.wrongPassword, companyId: 'cmp_companies_grand' })
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual(INVALID_CREDENTIALS)
    }
    const locked = await fixture.login({ username: 'u2001', password: fixture.wrongPassword, companyId: 'cmp_companies_grand' })
    expect(locked.status).toBe(423)
    expect(await locked.json()).toEqual({ error: { code: 'account_locked', message: '账号已锁定', retryAfterSeconds: 900 } })
    expect(fixture.lockState()).toEqual({ failed_attempts: 0, locked_until: null })
  })

  it('LGN-02 admits a regular user whose company selection matches their account', async () => {
    const fixture = await companiesFixture()
    const response = await fixture.login({ username: 'u2001', password: fixture.password, companyId: 'cmp_companies_grand' })

    expect(response.status).toBe(200)
    const body: unknown = await response.json()
    expect(body).toMatchObject({ userId: USER_ID, username: 'u2001', companyId: 'cmp_companies_grand', mustChangePassword: false })
    expect(fixture.lockState()).toEqual({ failed_attempts: 0, locked_until: null })
  })

  it('LGN-02 exempts administrators from company selection on the client login surface', async () => {
    const fixture = await companiesFixture()
    for (const body of [
      { username: 'admin', password: fixture.bootstrapAdminPassword },
      { username: 'admin', password: fixture.bootstrapAdminPassword, companyId: '' },
      { username: 'admin', password: fixture.bootstrapAdminPassword, companyId: 'cmp_companies_root' },
    ]) {
      const response = await fixture.login(body)
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ username: 'admin', mustChangePassword: false })
    }
  })
})
