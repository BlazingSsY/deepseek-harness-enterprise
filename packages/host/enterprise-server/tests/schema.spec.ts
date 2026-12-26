import { randomBytes, scryptSync } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, assert, describe, expect, it } from 'vitest'
import {
  DEFAULT_COMPANY_NAME, DEFAULT_DEPARTMENT_NAME, DEFAULT_PROVIDER_DISPLAY_NAME, ENTERPRISE_SERVER_SCHEMA_VERSION,
  openEnterpriseDb, SCHEMA_V1_SQL, SCHEMA_V2_SQL, SCHEMA_V3_SQL, SCHEMA_V4_SQL, SCHEMA_V5_SQL, SCHEMA_V6_SQL,
  SCHEMA_V7_SQL, SCHEMA_V8_SQL,
} from '../src/db/schema.ts'
import { resolvePasswordChangeRequirement } from '../src/db/repository.ts'
import { serializeEnterpriseError } from '../src/http/errors.ts'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function freshDbPath(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-schema-'))
  roots.push(root)
  return join(root, 'data', 'enterprise.sqlite')
}

async function createEmptyDbFixture(dbPath: string): Promise<void> {
  const dataDir = dirname(dbPath)
  await mkdir(dataDir, { mode: 0o700 })
  if (process.platform !== 'win32') await chmod(dataDir, 0o700)
  await writeFile(dbPath, '', { flag: 'wx', mode: 0o600 })
  if (process.platform !== 'win32') await chmod(dbPath, 0o600)
}

function bootstrapConfig(dbPath: string) {
  return {
    dbPath,
    bootstrapAdminUsername: 'admin' + randomBytes(4).toString('hex'),
    bootstrapAdminPassword: randomBytes(24).toString('base64url'),
  }
}

function tableNames(db: DatabaseSync) {
  return db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name")
    .all().map(row => row['name'])
}

describe('enterprise SQLite schema v9', () => {
  it('creates the v9 tables in WAL mode and seeds the organization, settings, and initial administrator', async () => {
    const config = bootstrapConfig(await freshDbPath())

    using db = await openEnterpriseDb(config)

    expect(ENTERPRISE_SERVER_SCHEMA_VERSION).toBe(9)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 9 })
    expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
    expect(tableNames(db)).toEqual([
      'admin_audit_logs', 'client_keys', 'client_release_artifacts', 'client_release_pointers',
      'client_release_uploads', 'client_releases', 'companies', 'departments', 'model_grants', 'models',
      'plugin_market_npm_tarballs', 'plugin_market_packages', 'plugin_market_skills', 'plugin_market_uploads',
      'plugin_market_versions', 'refresh_tokens', 'settings', 'system_notifications', 'token_usage_daily', 'users',
    ])
    expect(db.prepare('SELECT id FROM models').all()).toEqual([])
    expect(db.prepare("SELECT name, type, \"notnull\" AS is_not_null FROM pragma_table_info('models') WHERE name = 'description'").get())
      .toEqual({ name: 'description', type: 'TEXT', is_not_null: 1 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM system_notifications').get()).toEqual({ count: 0 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM token_usage_daily').get()).toEqual({ count: 0 })
    expect(db.prepare('SELECT key, value FROM settings ORDER BY key').all()).toEqual([
      { key: 'access_ttl_seconds', value: '900' },
      { key: 'jwt_secret', value: expect.stringMatching(/^[0-9a-f]{64}$/u) as string },
      { key: 'lock_seconds', value: '900' },
      { key: 'lock_threshold', value: '5' },
      { key: 'password_max_age_days', value: '90' },
      { key: 'provider_display_name', value: DEFAULT_PROVIDER_DISPLAY_NAME },
      { key: 'refresh_ttl_seconds', value: '2592000' },
      { key: 'upstream_timeout_ms', value: '30000' },
    ])
    expect(db.prepare('SELECT COUNT(*) AS count FROM admin_audit_logs').get()).toEqual({ count: 0 })
    expect(db.prepare("SELECT name, type, \"notnull\" AS is_not_null, dflt_value AS defaultValue FROM pragma_table_info('users') WHERE name = 'password_changed_at'").get())
      .toEqual({ name: 'password_changed_at', type: 'INTEGER', is_not_null: 1, defaultValue: '0' })

    const companies = db.prepare('SELECT id, name, parent_id AS parentId, sort_order AS sortOrder FROM companies').all()
    expect(companies).toEqual([{
      id: expect.stringMatching(/^cmp_[0-9a-f]{32}$/u) as string,
      name: DEFAULT_COMPANY_NAME,
      parentId: null,
      sortOrder: 0,
    }])
    const companyId = companies[0]?.['id']
    assert(typeof companyId === 'string')
    expect(db.prepare('SELECT id, company_id AS companyId, name, sort_order AS sortOrder FROM departments').all())
      .toEqual([{
        id: expect.stringMatching(/^dept_[0-9a-f]{32}$/u) as string,
        companyId,
        name: DEFAULT_DEPARTMENT_NAME,
        sortOrder: 0,
      }])

    const users = db.prepare(
      'SELECT id, username, employee_no AS employeeNo, company_id AS companyId, company, department_id AS departmentId, department, '
      + 'password_hash, role, status, must_change_password, failed_attempts, locked_until, token_version FROM users',
    ).all()
    expect(users).toEqual([{
      id: expect.stringMatching(/^usr_[0-9a-f]{32}$/u) as string,
      username: config.bootstrapAdminUsername,
      employeeNo: config.bootstrapAdminUsername,
      companyId,
      company: DEFAULT_COMPANY_NAME,
      departmentId: expect.stringMatching(/^dept_[0-9a-f]{32}$/u) as string,
      department: DEFAULT_DEPARTMENT_NAME,
      password_hash: expect.stringMatching(/^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/u) as string,
      role: 'admin',
      status: 'active',
      must_change_password: 1,
      failed_attempts: 0,
      locked_until: null,
      token_version: 0,
    }])
    const storedHash = users[0]?.['password_hash']
    assert(typeof storedHash === 'string')
    expect(storedHash).not.toContain(config.bootstrapAdminPassword)
    const [, , , , saltHex, digestHex] = storedHash.split('$')
    assert(saltHex !== undefined && digestHex !== undefined)
    const derived = scryptSync(config.bootstrapAdminPassword, Buffer.from(saltHex, 'hex'), 64, { N: 16_384, r: 8, p: 1 })
    expect(derived.toString('hex')).toBe(digestHex)
    // The organization keeps the schema's strict foreign keys consistent.
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it.each([false, true])('preserves administrator and settings on restart (bootstrap password supplied: %s)', async (supplyPassword) => {
    const dbPath = await freshDbPath()
    const config = bootstrapConfig(dbPath)
    const readUsers = (db: DatabaseSync) => db.prepare('SELECT * FROM users ORDER BY id').all()
    const readSettings = (db: DatabaseSync) => db.prepare('SELECT key, value FROM settings ORDER BY key').all()
    let savedUsers
    let savedSettings

    {
      using db = await openEnterpriseDb(config)
      expect(tableNames(db)).toEqual(expect.arrayContaining(['settings', 'users', 'companies', 'departments']))
      expect(db.prepare('UPDATE users SET must_change_password = 0, token_version = 3 WHERE username = ?')
        .run(config.bootstrapAdminUsername).changes).toBe(1)
      expect(db.prepare("UPDATE settings SET value = '12' WHERE key = 'lock_threshold'").run().changes).toBe(1)
      savedUsers = readUsers(db)
      savedSettings = readSettings(db)
    }

    using db = await openEnterpriseDb(supplyPassword ? bootstrapConfig(dbPath) : {
      dbPath,
      bootstrapAdminUsername: config.bootstrapAdminUsername,
    })

    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 9 })
    expect(readUsers(db)).toEqual(savedUsers)
    expect(readSettings(db)).toEqual(savedSettings)
  })

  it('rejects an empty database without a bootstrap password and leaves it uninitialized', async () => {
    const dbPath = await freshDbPath()
    await createEmptyDbFixture(dbPath)

    await expect((async () => {
      const db = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin' })
      db.close()
    })()).rejects.toThrow(/bootstrapAdminPassword|bootstrap.*password|(?:初始|引导).*密码/iu)

    using db = new DatabaseSync(dbPath, { readOnly: true })
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 0 })
    expect(tableNames(db)).toEqual([])
  })

  it('reports both schema versions on rejection and leaves the newer database byte for byte intact', async () => {
    const dbPath = await freshDbPath()
    await createEmptyDbFixture(dbPath)

    {
      using db = new DatabaseSync(dbPath)
      db.exec("CREATE TABLE future_data (value TEXT NOT NULL); INSERT INTO future_data VALUES ('retained'); PRAGMA user_version = 10")
    }
    const before = await readFile(dbPath)

    await expect((async () => {
      const db = await openEnterpriseDb(bootstrapConfig(dbPath))
      db.close()
    })()).rejects.toThrow(/(?=.*\b10\b)(?=.*\b9\b)/su)

    expect(await readFile(dbPath)).toEqual(before)
    using db = new DatabaseSync(dbPath, { readOnly: true })
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 10 })
    expect(db.prepare('SELECT value FROM future_data').all()).toEqual([{ value: 'retained' }])
  })

  it.skipIf(process.platform === 'win32')('rejects a permissive POSIX data directory before creating a database or changing its mode', async () => {
    const dbPath = await freshDbPath()
    const dataDir = dirname(dbPath)
    await mkdir(dataDir, { mode: 0o755 })
    await chmod(dataDir, 0o755)

    await expect(openEnterpriseDb(bootstrapConfig(dbPath)).then((db) => { db.close() }))
      .rejects.toMatchObject({ code: 'unsafe-database-permissions' })

    expect((await stat(dataDir)).mode & 0o777).toBe(0o755)
    expect(await readdir(dataDir)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('rejects a permissive POSIX database in a private directory before seeding credentials', async () => {
    const dbPath = await freshDbPath()
    await createEmptyDbFixture(dbPath)
    {
      using db = new DatabaseSync(dbPath)
      db.exec('PRAGMA user_version = 0')
    }
    await chmod(dbPath, 0o644)
    const before = await readFile(dbPath)

    await expect(openEnterpriseDb(bootstrapConfig(dbPath)).then((db) => { db.close() }))
      .rejects.toMatchObject({ code: 'unsafe-database-permissions' })

    expect((await stat(dbPath)).mode & 0o777).toBe(0o644)
    expect(await readFile(dbPath)).toEqual(before)
    using db = new DatabaseSync(dbPath, { readOnly: true })
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 0 })
    expect(tableNames(db)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('creates the POSIX data directory and database with owner-only modes', async () => {
    const dbPath = await freshDbPath()

    using db = await openEnterpriseDb(bootstrapConfig(dbPath))
    await expect(stat(dirname(dbPath)).then(info => info.mode & 0o777)).resolves.toBe(0o700)
    await expect(stat(dbPath).then(info => info.mode & 0o777)).resolves.toBe(0o600)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 9 })
  })
})

/** Populate a legacy v1 or v2 database with users, models, grants, and a refresh token. */
function populateLegacyData(db: DatabaseSync, start: number): void {
  const adminHash = 'scrypt$16384$8$1$' + 'a'.repeat(32) + '$' + 'b'.repeat(128)
  const memberHash = 'scrypt$16384$8$1$' + 'c'.repeat(32) + '$' + 'd'.repeat(128)
  const orphanHash = 'scrypt$16384$8$1$' + 'e'.repeat(32) + '$' + 'f'.repeat(128)
  const keyHash = 'g'.repeat(64)
  const tokenHash = 'h'.repeat(64)
  db.prepare(`
    INSERT INTO users (id, username, display_name, company, department, password_hash, role, status,
      must_change_password, failed_attempts, locked_until, token_version, created_at, updated_at)
    VALUES ('usr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'admin', '管理员', ' C1 ', ' D1 ', ?, 'admin', 'active', 0, 0, NULL, 3, ?, ?),
      ('usr_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'u1001', '用户一', 'C2', 'D2', ?, 'user', 'active', 1, 2, ?, 0, ?, ?),
      ('usr_cccccccccccccccccccccccccccccccc', 'orphan', '空组织', '', '', ?, 'user', 'active', 0, 0, NULL, 0, ?, ?)
  `).run(adminHash, start, start, memberHash, start + 60_000, start, start, orphanHash, start, start)
  db.prepare(`
    INSERT INTO models (id, display_name, upstream_base_url, upstream_api_key, upstream_model, context_length,
      max_output_tokens, supports_tools, supports_image, supports_reasoning, status, visibility, updated_at)
    VALUES ('A', '模型 A', 'https://upstream.example.invalid/v1', 'sk-upstream-key-1234', 'upstream-a', 64000, 8192,
      1, 0, 1, 'online', 'all', ?),
      ('B', NULL, 'https://upstream.example.invalid/v1', 'sk-upstream-key-5678', 'upstream-b', 128000, NULL,
      0, 1, 0, 'offline', 'departments', ?),
      ('C', '模型 C', 'https://upstream.example.invalid/v1', 'sk-upstream-key-9012', 'upstream-c', 32000, 4096,
      1, 1, 0, 'online', 'users', ?),
      ('D', NULL, 'https://upstream.example.invalid/v1', 'sk-upstream-key-3456', 'upstream-d', 32000, NULL,
      0, 0, 1, 'online', 'users', ?)
  `).run(start, start, start, start)
  db.exec(`
    INSERT INTO model_grants (model_id, kind, value) VALUES
      ('B', 'department', 'D2'),
      ('C', 'user', 'usr_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'),
      ('D', 'user', 'nobody')
  `)
  db.prepare(`
    INSERT INTO client_keys (id, name, key_hash, last4, status, created_at, last_used_at)
    VALUES ('ck_0000000000000001', '发行密钥', ?, 'wxyz', 'active', ?, ?)
  `).run(keyHash, start, start + 1_000)
  db.prepare(`
    INSERT INTO refresh_tokens (id, user_id, token_hash, created_at, last_used_at, revoked_at, replaced_by)
    VALUES ('rt_00000000000000000000000000000001', 'usr_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', ?, ?, ?, NULL, NULL)
  `).run(tokenHash, start, start)
}

function expectMigratedV6(db: DatabaseSync, start: number): void {
  expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 9 })
  expect(tableNames(db)).toEqual([
    'admin_audit_logs', 'client_keys', 'client_release_artifacts', 'client_release_pointers',
    'client_release_uploads', 'client_releases', 'companies', 'departments', 'model_grants', 'models',
    'plugin_market_npm_tarballs', 'plugin_market_packages', 'plugin_market_skills', 'plugin_market_uploads',
    'plugin_market_versions', 'refresh_tokens', 'settings', 'system_notifications', 'token_usage_daily', 'users',
  ])
  expect(db.prepare('SELECT COUNT(*) AS count FROM admin_audit_logs').get()).toEqual({ count: 0 })
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

  // Company and department text is normalized into organization records; blank
  // values fall back to the default company and department.
  const companies = db.prepare('SELECT id, name FROM companies ORDER BY name').all()
  expect(companies).toEqual([
    { id: expect.stringMatching(/^cmp_[0-9a-f]{32}$/u) as string, name: 'C1' },
    { id: expect.stringMatching(/^cmp_[0-9a-f]{32}$/u) as string, name: 'C2' },
    { id: expect.stringMatching(/^cmp_[0-9a-f]{32}$/u) as string, name: DEFAULT_COMPANY_NAME },
  ])
  const companyId = (name: string): string => {
    const id = db.prepare('SELECT id FROM companies WHERE name = ?').get(name)?.['id']
    assert(typeof id === 'string')
    return id
  }
  expect(db.prepare('SELECT company_id AS companyId, name FROM departments ORDER BY name').all()).toMatchObject([
    { companyId: companyId('C1'), name: 'D1' },
    { companyId: companyId('C2'), name: 'D2' },
    { companyId: companyId(DEFAULT_COMPANY_NAME), name: DEFAULT_DEPARTMENT_NAME },
  ])

  // Every stored account survives with its employee number backfilled from its username.
  expect(db.prepare(`
    SELECT u.id, u.username, u.employee_no AS employeeNo, u.company, u.department,
      c.name AS companyName, d.name AS departmentName
    FROM users u JOIN companies c ON c.id = u.company_id JOIN departments d ON d.id = u.department_id
    ORDER BY u.username
  `).all()).toEqual([
    {
      id: 'usr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', username: 'admin', employeeNo: 'admin', company: 'C1',
      department: 'D1', companyName: 'C1', departmentName: 'D1',
    },
    {
      id: 'usr_cccccccccccccccccccccccccccccccc', username: 'orphan', employeeNo: 'orphan', company: DEFAULT_COMPANY_NAME,
      department: DEFAULT_DEPARTMENT_NAME, companyName: DEFAULT_COMPANY_NAME, departmentName: DEFAULT_DEPARTMENT_NAME,
    },
    {
      id: 'usr_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', username: 'u1001', employeeNo: 'u1001', company: 'C2',
      department: 'D2', companyName: 'C2', departmentName: 'D2',
    },
  ])
  expect(db.prepare("SELECT employee_no AS employeeNo FROM users WHERE username = 'u1001'").get()).toEqual({ employeeNo: 'u1001' })

  // Model grants converge onto companies; a restricted model with no surviving
  // company fails closed to companies + offline instead of widening to 'all'.
  expect(db.prepare('SELECT id, status, visibility, description FROM models ORDER BY id').all()).toEqual([
    { id: 'A', status: 'online', visibility: 'all', description: '' },
    { id: 'B', status: 'offline', visibility: 'companies', description: '' },
    { id: 'C', status: 'online', visibility: 'companies', description: '' },
    { id: 'D', status: 'offline', visibility: 'companies', description: '' },
  ])
  expect(db.prepare('SELECT model_id, company_id FROM model_grants ORDER BY model_id').all()).toEqual([
    { model_id: 'B', company_id: companyId('C2') },
    { model_id: 'C', company_id: companyId('C2') },
  ])

  expect(db.prepare('SELECT id, name, key_hash, last4, status, created_at, last_used_at FROM client_keys').all()).toEqual([{
    id: 'ck_0000000000000001', name: '发行密钥', key_hash: 'g'.repeat(64), last4: 'wxyz', status: 'active',
    created_at: start, last_used_at: start + 1_000,
  }])
  expect(db.prepare('SELECT id, user_id, token_hash, created_at, last_used_at, revoked_at, replaced_by FROM refresh_tokens').all()).toEqual([{
    id: 'rt_00000000000000000000000000000001', user_id: 'usr_' + 'b'.repeat(32),
    token_hash: 'h'.repeat(64),
    created_at: start, last_used_at: start, revoked_at: null, replaced_by: null,
  }])
}

describe('enterprise SQLite schema v1 -> v6 migration', () => {
  it('upgrades a populated v1 database losslessly through v2, v3, v4, and v5 to v6 in one transaction', async () => {
    const dbPath = await freshDbPath()
    const start = 1_763_600_000_000
    const v1Settings = [
      ['access_ttl_seconds', '600'],
      ['jwt_secret', 'a'.repeat(64)],
      ['lock_seconds', '1200'],
      ['lock_threshold', '7'],
      ['refresh_ttl_seconds', '86400'],
    ] as const
    {
      await createEmptyDbFixture(dbPath)
      using db = new DatabaseSync(dbPath)
      db.exec(SCHEMA_V1_SQL)
      for (const [key, value] of v1Settings) {
        db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(key, value)
      }
      populateLegacyData(db, start)
      db.exec('PRAGMA user_version = 1')
    }

    using db = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin', upstreamTimeoutMs: 45_000 })

    expectMigratedV6(db, start)
    // The v1 -> v2 step still backfills the masked key suffix and seeds the timeout.
    expect(db.prepare('SELECT id, upstream_key_last4 AS last4 FROM models ORDER BY id').all()).toEqual([
      { id: 'A', last4: '1234' },
      { id: 'B', last4: '5678' },
      { id: 'C', last4: '9012' },
      { id: 'D', last4: '3456' },
    ])
    expect(db.prepare('SELECT key, value FROM settings ORDER BY key').all()).toEqual([
      { key: 'access_ttl_seconds', value: '600' },
      { key: 'jwt_secret', value: 'a'.repeat(64) },
      { key: 'lock_seconds', value: '1200' },
      { key: 'lock_threshold', value: '7' },
      { key: 'password_max_age_days', value: '90' },
      { key: 'refresh_ttl_seconds', value: '86400' },
      { key: 'upstream_timeout_ms', value: '45000' },
    ])

    // Reopening a migrated database is a no-op.
    db.close()
    using again = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin' })
    expect(again.prepare('PRAGMA user_version').get()).toEqual({ user_version: 9 })
    expect(again.prepare('SELECT COUNT(*) AS count FROM model_grants').get()).toEqual({ count: 2 })
  })

  it('seeds the default upstream timeout when the startup config omits one', async () => {
    const dbPath = await freshDbPath()
    {
      await createEmptyDbFixture(dbPath)
      using db = new DatabaseSync(dbPath)
      db.exec(SCHEMA_V1_SQL)
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('jwt_secret', 'a'.repeat(64))
      db.exec('PRAGMA user_version = 1')
    }

    using db = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin' })
    expect(db.prepare("SELECT value FROM settings WHERE key = 'upstream_timeout_ms'").get()).toEqual({ value: '30000' })
  })
})

describe('enterprise SQLite schema v2 -> v6 migration', () => {
  it('upgrades a populated v2 database losslessly in one transaction', async () => {
    const dbPath = await freshDbPath()
    const start = 1_763_600_000_000
    {
      await createEmptyDbFixture(dbPath)
      using db = new DatabaseSync(dbPath)
      db.exec(SCHEMA_V2_SQL)
      for (const [key, value] of [['jwt_secret', 'b'.repeat(64)], ['lock_threshold', '6']] as const) {
        db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(key, value)
      }
      populateLegacyData(db, start)
      db.exec(`
        UPDATE models SET upstream_key_last4 = 'zzzz';
        PRAGMA user_version = 2
      `)
    }

    using db = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin' })

    expectMigratedV6(db, start)
    expect(db.prepare('SELECT key, value FROM settings ORDER BY key').all()).toEqual([
      { key: 'jwt_secret', value: 'b'.repeat(64) },
      { key: 'lock_threshold', value: '6' },
      { key: 'password_max_age_days', value: '90' },
    ])
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('fails closed for restricted models whose grants resolve to zero companies', async () => {
    const dbPath = await freshDbPath()
    const start = 1_763_600_000_000
    {
      await createEmptyDbFixture(dbPath)
      using db = new DatabaseSync(dbPath)
      db.exec(SCHEMA_V2_SQL)
      db.prepare(`
        INSERT INTO users (id, username, display_name, company, department, password_hash, role, status,
          must_change_password, created_at, updated_at)
        VALUES ('usr_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', 'u1', '用户', 'C1', 'D1', 'h', 'user', 'active', 0, ?, ?)
      `).run(start, start)
      db.prepare(`
        INSERT INTO models (id, upstream_base_url, upstream_api_key, upstream_model, context_length,
          supports_tools, supports_image, supports_reasoning, status, visibility, updated_at)
        VALUES ('orphan-department', 'https://x.invalid/v1', 'k', 'm', 1, 0, 0, 0, 'online', 'departments', ?),
          ('orphan-user', 'https://x.invalid/v1', 'k', 'm', 1, 0, 0, 0, 'online', 'users', ?)
      `).run(start, start)
      db.exec(`
        INSERT INTO model_grants (model_id, kind, value) VALUES
          ('orphan-department', 'department', '无此部门'),
          ('orphan-user', 'user', 'nobody')
      `)
      db.exec('PRAGMA user_version = 2')
    }

    using db = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin' })
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 9 })
    expect(db.prepare('SELECT id, status, visibility FROM models ORDER BY id').all()).toEqual([
      { id: 'orphan-department', status: 'offline', visibility: 'companies' },
      { id: 'orphan-user', status: 'offline', visibility: 'companies' },
    ])
    expect(db.prepare('SELECT COUNT(*) AS count FROM model_grants').get()).toEqual({ count: 0 })
  })
})

describe('enterprise SQLite schema v3 -> v6 migration', () => {
  it('upgrades a populated v3 database losslessly and creates the notification and token usage tables', async () => {
    const dbPath = await freshDbPath()
    const start = 1_763_600_000_000
    {
      await createEmptyDbFixture(dbPath)
      using db = new DatabaseSync(dbPath)
      db.exec(SCHEMA_V3_SQL)
      db.prepare(`
        INSERT INTO companies (id, name, parent_id, sort_order, created_at, updated_at)
        VALUES ('cmp_v3', 'C1', NULL, 0, ?, ?)
      `).run(start, start)
      db.prepare(`
        INSERT INTO departments (id, company_id, name, sort_order, created_at, updated_at)
        VALUES ('dept_v3', 'cmp_v3', 'D1', 0, ?, ?)
      `).run(start, start)
      db.prepare(`
        INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department, password_hash,
          role, status, must_change_password, created_at, updated_at)
        VALUES ('usr_v3', 'admin', '管理员', 'admin', 'cmp_v3', 'C1', 'dept_v3', 'D1', 'h', 'admin', 'active', 0, ?, ?)
      `).run(start, start)
      db.prepare(`
        INSERT INTO models (id, display_name, upstream_base_url, upstream_api_key, upstream_key_last4, upstream_model,
          context_length, max_output_tokens, supports_tools, supports_image, supports_reasoning, status, visibility, updated_at)
        VALUES ('A', '模型 A', 'https://upstream.example.invalid/v1', 'k', 'last', 'upstream-a', 64000, 8192, 1, 0, 1, 'online', 'all', ?)
      `).run(start)
      db.prepare(`
        INSERT INTO client_keys (id, name, key_hash, last4, status, created_at)
        VALUES ('ck_v3', 'Key', 'keyhash', 'last', 'active', ?)
      `).run(start)
      db.prepare(`
        INSERT INTO refresh_tokens (id, user_id, token_hash, created_at, last_used_at)
        VALUES ('rt_v3', 'usr_v3', 'tokenhash', ?, ?)
      `).run(start, start)
      db.prepare("INSERT INTO settings (key, value) VALUES ('jwt_secret', ?)").run('c'.repeat(64))
      db.prepare(`
        INSERT INTO admin_audit_logs (timestamp, admin_user_id, admin_username, action, target_id, summary, result, error_code)
        VALUES (?, 'usr_v3', 'admin', 'admin.login', NULL, NULL, 'ok', NULL)
      `).run(start)
      db.exec('PRAGMA user_version = 3')
    }

    using db = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin' })

    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 9 })
    expect(tableNames(db)).toEqual([
      'admin_audit_logs', 'client_keys', 'client_release_artifacts', 'client_release_pointers',
      'client_release_uploads', 'client_releases', 'companies', 'departments', 'model_grants', 'models',
      'plugin_market_npm_tarballs', 'plugin_market_packages', 'plugin_market_skills', 'plugin_market_uploads',
      'plugin_market_versions', 'refresh_tokens', 'settings', 'system_notifications', 'token_usage_daily', 'users',
    ])
    expect(db.prepare('SELECT COUNT(*) AS count FROM system_notifications').get()).toEqual({ count: 0 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM token_usage_daily').get()).toEqual({ count: 0 })
    expect(db.prepare('SELECT id, username, employee_no AS employeeNo, company, department FROM users').all())
      .toEqual([{ id: 'usr_v3', username: 'admin', employeeNo: 'admin', company: 'C1', department: 'D1' }])
    expect(db.prepare('SELECT id, upstream_key_last4 AS last4 FROM models').all()).toEqual([{ id: 'A', last4: 'last' }])
    expect(db.prepare('SELECT id, name, key_hash FROM client_keys').all()).toEqual([{ id: 'ck_v3', name: 'Key', key_hash: 'keyhash' }])
    expect(db.prepare('SELECT id, user_id FROM refresh_tokens').all()).toEqual([{ id: 'rt_v3', user_id: 'usr_v3' }])
    expect(db.prepare("SELECT value FROM settings WHERE key = 'jwt_secret'").get()).toEqual({ value: 'c'.repeat(64) })
    expect(db.prepare('SELECT action, result FROM admin_audit_logs').all()).toEqual([{ action: 'admin.login', result: 'ok' }])
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'idx_system_notifications_published'").get())
      .toEqual({ name: 'idx_system_notifications_published' })
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

    expect(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'idx_token_usage_daily_day_company'").get())
      .toEqual({ name: 'idx_token_usage_daily_day_company' })
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'idx_token_usage_daily_model'").get())
      .toEqual({ name: 'idx_token_usage_daily_model' })
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'idx_token_usage_daily_company'").get())
      .toEqual({ name: 'idx_token_usage_daily_company' })

    db.close()
    using again = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin' })
    expect(again.prepare('PRAGMA user_version').get()).toEqual({ user_version: 9 })
  })
})

describe('enterprise SQLite schema v4 -> v6 migration', () => {
  it('upgrades a populated v4 database losslessly and creates the token usage table, indexes, and model description column', async () => {
    const dbPath = await freshDbPath()
    const start = 1_763_600_000_000
    {
      await createEmptyDbFixture(dbPath)
      using db = new DatabaseSync(dbPath)
      db.exec(SCHEMA_V4_SQL)
      db.prepare(`
        INSERT INTO companies (id, name, parent_id, sort_order, created_at, updated_at)
        VALUES ('cmp_v4', 'C4', NULL, 0, ?, ?)
      `).run(start, start)
      db.prepare(`
        INSERT INTO departments (id, company_id, name, sort_order, created_at, updated_at)
        VALUES ('dept_v4', 'cmp_v4', 'D4', 0, ?, ?)
      `).run(start, start)
      db.prepare(`
        INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department, password_hash,
          role, status, must_change_password, created_at, updated_at)
        VALUES ('usr_v4', 'admin', '管理员', 'admin', 'cmp_v4', 'C4', 'dept_v4', 'D4', 'h', 'admin', 'active', 0, ?, ?)
      `).run(start, start)
      db.prepare(`
        INSERT INTO models (id, display_name, upstream_base_url, upstream_api_key, upstream_key_last4, upstream_model,
          context_length, max_output_tokens, supports_tools, supports_image, supports_reasoning, status, visibility, updated_at)
        VALUES ('M4', '模型 M4', 'https://upstream.example.invalid/v1', 'k4', 'last', 'upstream-m4', 32000, 4096, 1, 0, 0, 'online', 'companies', ?)
      `).run(start)
      db.prepare("INSERT INTO model_grants (model_id, company_id) VALUES ('M4', 'cmp_v4')").run()
      db.prepare("INSERT INTO client_keys (id, name, key_hash, last4, status, created_at) VALUES ('ck_v4', 'Key4', 'keyhash4', 'last', 'active', ?)").run(start)
      db.prepare("INSERT INTO refresh_tokens (id, user_id, token_hash, created_at, last_used_at) VALUES ('rt_v4', 'usr_v4', 'tokenhash4', ?, ?)").run(start, start)
      db.prepare("INSERT INTO settings (key, value) VALUES ('jwt_secret', ?)").run('d'.repeat(64))
      db.prepare(`
        INSERT INTO system_notifications (id, title, version_tag, content, status, published_at, created_by, created_at, updated_at)
        VALUES ('ntf_v4', '通知 V4', 'V4', '保留内容', 'published', ?, 'usr_v4', ?, ?)
      `).run(start, start, start)
      db.prepare(`
        INSERT INTO admin_audit_logs (timestamp, admin_user_id, admin_username, action, target_id, summary, result, error_code)
        VALUES (?, 'usr_v4', 'admin', 'notification.create', 'ntf_v4', '保留审计', 'ok', NULL)
      `).run(start)
      db.exec('PRAGMA user_version = 4')
    }

    using db = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin' })

    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 9 })
    expect(tableNames(db)).toEqual([
      'admin_audit_logs', 'client_keys', 'client_release_artifacts', 'client_release_pointers',
      'client_release_uploads', 'client_releases', 'companies', 'departments', 'model_grants', 'models',
      'plugin_market_npm_tarballs', 'plugin_market_packages', 'plugin_market_skills', 'plugin_market_uploads',
      'plugin_market_versions', 'refresh_tokens', 'settings', 'system_notifications', 'token_usage_daily', 'users',
    ])
    expect(db.prepare('SELECT id, name FROM companies').all()).toEqual([{ id: 'cmp_v4', name: 'C4' }])
    expect(db.prepare('SELECT id, company_id, name FROM departments').all()).toEqual([{ id: 'dept_v4', company_id: 'cmp_v4', name: 'D4' }])
    expect(db.prepare('SELECT id, username, company, department FROM users').all())
      .toEqual([{ id: 'usr_v4', username: 'admin', company: 'C4', department: 'D4' }])
    expect(db.prepare('SELECT model_id, company_id FROM model_grants').all())
      .toEqual([{ model_id: 'M4', company_id: 'cmp_v4' }])
    expect(db.prepare('SELECT id, title, content, status FROM system_notifications').all())
      .toEqual([{ id: 'ntf_v4', title: '通知 V4', content: '保留内容', status: 'published' }])
    expect(db.prepare('SELECT action, summary, result FROM admin_audit_logs').all())
      .toEqual([{ action: 'notification.create', summary: '保留审计', result: 'ok' }])
    expect(db.prepare('SELECT COUNT(*) AS count FROM token_usage_daily').get()).toEqual({ count: 0 })
    for (const index of ['idx_token_usage_daily_day_company', 'idx_token_usage_daily_model', 'idx_token_usage_daily_company']) {
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND name = ?").get(index)).toEqual({ name: index })
    }
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

    db.close()
    using again = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin' })
    expect(again.prepare('PRAGMA user_version').get()).toEqual({ user_version: 9 })
  })
})

describe('enterprise SQLite schema v5 -> v6 migration', () => {
  it('adds the model description column losslessly and defaults existing rows to an empty string', async () => {
    const dbPath = await freshDbPath()
    const start = 1_763_600_000_000
    {
      await createEmptyDbFixture(dbPath)
      using db = new DatabaseSync(dbPath)
      db.exec(SCHEMA_V5_SQL)
      db.prepare(`
        INSERT INTO companies (id, name, parent_id, sort_order, created_at, updated_at)
        VALUES ('cmp_v5', 'C5', NULL, 0, ?, ?)
      `).run(start, start)
      db.prepare(`
        INSERT INTO departments (id, company_id, name, sort_order, created_at, updated_at)
        VALUES ('dept_v5', 'cmp_v5', 'D5', 0, ?, ?)
      `).run(start, start)
      db.prepare(`
        INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department, password_hash,
          role, status, must_change_password, created_at, updated_at)
        VALUES ('usr_v5', 'admin', '管理员', 'admin', 'cmp_v5', 'C5', 'dept_v5', 'D5', 'h', 'admin', 'active', 0, ?, ?)
      `).run(start, start)
      db.prepare(`
        INSERT INTO models (id, display_name, upstream_base_url, upstream_api_key, upstream_key_last4, upstream_model,
          context_length, max_output_tokens, supports_tools, supports_image, supports_reasoning, status, visibility, updated_at)
        VALUES ('M5', '模型 M5', 'https://upstream.example.invalid/v1', 'k5', 'last', 'upstream-m5', 64000, 4096, 1, 1, 0, 'online', 'all', ?)
      `).run(start)
      db.prepare("INSERT INTO settings (key, value) VALUES ('jwt_secret', ?)").run('e'.repeat(64))
      db.exec('PRAGMA user_version = 5')
    }

    using db = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin' })
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 9 })
    expect(tableNames(db)).toEqual([
      'admin_audit_logs', 'client_keys', 'client_release_artifacts', 'client_release_pointers',
      'client_release_uploads', 'client_releases', 'companies', 'departments', 'model_grants', 'models',
      'plugin_market_npm_tarballs', 'plugin_market_packages', 'plugin_market_skills', 'plugin_market_uploads',
      'plugin_market_versions', 'refresh_tokens', 'settings', 'system_notifications', 'token_usage_daily', 'users',
    ])
    expect(db.prepare('SELECT id, display_name, description, supports_image, status FROM models').all()).toEqual([
      { id: 'M5', display_name: '模型 M5', description: '', supports_image: 1, status: 'online' },
    ])
    expect(db.prepare('UPDATE models SET description = ? WHERE id = ?').run('管理员自定义描述', 'M5').changes).toBe(1)
    expect(db.prepare('SELECT description FROM models WHERE id = ?').get('M5')).toEqual({ description: '管理员自定义描述' })
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })
})

describe('enterprise SQLite schema v6 -> v7 migration', () => {
  it('adds the password change timestamp and maximum age setting losslessly and enforces the widened check constraint', async () => {
    const dbPath = await freshDbPath()
    const start = 1_763_600_000_000
    {
      await createEmptyDbFixture(dbPath)
      using db = new DatabaseSync(dbPath)
      db.exec(SCHEMA_V6_SQL)
      db.prepare(`
        INSERT INTO companies (id, name, parent_id, sort_order, created_at, updated_at)
        VALUES ('cmp_v6', 'C6', NULL, 0, ?, ?)
      `).run(start, start)
      db.prepare(`
        INSERT INTO departments (id, company_id, name, sort_order, created_at, updated_at)
        VALUES ('dept_v6', 'cmp_v6', 'D6', 0, ?, ?)
      `).run(start, start)
      db.prepare(`
        INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department, password_hash,
          role, status, must_change_password, created_at, updated_at)
        VALUES ('usr_v6', 'admin', '管理员', 'admin', 'cmp_v6', 'C6', 'dept_v6', 'D6', 'h', 'admin', 'active', 0, ?, ?)
      `).run(start, start)
      db.prepare("INSERT INTO settings (key, value) VALUES ('jwt_secret', ?)").run('f'.repeat(64))
      db.exec('PRAGMA user_version = 6')
    }

    const before = Date.now()
    using db = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin' })
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 9 })
    expect(tableNames(db)).toEqual([
      'admin_audit_logs', 'client_keys', 'client_release_artifacts', 'client_release_pointers',
      'client_release_uploads', 'client_releases', 'companies', 'departments', 'model_grants', 'models',
      'plugin_market_npm_tarballs', 'plugin_market_packages', 'plugin_market_skills', 'plugin_market_uploads',
      'plugin_market_versions', 'refresh_tokens', 'settings', 'system_notifications', 'token_usage_daily', 'users',
    ])
    const migrated = db.prepare(
      "SELECT password_changed_at AS passwordChangedAt FROM users WHERE id = 'usr_v6'",
    ).get()
    assert(typeof migrated?.['passwordChangedAt'] === 'number')
    expect(migrated['passwordChangedAt']).toBeGreaterThanOrEqual(before)
    expect(migrated['passwordChangedAt']).toBeLessThanOrEqual(Date.now())
    expect(db.prepare('SELECT key, value FROM settings ORDER BY key').all()).toEqual([
      { key: 'jwt_secret', value: 'f'.repeat(64) },
      { key: 'password_max_age_days', value: '90' },
    ])
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

    // Explicit legacy-style inserts omit the new column and default to 0, falling back to created_at.
    db.prepare(`
      INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department, password_hash,
        role, status, must_change_password, created_at, updated_at)
      VALUES ('usr_v6_default', 'member', '成员', 'member', 'cmp_v6', 'C6', 'dept_v6', 'D6', 'h', 'user', 'active', 0, ?, ?)
    `).run(start, start)
    expect(db.prepare("SELECT password_changed_at AS passwordChangedAt FROM users WHERE id = 'usr_v6_default'").get())
      .toEqual({ passwordChangedAt: 0 })
    expect(resolvePasswordChangeRequirement(
      { mustChangePassword: 0, passwordChangedAt: 0, createdAt: start }, 90, start + 89 * 86_400_000,
    )).toBeUndefined()
    expect(resolvePasswordChangeRequirement(
      { mustChangePassword: 0, passwordChangedAt: 0, createdAt: start }, 90, start + 90 * 86_400_000,
    )).toBe('expired')

    // The v7 settings CHECK accepts positive integers for the new key and rejects invalid values.
    expect(db.prepare("UPDATE settings SET value = '3650' WHERE key = 'password_max_age_days'").run().changes).toBe(1)
    expect(() => db.prepare("UPDATE settings SET value = '0' WHERE key = 'password_max_age_days'").run()).toThrow()
    expect(() => db.prepare("UPDATE settings SET value = '-1' WHERE key = 'password_max_age_days'").run()).toThrow()
    expect(() => db.prepare("UPDATE settings SET value = 'abc' WHERE key = 'password_max_age_days'").run()).toThrow()

    // Reopening a migrated database is a no-op and preserves the updated policy.
    db.close()
    using again = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin' })
    expect(again.prepare('PRAGMA user_version').get()).toEqual({ user_version: 9 })
    expect(again.prepare("SELECT value FROM settings WHERE key = 'password_max_age_days'").get())
      .toEqual({ value: '3650' })
  })
})

describe('enterprise SQLite schema v7 -> v8 migration', () => {
  it('adds the four client release tables and indexes losslessly in one transaction', async () => {
    const dbPath = await freshDbPath()
    const start = 1_763_600_000_000
    {
      await createEmptyDbFixture(dbPath)
      using db = new DatabaseSync(dbPath)
      db.exec(SCHEMA_V7_SQL)
      db.prepare(`
        INSERT INTO companies (id, name, parent_id, sort_order, created_at, updated_at)
        VALUES ('cmp_v7', 'C7', NULL, 0, ?, ?)
      `).run(start, start)
      db.prepare(`
        INSERT INTO departments (id, company_id, name, sort_order, created_at, updated_at)
        VALUES ('dept_v7', 'cmp_v7', 'D7', 0, ?, ?)
      `).run(start, start)
      db.prepare(`
        INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department, password_hash,
          role, status, must_change_password, created_at, updated_at)
        VALUES ('usr_v7', 'admin', '管理员', 'admin', 'cmp_v7', 'C7', 'dept_v7', 'D7', 'h', 'admin', 'active', 0, ?, ?)
      `).run(start, start)
      db.prepare("INSERT INTO settings (key, value) VALUES ('jwt_secret', ?)").run('b'.repeat(64))
      db.prepare(`
        INSERT INTO client_keys (id, name, key_hash, last4, status, created_at)
        VALUES ('ck_v7', 'Key V7', '${'c'.repeat(64)}', 'abcd', 'active', ?)
      `).run(start)
      db.exec('PRAGMA user_version = 7')
    }

    using db = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin' })
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 9 })
    expect(tableNames(db)).toEqual([
      'admin_audit_logs', 'client_keys', 'client_release_artifacts', 'client_release_pointers',
      'client_release_uploads', 'client_releases', 'companies', 'departments', 'model_grants', 'models',
      'plugin_market_npm_tarballs', 'plugin_market_packages', 'plugin_market_skills', 'plugin_market_uploads',
      'plugin_market_versions', 'refresh_tokens', 'settings', 'system_notifications', 'token_usage_daily', 'users',
    ])
    expect(db.prepare('SELECT id, username, company, department FROM users').all())
      .toEqual([{ id: 'usr_v7', username: 'admin', company: 'C7', department: 'D7' }])
    expect(db.prepare('SELECT id, name, key_hash FROM client_keys').all())
      .toEqual([{ id: 'ck_v7', name: 'Key V7', key_hash: 'c'.repeat(64) }])
    expect(db.prepare("SELECT value FROM settings WHERE key = 'jwt_secret'").get()).toEqual({ value: 'b'.repeat(64) })
    expect(db.prepare('SELECT COUNT(*) AS count FROM client_releases').get()).toEqual({ count: 0 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM client_release_artifacts').get()).toEqual({ count: 0 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM client_release_pointers').get()).toEqual({ count: 0 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM client_release_uploads').get()).toEqual({ count: 0 })
    for (const index of [
      'client_releases_status_updated', 'client_release_artifacts_release', 'client_release_uploads_expires',
    ]) {
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND name = ?").get(index)).toEqual({ name: index })
    }
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

    db.close()
    using again = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin' })
    expect(again.prepare('PRAGMA user_version').get()).toEqual({ user_version: 9 })
  })
})

describe('enterprise SQLite schema v8 -> v9 migration', () => {
  it('adds the five STRICT plugin market tables and indexes losslessly in one transaction', async () => {
    const dbPath = await freshDbPath()
    const start = 1_763_600_000_000
    {
      await createEmptyDbFixture(dbPath)
      using db = new DatabaseSync(dbPath)
      db.exec(SCHEMA_V8_SQL)
      db.prepare(`
        INSERT INTO companies (id, name, parent_id, sort_order, created_at, updated_at)
        VALUES ('cmp_v8', 'C8', NULL, 0, ?, ?)
      `).run(start, start)
      db.prepare(`
        INSERT INTO departments (id, company_id, name, sort_order, created_at, updated_at)
        VALUES ('dept_v8', 'cmp_v8', 'D8', 0, ?, ?)
      `).run(start, start)
      db.prepare(`
        INSERT INTO users (id, username, display_name, employee_no, company_id, company, department_id, department, password_hash,
          role, status, must_change_password, created_at, updated_at)
        VALUES ('usr_v8', 'admin', '管理员', 'admin', 'cmp_v8', 'C8', 'dept_v8', 'D8', 'h', 'admin', 'active', 0, ?, ?)
      `).run(start, start)
      db.prepare("INSERT INTO settings (key, value) VALUES ('jwt_secret', ?)").run('a'.repeat(64))
      db.prepare(`
        INSERT INTO client_keys (id, name, key_hash, last4, status, created_at)
        VALUES ('ck_v8', 'Key V8', '${'d'.repeat(64)}', 'wxyz', 'active', ?)
      `).run(start)
      db.prepare(`
        INSERT INTO client_releases (id, app_version, revision, display_version, release_notes, status, created_by, created_at, updated_at)
        VALUES ('rel_v8', '0.2.1', 0, '0.2.1', '保留版本', 'published', 'usr_v8', ?, ?)
      `).run(start, start)
      db.exec('PRAGMA user_version = 8')
    }

    using db = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin' })
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 9 })
    expect(tableNames(db)).toEqual([
      'admin_audit_logs', 'client_keys', 'client_release_artifacts', 'client_release_pointers',
      'client_release_uploads', 'client_releases', 'companies', 'departments', 'model_grants', 'models',
      'plugin_market_npm_tarballs', 'plugin_market_packages', 'plugin_market_skills', 'plugin_market_uploads',
      'plugin_market_versions', 'refresh_tokens', 'settings', 'system_notifications', 'token_usage_daily', 'users',
    ])
    expect(db.prepare('SELECT id, username, company, department FROM users').all())
      .toEqual([{ id: 'usr_v8', username: 'admin', company: 'C8', department: 'D8' }])
    expect(db.prepare('SELECT id, name, key_hash FROM client_keys').all())
      .toEqual([{ id: 'ck_v8', name: 'Key V8', key_hash: 'd'.repeat(64) }])
    expect(db.prepare("SELECT value FROM settings WHERE key = 'jwt_secret'").get()).toEqual({ value: 'a'.repeat(64) })
    expect(db.prepare('SELECT id, display_version, release_notes, status FROM client_releases').all())
      .toEqual([{ id: 'rel_v8', display_version: '0.2.1', release_notes: '保留版本', status: 'published' }])

    const newTables = [
      'plugin_market_packages',
      'plugin_market_versions',
      'plugin_market_npm_tarballs',
      'plugin_market_skills',
      'plugin_market_uploads',
    ] as const
    const tableList = db.prepare('PRAGMA table_list').all()
    for (const table of newTables) {
      expect(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 0 })
      const entry = tableList.find(row => row['name'] === table)
      expect(entry?.['strict']).toBe(1)
    }
    for (const index of [
      'plugin_market_packages_status',
      'plugin_market_versions_status',
      'plugin_market_npm_tarballs_role',
      'plugin_market_skills_status',
      'plugin_market_uploads_expires',
    ]) {
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND name = ?").get(index)).toEqual({ name: index })
    }
    // Verify STRICT enforcement rejects a non-integer string stored in an INTEGER column.
    expect(() => db.prepare(
      "INSERT INTO plugin_market_packages (package_name, recommended, created_at, updated_at) VALUES ('strict-check', 'not-an-int', ?, ?)",
    ).run(start, start)).toThrow()
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

    db.close()
    using again = await openEnterpriseDb({ dbPath, bootstrapAdminUsername: 'admin' })
    expect(again.prepare('PRAGMA user_version').get()).toEqual({ user_version: 9 })
  })
})

describe('enterprise HTTP errors', () => {
  it.each([
    { code: 'invalid_request', status: 400, fields: { field: 'name' } },
    { code: 'account_locked', status: 423, fields: { retryAfterSeconds: 840 } },
    { code: 'upstream_error', status: 502, fields: {} },
  ] as const)('serializes $code as HTTP $status with its permitted fields and no internal details', async ({ code, status, fields }) => {
    const internalDetails = [
      randomBytes(24).toString('base64url'), // Password
      randomBytes(24).toString('base64url'), // Access token
      randomBytes(24).toString('base64url'), // Client key
      randomBytes(24).toString('base64url'), // Upstream key
      'https://' + randomBytes(8).toString('hex') + '.example.invalid/v1',
      'SQLITE_BUSY while opening the database',
    ]

    const response = serializeEnterpriseError(code, {
      field: 'name',
      retryAfterSeconds: 840,
      cause: new Error(internalDetails.join('\n')),
    })
    const body = await response.text()

    expect(response.status).toBe(status)
    expect(response.headers.get('content-type')).toMatch(/^application\/json(?:;|$)/iu)
    expect(JSON.parse(body)).toEqual({
      error: { code, message: expect.stringMatching(/[\u3400-\u9fff]/u) as string, ...fields },
    })
    const headers = JSON.stringify([...response.headers])
    for (const detail of internalDetails) {
      expect(body).not.toContain(detail)
      expect(headers).not.toContain(detail)
    }
  })
})
