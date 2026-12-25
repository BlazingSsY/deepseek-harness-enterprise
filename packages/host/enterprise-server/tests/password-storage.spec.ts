/** Check enterprise password hashes and persisted credentials around password changes. */
import { randomBytes } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { inspect } from 'node:util'
import { Context, LoggerLevel } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { assert, expect, it, onTestFinished } from 'vitest'
import { hashPassword } from '../src/crypto/password.ts'
import { openEnterpriseDb } from '../src/db/schema.ts'
import EnterpriseServer from '../src/index.ts'

it('stores distinct salted scrypt hashes when two administrators use the same initial password', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-password-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const bootstrapAdminPassword = randomBytes(24).toString('base64url')
  const hashes: string[] = []
  const scryptHash: unknown = expect.stringMatching(/^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/u)

  for (const username of ['admin-a', 'admin-b']) {
    const dbPath = join(root, username + '.sqlite')
    {
      using db = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: username, bootstrapAdminPassword })
      const row = db.prepare('SELECT password_hash, must_change_password FROM users WHERE username = ?').get(username)
      expect(row).toEqual({
        password_hash: scryptHash,
        must_change_password: 1,
      })
      hashes.push(String(row?.['password_hash']))
    }
    expect((await readFile(dbPath)).includes(bootstrapAdminPassword)).toBe(false)
  }

  expect(hashes[0]).not.toBe(hashes[1])
})

async function accessBody(response: Response) {
  expect(response.status).toBe(200)
  const body: unknown = await response.json()
  assert(typeof body === 'object' && body !== null && 'accessToken' in body && typeof body.accessToken === 'string')
  return { ...body, accessToken: body.accessToken }
}

it('T14 stores independently salted replacement hashes and keeps credentials out of SQLite and debug logs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-change-storage-'))
  const ctx = new Context()
  onTestFinished(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  const [firstUser, secondUser] = ['storage-a', 'storage-b'] as const
  const initial = randomBytes(24).toString('base64url')
  const replacement = randomBytes(24).toString('base64url')
  const wrong = randomBytes(24).toString('base64url')
  const dbName = 'enterprise.sqlite'
  const time = 1_763_600_000_000
  const config = {
    dbPath: join(root, dbName),
    bootstrapAdminUsername: firstUser,
    bootstrapAdminPassword: initial,
  }

  let companyId: string | undefined
  {
    using db = await openEnterpriseDb(config)
    const rawCompanyId = db.prepare('SELECT id FROM companies LIMIT 1').get()?.['id']
    companyId = typeof rawCompanyId === 'string' ? rawCompanyId : undefined
    const departmentId = db.prepare('SELECT id FROM departments LIMIT 1').get()?.['id']
    assert(typeof companyId === 'string' && typeof departmentId === 'string')
    db.prepare(
      'INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department, password_hash, role, status, must_change_password,'
      + " created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'user', 'active', 1, ?, ?)",
    ).run('usr_0123456789abcdef0123456789abcdef', secondUser, secondUser, secondUser, companyId, '默认单位',
      departmentId, '默认部门', hashPassword(initial), time, time)
  }

  const logPath = join(root, 'enterprise.log')
  const logMarker = 'enterprise storage debug capture'
  ctx.logger.exporter({
    levels: { default: LoggerLevel.DEBUG },
    export(message) { appendFileSync(logPath, inspect(message.args, { depth: null }) + '\n', 'utf8') },
  })
  ctx.logger.debug(logMarker)

  await ctx.plugin(Timer)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(EnterpriseServer, EnterpriseServer.Config({
    ...config,
    upstreamTimeoutMs: 30_000,
    maxJsonBodyBytes: 2_097_152,
    maxCsvBodyBytes: 10_485_760,
    cleanupIntervalMs: 3_600_000,
    clock: () => time,
  }))
  const origin = ctx.webServer.getOrigin()

  function post(path: 'login' | 'change-password', body: object, accessToken?: string): Promise<Response> {
    const headers = new Headers({ 'content-type': 'application/json; charset=utf-8' })
    if (accessToken !== undefined) headers.set('authorization', 'Bearer ' + accessToken)
    return fetch(origin + '/auth/' + path, { method: 'POST', headers, body: JSON.stringify(body) })
  }

  const sensitive = [initial, replacement, wrong]
  const renewedAccessTokens: string[] = []
  for (const username of [firstUser, secondUser]) {
    const limited = await accessBody(await post('login', { username, password: initial, companyId }))
    expect(limited).toHaveProperty('mustChangePassword', true)
    const changed = await accessBody(await post('change-password', {
      oldPassword: initial,
      newPassword: replacement,
    }, limited.accessToken))
    expect(changed).toHaveProperty('mustChangePassword', false)
    assert('refreshToken' in changed && typeof changed.refreshToken === 'string')
    sensitive.push(limited.accessToken, changed.accessToken, changed.refreshToken)
    renewedAccessTokens.push(changed.accessToken)
  }

  const [accessToken] = renewedAccessTokens
  assert(accessToken !== undefined)
  const rejected = await post('change-password', { oldPassword: wrong, newPassword: initial }, accessToken)
  expect(rejected.status).toBe(401)
  expect(await rejected.json()).toEqual({ error: { code: 'invalid_credentials', message: '账号名或密码错误' } })

  {
    using db = new DatabaseSync(config.dbPath, { readOnly: true })
    const rows = db.prepare('SELECT password_hash, must_change_password FROM users ORDER BY username').all()
    expect(rows).toHaveLength(2)
    const salts = rows.map((row) => {
      const stored = row['password_hash']
      assert(typeof stored === 'string')
      expect(row['must_change_password']).toBe(0)
      expect(stored).toMatch(/^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/u)
      return stored.split('$')[4]
    })
    expect(new Set(salts).size).toBe(2)
  }

  const sqliteFiles = (await readdir(root)).filter(name => name === dbName || name.startsWith(dbName + '-'))
  expect(sqliteFiles).toContain(dbName)
  const persisted = await Promise.all(sqliteFiles.map(name => readFile(join(root, name))))
  const log = await readFile(logPath, 'utf8')
  expect(log).toContain(logMarker)
  for (const credential of sensitive) {
    expect(persisted.some(bytes => bytes.includes(credential))).toBe(false)
    expect(log.includes(credential)).toBe(false)
  }
})
