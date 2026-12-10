/** Open enterprise SQLite, check its version, and apply the initial schema. */
import { lstat, mkdir, open } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { EnterpriseDbConfig } from '../types.ts'
import { seedEnterpriseDb } from './repository.ts'

/** Enterprise SQLite layout version stored in PRAGMA user_version. */
export const ENTERPRISE_SERVER_SCHEMA_VERSION = 1

const BUSY_TIMEOUT_MS = 5_000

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

const SCHEMA_V1 = `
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

function readSupportedVersion(db: DatabaseSync): number {
  const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number }
  if (version !== 0 && version !== ENTERPRISE_SERVER_SCHEMA_VERSION) {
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

function initializeSchema(db: DatabaseSync, config: EnterpriseDbConfig): void {
  if (readSupportedVersion(db) === ENTERPRISE_SERVER_SCHEMA_VERSION) return

  db.exec('BEGIN IMMEDIATE')
  // Another process may have finished bootstrapping while this connection waited for the lock.
  if (readSupportedVersion(db) === 0) {
    const { bootstrapAdminUsername, bootstrapAdminPassword } = config
    if (bootstrapAdminPassword === undefined || bootstrapAdminPassword.length === 0) {
      throw new EnterpriseDbError(
        'bootstrap-password-required',
        'Set bootstrapAdminPassword to initialize the enterprise database.',
      )
    }
    db.exec(SCHEMA_V1)
    seedEnterpriseDb(db, bootstrapAdminUsername, bootstrapAdminPassword)
    db.exec('PRAGMA user_version = ' + String(ENTERPRISE_SERVER_SCHEMA_VERSION))
  }
  db.exec('COMMIT')
}

/**
 * Open enterprise persistence with foreign keys enabled and WAL on disk.
 * Bootstrap a version-zero database atomically. On POSIX, validate ownership,
 * permissions, and entry types before creating a file or opening an existing
 * file. Read an existing file's schema version before opening it for writing.
 * A failed open closes its connection and rolls back any active transaction.
 * @param config - Resolved database path and bootstrap administrator configuration.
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
