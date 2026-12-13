/** Open enterprise SQLite, check its version, and apply or migrate the schema. */
import { randomBytes } from 'node:crypto'
import { lstat, mkdir, open } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { EnterpriseDbConfig } from '../types.ts'
import { seedEnterpriseDb } from './repository.ts'

/** Enterprise SQLite layout version stored in PRAGMA user_version. */
export const ENTERPRISE_SERVER_SCHEMA_VERSION = 3

/** Default upstream request timeout seeded into settings when no startup value is configured. */
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 30_000

const BUSY_TIMEOUT_MS = 5_000

/** Fallback root company used when a stored account carries no company text. */
export const DEFAULT_COMPANY_NAME = '默认单位'

/** Fallback department used when a stored account carries no department text. */
export const DEFAULT_DEPARTMENT_NAME = '默认部门'

/** An enterprise database cannot be opened with the current version or configuration. */
export class EnterpriseDbError extends Error {
  /**
   * @param code - Stable reason for refusing to open the database.
   * @param message - Safe startup diagnostic.
   */
  constructor(
    readonly code: 'schema-version-mismatch' | 'bootstrap-password-required' | 'unsafe-database-permissions',
    message: string,
  ) {
    super(message)
    this.name = 'EnterpriseDbError'
  }
}

/**
 * Historical schema v1 layout. Exported so the v1 -> v3 migration regression test
 * can build a real v1 database file and upgrade it through {@link openEnterpriseDb}.
 */
export const SCHEMA_V1_SQL = `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    company TEXT NOT NULL,
    department TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
    status TEXT NOT NULL CHECK (status IN ('active', 'disabled')),
    must_change_password INTEGER NOT NULL,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    locked_until INTEGER,
    token_version INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE models (
    id TEXT PRIMARY KEY,
    display_name TEXT,
    upstream_base_url TEXT NOT NULL,
    upstream_api_key TEXT NOT NULL,
    upstream_model TEXT NOT NULL,
    context_length INTEGER NOT NULL,
    max_output_tokens INTEGER,
    supports_tools INTEGER NOT NULL,
    supports_image INTEGER NOT NULL,
    supports_reasoning INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('online', 'offline')),
    visibility TEXT NOT NULL CHECK (visibility IN ('all', 'departments', 'users')),
    updated_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE model_grants (
    model_id TEXT NOT NULL REFERENCES models(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('department', 'user')),
    value TEXT NOT NULL,
    PRIMARY KEY (model_id, kind, value)
  ) STRICT;

  CREATE TABLE client_keys (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    last4 TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'disabled')),
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  ) STRICT;

  CREATE TABLE refresh_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    revoked_at INTEGER,
    replaced_by TEXT
  ) STRICT;

  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    CHECK (
      key NOT IN ('lock_threshold', 'lock_seconds', 'access_ttl_seconds', 'refresh_ttl_seconds')
      OR (value NOT GLOB '*[^0-9]*' AND CAST(value AS INTEGER) >= 1)
    )
  ) STRICT;
`

const AUDIT_LOGS_TABLE_SQL = `
  CREATE TABLE admin_audit_logs (
    id INTEGER PRIMARY KEY,
    timestamp INTEGER NOT NULL,
    admin_user_id TEXT NOT NULL,
    admin_username TEXT NOT NULL,
    action TEXT NOT NULL,
    target_id TEXT,
    summary TEXT,
    result TEXT NOT NULL CHECK (result IN ('ok', 'rejected')),
    error_code TEXT
  ) STRICT;
`

const SETTINGS_V2_CHECK = `
    CHECK (
      key NOT IN ('lock_threshold', 'lock_seconds', 'access_ttl_seconds', 'refresh_ttl_seconds', 'upstream_timeout_ms')
      OR (value NOT GLOB '*[^0-9]*' AND CAST(value AS INTEGER) >= 1)
    )
`

/**
 * Historical schema v2 layout. Exported so the v2 -> v3 migration regression test
 * can build a real v2 database file and upgrade it through {@link openEnterpriseDb}.
 */
export const SCHEMA_V2_SQL = `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    company TEXT NOT NULL,
    department TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
    status TEXT NOT NULL CHECK (status IN ('active', 'disabled')),
    must_change_password INTEGER NOT NULL,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    locked_until INTEGER,
    token_version INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE models (
    id TEXT PRIMARY KEY,
    display_name TEXT,
    upstream_base_url TEXT NOT NULL,
    upstream_api_key TEXT NOT NULL,
    upstream_key_last4 TEXT,
    upstream_model TEXT NOT NULL,
    context_length INTEGER NOT NULL,
    max_output_tokens INTEGER,
    supports_tools INTEGER NOT NULL,
    supports_image INTEGER NOT NULL,
    supports_reasoning INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('online', 'offline')),
    visibility TEXT NOT NULL CHECK (visibility IN ('all', 'departments', 'users')),
    updated_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE model_grants (
    model_id TEXT NOT NULL REFERENCES models(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('department', 'user')),
    value TEXT NOT NULL,
    PRIMARY KEY (model_id, kind, value)
  ) STRICT;

  CREATE TABLE client_keys (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    last4 TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'disabled')),
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  ) STRICT;

  CREATE TABLE refresh_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    revoked_at INTEGER,
    replaced_by TEXT
  ) STRICT;

  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    ${SETTINGS_V2_CHECK}
  ) STRICT;

  ${AUDIT_LOGS_TABLE_SQL}
`

/** Organization tables introduced in schema v3, shared by the fresh layout and the migration. */
const ORG_TABLES_SQL = `
  CREATE TABLE companies (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    parent_id TEXT REFERENCES companies(id),
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;

  CREATE INDEX companies_parent_id ON companies(parent_id);

  CREATE TABLE departments (
    id TEXT PRIMARY KEY,
    company_id TEXT NOT NULL REFERENCES companies(id),
    name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (company_id, name)
  ) STRICT;

  CREATE INDEX departments_company_id ON departments(company_id);
`

const USERS_V3_TABLE_SQL = `
  CREATE TABLE __NAME__ (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    employee_no TEXT NOT NULL UNIQUE,
    company_id TEXT NOT NULL REFERENCES companies(id),
    company TEXT NOT NULL,
    department_id TEXT NOT NULL REFERENCES departments(id),
    department TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
    status TEXT NOT NULL CHECK (status IN ('active', 'disabled')),
    must_change_password INTEGER NOT NULL,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    locked_until INTEGER,
    token_version INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
`

const MODELS_V3_TABLE_SQL = `
  CREATE TABLE __NAME__ (
    id TEXT PRIMARY KEY,
    display_name TEXT,
    upstream_base_url TEXT NOT NULL,
    upstream_api_key TEXT NOT NULL,
    upstream_key_last4 TEXT,
    upstream_model TEXT NOT NULL,
    context_length INTEGER NOT NULL,
    max_output_tokens INTEGER,
    supports_tools INTEGER NOT NULL,
    supports_image INTEGER NOT NULL,
    supports_reasoning INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('online', 'offline')),
    visibility TEXT NOT NULL CHECK (visibility IN ('all', 'companies')),
    updated_at INTEGER NOT NULL
  ) STRICT;
`

const MODEL_GRANTS_V3_TABLE_SQL = `
  CREATE TABLE model_grants (
    model_id TEXT NOT NULL REFERENCES models(id) ON DELETE CASCADE,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    PRIMARY KEY (model_id, company_id)
  ) STRICT;
`

const REFRESH_TOKENS_TABLE_SQL = `
  CREATE TABLE refresh_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    revoked_at INTEGER,
    replaced_by TEXT
  ) STRICT;
`

const CLIENT_KEYS_TABLE_SQL = `
  CREATE TABLE client_keys (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    last4 TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'disabled')),
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  ) STRICT;
`

const SETTINGS_TABLE_SQL = `
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    ${SETTINGS_V2_CHECK}
  ) STRICT;
`

/** Complete schema v3 layout applied to a fresh version-zero database. */
const SCHEMA_V3_SQL = `
  ${ORG_TABLES_SQL}

  ${USERS_V3_TABLE_SQL.replace('__NAME__', 'users')}

  ${MODELS_V3_TABLE_SQL.replace('__NAME__', 'models')}

  ${MODEL_GRANTS_V3_TABLE_SQL}

  ${CLIENT_KEYS_TABLE_SQL}

  ${REFRESH_TOKENS_TABLE_SQL}

  ${SETTINGS_TABLE_SQL}

  ${AUDIT_LOGS_TABLE_SQL}
`

function readSupportedVersion(db: DatabaseSync): number {
  const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number }
  if (version !== 0 && version !== 1 && version !== 2 && version !== ENTERPRISE_SERVER_SCHEMA_VERSION) {
    throw new EnterpriseDbError(
      'schema-version-mismatch',
      'Enterprise database schema version ' + String(version)
        + ' is incompatible with supported version ' + String(ENTERPRISE_SERVER_SCHEMA_VERSION) + '.',
    )
  }
  return version
}

async function requirePrivatePath(path: string, kind: 'directory' | 'file'): Promise<void> {
  if (process.platform === 'win32') return

  const info = await lstat(path)
  const matchesKind = kind === 'directory' ? info.isDirectory() : info.isFile()
  if (matchesKind && info.uid === process.geteuid?.() && (info.mode & 0o077) === 0) return

  throw new EnterpriseDbError(
    'unsafe-database-permissions',
    `Unsafe enterprise database ${kind} ownership, permissions, or path type. `
      + 'Set dbPath to a database file in a dedicated service-owned directory (0700). Use a service-owned regular file (0600) for an existing database.',
  )
}

async function prepareDatabaseFile(path: string): Promise<void> {
  const dataDir = dirname(path)
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  await requirePrivatePath(dataDir, 'directory')
  try {
    const file = await open(path, 'wx', 0o600)
    await file.close()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    await requirePrivatePath(path, 'file')
    // SQLite may checkpoint WAL when closing a writable handle.
    using existing = new DatabaseSync(path, { readOnly: true, timeout: BUSY_TIMEOUT_MS })
    readSupportedVersion(existing)
  }
}

/**
 * Apply the v1 -> v2 incremental migration inside the caller's transaction:
 * add the audit log table, the masked upstream key suffix column, and the
 * widened settings check constraint without discarding any stored row.
 * @param db - Open database with the v1 layout and an active transaction.
 * @param config - Startup configuration supplying the default upstream timeout.
 */
function migrateV1ToV2(db: DatabaseSync, config: EnterpriseDbConfig): void {
  db.exec(AUDIT_LOGS_TABLE_SQL)
  // SQLite rebuilds the table when a CHECK constraint changes; no view, trigger,
  // or foreign key references settings, so a clean copy-and-rename is safe.
  db.exec(`
    CREATE TABLE settings_v2 (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      ${SETTINGS_V2_CHECK}
    ) STRICT;
    INSERT INTO settings_v2 (key, value) SELECT key, value FROM settings;
    DROP TABLE settings;
    ALTER TABLE settings_v2 RENAME TO settings;
  `)
  db.exec('ALTER TABLE models ADD COLUMN upstream_key_last4 TEXT')
  db.exec(`
    UPDATE models
    SET upstream_key_last4 = CASE WHEN length(upstream_api_key) >= 4 THEN substr(upstream_api_key, -4) ELSE NULL END
  `)
  db.prepare(
    "INSERT INTO settings (key, value) VALUES ('upstream_timeout_ms', ?) ON CONFLICT(key) DO NOTHING",
  ).run(String(config.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS))
}

type LegacyUserRow = {
  id: string
  username: string
  display_name: string
  company: string
  department: string
  password_hash: string
  role: string
  status: string
  must_change_password: number
  failed_attempts: number
  locked_until: number | null
  token_version: number
  created_at: number
  updated_at: number
}

type LegacyModelRow = {
  id: string
  display_name: string | null
  upstream_base_url: string
  upstream_api_key: string
  upstream_key_last4: string | null
  upstream_model: string
  context_length: number
  max_output_tokens: number | null
  supports_tools: number
  supports_image: number
  supports_reasoning: number
  status: string
  visibility: string
  updated_at: number
}

type LegacyGrantRow = { model_id: string; kind: string; value: string }

type LegacyRefreshTokenRow = {
  id: string
  user_id: string
  token_hash: string
  created_at: number
  last_used_at: number
  revoked_at: number | null
  replaced_by: string | null
}

function newOrgId(prefix: string): string {
  return prefix + '_' + randomBytes(16).toString('hex')
}

/**
 * Apply the v2 -> v3 organization migration inside the caller's single write
 * transaction: normalize stored company and department text into the new
 * `companies` and `departments` tables, rebuild `users` with the five-field
 * profile (backfilling `employee_no` from `username`), and converge legacy
 * department/user model grants onto company grants. Restricted models whose
 * grants resolve to zero companies fail closed to `companies` + `offline`.
 * @param db - Open database with the v2 layout and an active transaction.
 */
function migrateV2ToV3(db: DatabaseSync): void {
  // Read every legacy row first: the rebuilt tables are swapped in below, so
  // the migration computes all derived data from this in-memory snapshot.
  const users = db.prepare('SELECT * FROM users').all() as unknown as LegacyUserRow[]
  const models = db.prepare('SELECT * FROM models').all() as unknown as LegacyModelRow[]
  const grants = db.prepare('SELECT model_id, kind, value FROM model_grants').all() as unknown as LegacyGrantRow[]
  const refreshTokens = db.prepare('SELECT * FROM refresh_tokens').all() as unknown as LegacyRefreshTokenRow[]
  const now = Date.now()

  // Normalize company and department text into organization records.
  const companyIds = new Map<string, string>()
  const departmentIds = new Map<string, string>()
  const companyNames = new Map<string, string>()
  const departmentNames = new Map<string, string>()

  const companyIdOf = (rawCompany: string): { id: string; name: string } => {
    const name = rawCompany.trim() === '' ? DEFAULT_COMPANY_NAME : rawCompany.trim()
    let id = companyIds.get(name)
    if (id === undefined) {
      id = newOrgId('cmp')
      companyIds.set(name, id)
      companyNames.set(id, name)
    }
    return { id, name }
  }

  const departmentIdOf = (companyId: string, rawDepartment: string): { id: string; name: string } => {
    const name = rawDepartment.trim() === '' ? DEFAULT_DEPARTMENT_NAME : rawDepartment.trim()
    const key = companyId + '\u0000' + name
    let id = departmentIds.get(key)
    if (id === undefined) {
      id = newOrgId('dept')
      departmentIds.set(key, id)
      departmentNames.set(id, name)
    }
    return { id, name }
  }

  type MigratedUser = LegacyUserRow & { employeeNo: string; companyId: string; departmentId: string }
  const migratedUsers: MigratedUser[] = users.map((user) => {
    const company = companyIdOf(user.company)
    const department = departmentIdOf(company.id, user.department)
    return { ...user, employeeNo: user.username, companyId: company.id, departmentId: department.id }
  })

  // Converge legacy department/user grants onto company grants (fail-closed).
  const newGrants = new Map<string, string>()
  const migratedModels = models.map((model) => {
    if (model.visibility === 'all') return { ...model, visibility: 'all' as const }
    const companySet = new Set<string>()
    for (const grant of grants) {
      if (grant.model_id !== model.id) continue
      if (grant.kind === 'department') {
        for (const user of migratedUsers) {
          if (user.department.trim() === grant.value.trim()) companySet.add(user.companyId)
        }
      } else if (grant.kind === 'user') {
        for (const user of migratedUsers) {
          if (user.id === grant.value) companySet.add(user.companyId)
        }
      }
    }
    const visibility = 'companies' as const
    // Fail-closed: a restricted model with no surviving company grant never widens
    // to 'all'; it is parked offline for an administrator to re-scope.
    const status = companySet.size === 0 ? 'offline' : model.status
    for (const companyId of companySet) newGrants.set(model.id + '\u0000' + companyId, companyId)
    return { ...model, visibility, status }
  })

  // Create the organization tables and the rebuilt users/models tables. Foreign
  // keys reference the final table names; every legacy dependent (old
  // refresh_tokens and old model_grants) is dropped before the legacy users
  // and models tables, so no implicit cascade can touch the migrated rows.
  db.exec(ORG_TABLES_SQL)
  const insertCompany = db.prepare('INSERT INTO companies (id, name, parent_id, sort_order, created_at, updated_at) VALUES (?, ?, NULL, 0, ?, ?)')
  for (const [name, id] of [...companyIds].sort((one, two) => one[0].localeCompare(two[0], 'zh-Hans-CN'))) {
    insertCompany.run(id, name, now, now)
  }
  const insertDepartment = db.prepare('INSERT INTO departments (id, company_id, name, sort_order, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)')
  for (const [key, id] of departmentIds) {
    const companyId = key.slice(0, key.indexOf('\u0000'))
    const name = departmentNames.get(id) ?? ''
    insertDepartment.run(id, companyId, name, now, now)
  }

  db.exec(USERS_V3_TABLE_SQL.replace('__NAME__', 'users_v3'))
  const insertUser = db.prepare(`
    INSERT INTO users_v3 (id, username, display_name, employee_no, company_id, company, department_id, department,
      password_hash, role, status, must_change_password, failed_attempts, locked_until, token_version, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  for (const user of migratedUsers) {
    insertUser.run(user.id, user.username, user.display_name, user.employeeNo, user.companyId,
      companyNames.get(user.companyId) ?? '', user.departmentId, departmentNames.get(user.departmentId) ?? '',
      user.password_hash, user.role, user.status, user.must_change_password, user.failed_attempts, user.locked_until,
      user.token_version, user.created_at, user.updated_at)
  }

  db.exec(MODELS_V3_TABLE_SQL.replace('__NAME__', 'models_v3'))
  const insertModel = db.prepare(`
    INSERT INTO models_v3 (id, display_name, upstream_base_url, upstream_api_key, upstream_key_last4, upstream_model,
      context_length, max_output_tokens, supports_tools, supports_image, supports_reasoning, status, visibility, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  for (const model of migratedModels) {
    insertModel.run(model.id, model.display_name, model.upstream_base_url, model.upstream_api_key,
      model.upstream_key_last4, model.upstream_model, model.context_length, model.max_output_tokens,
      model.supports_tools, model.supports_image, model.supports_reasoning, model.status, model.visibility, model.updated_at)
  }

  db.exec('DROP TABLE refresh_tokens')
  db.exec('DROP TABLE model_grants')
  db.exec('DROP TABLE users')
  db.exec('DROP TABLE models')
  db.exec('ALTER TABLE users_v3 RENAME TO users')
  db.exec('ALTER TABLE models_v3 RENAME TO models')
  db.exec(MODEL_GRANTS_V3_TABLE_SQL)
  const insertGrant = db.prepare('INSERT INTO model_grants (model_id, company_id) VALUES (?, ?)')
  for (const [key, companyId] of newGrants) {
    const modelId = key.slice(0, key.indexOf('\u0000'))
    insertGrant.run(modelId, companyId)
  }
  db.exec(REFRESH_TOKENS_TABLE_SQL)
  const insertRefreshToken = db.prepare(`
    INSERT INTO refresh_tokens (id, user_id, token_hash, created_at, last_used_at, revoked_at, replaced_by)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)
  for (const token of refreshTokens) {
    insertRefreshToken.run(token.id, token.user_id, token.token_hash, token.created_at, token.last_used_at,
      token.revoked_at, token.replaced_by)
  }
}

function initializeSchema(db: DatabaseSync, config: EnterpriseDbConfig): void {
  if (readSupportedVersion(db) === ENTERPRISE_SERVER_SCHEMA_VERSION) return

  db.exec('BEGIN IMMEDIATE')
  try {
    // Another process may have finished bootstrapping or migrating while this
    // connection waited for the lock.
    const version = readSupportedVersion(db)
    if (version === 0) {
      const { bootstrapAdminUsername, bootstrapAdminPassword } = config
      if (bootstrapAdminPassword === undefined || bootstrapAdminPassword.length === 0) {
        throw new EnterpriseDbError(
          'bootstrap-password-required',
          'Set bootstrapAdminPassword to initialize the enterprise database.',
        )
      }
      db.exec(SCHEMA_V3_SQL)
      seedEnterpriseDb(db, bootstrapAdminUsername, bootstrapAdminPassword, config.upstreamTimeoutMs)
    } else if (version === 1) {
      migrateV1ToV2(db, config)
      migrateV2ToV3(db)
    } else if (version === 2) {
      migrateV2ToV3(db)
    }
    db.exec('PRAGMA user_version = ' + String(ENTERPRISE_SERVER_SCHEMA_VERSION))
    db.exec('COMMIT')
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

/**
 * Open enterprise persistence with foreign keys enabled and WAL on disk.
 * Bootstrap a version-zero database atomically and migrate version-one and
 * version-two databases to the current layout in one transaction. On POSIX,
 * validate ownership, permissions, and entry types before creating a file or
 * opening an existing file. Read an existing file's schema version before
 * opening it for writing. A failed open closes its connection and rolls back
 * any active transaction.
 * @param config - Resolved database path, bootstrap administrator, and default
 *   upstream timeout configuration.
 * @returns The open database. The caller owns closing the handle.
 */
export async function openEnterpriseDb(config: EnterpriseDbConfig): Promise<DatabaseSync> {
  const inMemory = config.dbPath === ':memory:'
  const path = inMemory ? config.dbPath : resolve(config.dbPath)
  if (!inMemory) await prepareDatabaseFile(path)

  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true, timeout: BUSY_TIMEOUT_MS })
  try {
    initializeSchema(db, config)
    if (!inMemory && db.prepare('PRAGMA journal_mode = WAL').get()?.['journal_mode'] !== 'wal') {
      throw new Error('Could not enable WAL for the enterprise database.')
    }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
