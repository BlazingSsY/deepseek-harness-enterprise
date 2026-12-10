import { randomBytes, scryptSync } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, assert, describe, expect, it } from 'vitest'
import { ENTERPRISE_SERVER_SCHEMA_VERSION, openEnterpriseDb } from '../src/db/schema.ts'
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

describe('enterprise SQLite schema v1', () => {
  it('creates the v1 tables in WAL mode and seeds the settings and initial administrator', async () => {
    const config = bootstrapConfig(await freshDbPath())

    using db = await openEnterpriseDb(config)

    expect(ENTERPRISE_SERVER_SCHEMA_VERSION).toBe(1)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 1 })
    expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
    expect(tableNames(db)).toEqual(['client_keys', 'model_grants', 'models', 'refresh_tokens', 'settings', 'users'])
    expect(db.prepare('SELECT id FROM models').all()).toEqual([])
    expect(db.prepare('SELECT key, value FROM settings ORDER BY key').all()).toEqual([
      { key: 'access_ttl_seconds', value: '900' },
      { key: 'jwt_secret', value: expect.stringMatching(/^[0-9a-f]{64}$/u) as string },
      { key: 'lock_seconds', value: '900' },
      { key: 'lock_threshold', value: '5' },
      { key: 'refresh_ttl_seconds', value: '2592000' },
    ])

    const users = db.prepare(
      'SELECT id, username, password_hash, role, status, must_change_password, failed_attempts, locked_until, token_version FROM users',
    ).all()
    expect(users).toEqual([{
      id: expect.stringMatching(/^usr_[0-9a-f]{32}$/u) as string,
      username: config.bootstrapAdminUsername,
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
      expect(tableNames(db)).toEqual(expect.arrayContaining(['settings', 'users']))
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

    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 1 })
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
      db.exec("CREATE TABLE future_data (value TEXT NOT NULL); INSERT INTO future_data VALUES ('retained'); PRAGMA user_version = 2")
    }
    const before = await readFile(dbPath)

    await expect((async () => {
      const db = await openEnterpriseDb(bootstrapConfig(dbPath))
      db.close()
    })()).rejects.toThrow(/(?=.*\b2\b)(?=.*\b1\b)/su)

    expect(await readFile(dbPath)).toEqual(before)
    using db = new DatabaseSync(dbPath, { readOnly: true })
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 2 })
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
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 1 })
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
