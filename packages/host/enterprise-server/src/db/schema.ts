/** Open enterprise SQLite, check its version, and apply or migrate the schema. */
import { randomBytes } from 'node:crypto'
import { lstat, mkdir, open } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { EnterpriseDbConfig } from '../types.ts'
import { seedEnterpriseDb } from './repository.ts'

/** Enterprise SQLite layout version stored in PRAGMA user_version. */
export const ENTERPRISE_SERVER_SCHEMA_VERSION = 9

/** Default maximum password age in days before a forced change. */
export const DEFAULT_PASSWORD_MAX_AGE_DAYS = 90

/** Inclusive minimum accepted for the password maximum age setting in days. */
export const PASSWORD_MAX_AGE_DAYS_MIN = 1

/** Inclusive maximum accepted for the password maximum age setting in days. */
export const PASSWORD_MAX_AGE_DAYS_MAX = 3650

/** Default upstream request timeout seeded into settings when no startup value is configured. */
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 30_000

/** Default provider display name shown in the clients' model catalog. */
export const DEFAULT_PROVIDER_DISPLAY_NAME = '机载'

/** Inclusive maximum character length accepted for the client provider display name. */
export const PROVIDER_DISPLAY_NAME_MAX_LENGTH = 40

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

/** Model table with the schema v6 administrator description column. */
const MODELS_V6_TABLE_SQL = `
  CREATE TABLE __NAME__ (
    id TEXT PRIMARY KEY,
    display_name TEXT,
    description TEXT NOT NULL DEFAULT '',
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

/**
 * Complete schema v3 layout. Exported so the v3 -> v4 migration regression test
 * can build a real v3 database file and upgrade it through {@link openEnterpriseDb}.
 */
export const SCHEMA_V3_SQL = `
  ${ORG_TABLES_SQL}

  ${USERS_V3_TABLE_SQL.replace('__NAME__', 'users')}

  ${MODELS_V3_TABLE_SQL.replace('__NAME__', 'models')}

  ${MODEL_GRANTS_V3_TABLE_SQL}

  ${CLIENT_KEYS_TABLE_SQL}

  ${REFRESH_TOKENS_TABLE_SQL}

  ${SETTINGS_TABLE_SQL}

  ${AUDIT_LOGS_TABLE_SQL}
`

/** Notification tables introduced in schema v4, shared by the fresh layout and the migration. */
const SYSTEM_NOTIFICATIONS_TABLE_SQL = `
  CREATE TABLE system_notifications (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    version_tag TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('draft', 'published', 'unpublished')),
    published_at INTEGER,
    created_by TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;

  CREATE INDEX idx_system_notifications_published ON system_notifications(status, published_at DESC);
`

/** Token usage daily aggregate table introduced in schema v5, shared by the fresh layout and the migration. */
const TOKEN_USAGE_DAILY_TABLE_SQL = `
  CREATE TABLE token_usage_daily (
    day_key TEXT NOT NULL,
    company_id TEXT NOT NULL,
    department_id TEXT NOT NULL DEFAULT '',
    user_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    model_display_name TEXT NOT NULL DEFAULT '',
    company_name_snapshot TEXT NOT NULL DEFAULT '',
    department_name_snapshot TEXT NOT NULL DEFAULT '',
    request_count INTEGER NOT NULL DEFAULT 0,
    exact_request_count INTEGER NOT NULL DEFAULT 0,
    estimated_request_count INTEGER NOT NULL DEFAULT 0,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    first_request_at INTEGER NOT NULL,
    last_request_at INTEGER NOT NULL,
    PRIMARY KEY (day_key, company_id, department_id, user_id, model_id)
  ) STRICT;

  CREATE INDEX idx_token_usage_daily_day_company ON token_usage_daily(day_key, company_id, department_id);
  CREATE INDEX idx_token_usage_daily_model ON token_usage_daily(model_id, day_key);
  CREATE INDEX idx_token_usage_daily_company ON token_usage_daily(company_id, day_key);
`

/**
 * Complete schema v4 layout. Exported so the v4 -> v5 migration regression test
 * can build a real v4 database file and upgrade it through {@link openEnterpriseDb}.
 */
export const SCHEMA_V4_SQL = `
  ${SCHEMA_V3_SQL}

  ${SYSTEM_NOTIFICATIONS_TABLE_SQL}
`

/** Complete schema v5 layout. Exported so the v5 -> v6 migration regression test
 * can build a real v5 database file and upgrade it through {@link openEnterpriseDb}. */
export const SCHEMA_V5_SQL = `
  ${SCHEMA_V4_SQL}

  ${TOKEN_USAGE_DAILY_TABLE_SQL}
`

/**
 * Historical schema v6 layout. Exported so the v6 -> v7 migration regression test
 * can build a real v6 database file and upgrade it through {@link openEnterpriseDb}.
 */
export const SCHEMA_V6_SQL = `
  ${ORG_TABLES_SQL}

  ${USERS_V3_TABLE_SQL.replace('__NAME__', 'users')}

  ${MODELS_V6_TABLE_SQL.replace('__NAME__', 'models')}

  ${MODEL_GRANTS_V3_TABLE_SQL}

  ${CLIENT_KEYS_TABLE_SQL}

  ${REFRESH_TOKENS_TABLE_SQL}

  ${SETTINGS_TABLE_SQL}

  ${AUDIT_LOGS_TABLE_SQL}

  ${SYSTEM_NOTIFICATIONS_TABLE_SQL}

  ${TOKEN_USAGE_DAILY_TABLE_SQL}
`

/** Users table template with the schema v7 credential change timestamp column. */
const USERS_V7_TABLE_SQL = USERS_V3_TABLE_SQL.replace(
  '    must_change_password INTEGER NOT NULL,\n',
  '    must_change_password INTEGER NOT NULL,\n    password_changed_at INTEGER NOT NULL DEFAULT 0,\n',
)

const SETTINGS_V7_CHECK = `
    CHECK (
      key NOT IN (
        'lock_threshold',
        'lock_seconds',
        'access_ttl_seconds',
        'refresh_ttl_seconds',
        'upstream_timeout_ms',
        'password_max_age_days'
      )
      OR (value NOT GLOB '*[^0-9]*' AND CAST(value AS INTEGER) >= 1)
    )
`

const SETTINGS_V7_TABLE_SQL = `
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    ${SETTINGS_V7_CHECK}
  ) STRICT;
`

/**
 * Complete schema v7 layout. Exported so migration tests can inspect the fresh
 * layout with the password change timestamp and maximum age setting.
 */
export const SCHEMA_V7_SQL = `
  ${ORG_TABLES_SQL}

  ${USERS_V7_TABLE_SQL.replace('__NAME__', 'users')}

  ${MODELS_V6_TABLE_SQL.replace('__NAME__', 'models')}

  ${MODEL_GRANTS_V3_TABLE_SQL}

  ${CLIENT_KEYS_TABLE_SQL}

  ${REFRESH_TOKENS_TABLE_SQL}

  ${SETTINGS_V7_TABLE_SQL}

  ${AUDIT_LOGS_TABLE_SQL}

  ${SYSTEM_NOTIFICATIONS_TABLE_SQL}

  ${TOKEN_USAGE_DAILY_TABLE_SQL}
`

/** Client release tables introduced in schema v8, shared by the fresh layout and the migration. */
const CLIENT_RELEASE_TABLES_SQL = `
  CREATE TABLE client_releases (
    id TEXT PRIMARY KEY,
    app_version TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
    display_version TEXT NOT NULL UNIQUE,
    release_notes TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK (status IN ('draft', 'published', 'deprecated')),
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    published_at INTEGER,
    UNIQUE (app_version, revision)
  ) STRICT;

  CREATE INDEX client_releases_status_updated ON client_releases(status, updated_at DESC);

  CREATE TABLE client_release_artifacts (
    id TEXT PRIMARY KEY,
    release_id TEXT NOT NULL REFERENCES client_releases(id) ON DELETE CASCADE,
    target_key TEXT NOT NULL CHECK (target_key IN (
      'win-x64-nsis', 'win-x64-portable-zip',
      'kylin-x64-deb', 'kylin-x64-appimage',
      'kylin-arm64-deb', 'kylin-arm64-appimage'
    )),
    platform TEXT NOT NULL CHECK (platform IN ('windows', 'linux')),
    arch TEXT NOT NULL CHECK (arch IN ('x64', 'arm64')),
    package_type TEXT NOT NULL CHECK (package_type IN ('nsis', 'portable-zip', 'deb', 'appimage')),
    filename TEXT NOT NULL,
    relative_path TEXT NOT NULL,
    size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
    sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
    uploaded_by TEXT NOT NULL,
    uploaded_at INTEGER NOT NULL,
    UNIQUE (release_id, target_key)
  ) STRICT;

  CREATE INDEX client_release_artifacts_release ON client_release_artifacts(release_id);

  CREATE TABLE client_release_pointers (
    target_key TEXT PRIMARY KEY CHECK (target_key IN (
      'win-x64-nsis', 'win-x64-portable-zip',
      'kylin-x64-deb', 'kylin-x64-appimage',
      'kylin-arm64-deb', 'kylin-arm64-appimage'
    )),
    release_id TEXT NOT NULL REFERENCES client_releases(id),
    artifact_id TEXT NOT NULL REFERENCES client_release_artifacts(id),
    is_rollback INTEGER NOT NULL DEFAULT 0 CHECK (is_rollback IN (0, 1)),
    updated_by TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE client_release_uploads (
    id TEXT PRIMARY KEY,
    release_id TEXT NOT NULL REFERENCES client_releases(id) ON DELETE CASCADE,
    target_key TEXT NOT NULL CHECK (target_key IN (
      'win-x64-nsis', 'win-x64-portable-zip',
      'kylin-x64-deb', 'kylin-x64-appimage',
      'kylin-arm64-deb', 'kylin-arm64-appimage'
    )),
    filename TEXT NOT NULL,
    declared_size_bytes INTEGER NOT NULL CHECK (declared_size_bytes > 0),
    expected_sha256 TEXT CHECK (expected_sha256 IS NULL OR length(expected_sha256) = 64),
    received_bytes INTEGER NOT NULL DEFAULT 0 CHECK (received_bytes >= 0),
    next_part_index INTEGER NOT NULL DEFAULT 0 CHECK (next_part_index >= 0),
    temp_relative_path TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT;

  CREATE INDEX client_release_uploads_expires ON client_release_uploads(expires_at);
`

/**
 * Complete schema v8 layout. Exported so migration tests can inspect the fresh
 * layout containing the client release, artifact, pointer, and upload tables.
 */
export const SCHEMA_V8_SQL = `
  ${SCHEMA_V7_SQL}

  ${CLIENT_RELEASE_TABLES_SQL}
`

/**
 * Apply the v7 -> v8 client release migration inside the caller's transaction:
 * create the four release tables and their indexes without touching any
 * existing enterprise data.
 * @param db - Open database with the v7 layout and an active transaction.
 */
export function migrateV7ToV8(db: DatabaseSync): void {
  db.exec(CLIENT_RELEASE_TABLES_SQL)
}

/** Plugin market, npm registry, standalone skills, and chunked upload tables introduced in schema v9. */
const PLUGIN_MARKET_TABLES_SQL = `
  CREATE TABLE plugin_market_packages (
    package_name TEXT PRIMARY KEY,
    title_zh TEXT,
    title_en TEXT,
    description_zh TEXT,
    description_en TEXT,
    category TEXT NOT NULL DEFAULT 'tools',
    labels_json TEXT NOT NULL DEFAULT '[]',
    keywords_json TEXT NOT NULL DEFAULT '[]',
    author TEXT,
    homepage TEXT,
    repository_url TEXT,
    icon TEXT,
    status TEXT NOT NULL CHECK(status IN ('published', 'unpublished')) DEFAULT 'published',
    recommended INTEGER NOT NULL DEFAULT 0 CHECK(recommended IN (0, 1)),
    admin_override_status INTEGER NOT NULL DEFAULT 0 CHECK(admin_override_status IN (0, 1)),
    admin_override_meta INTEGER NOT NULL DEFAULT 0 CHECK(admin_override_meta IN (0, 1)),
    admin_override_recommended INTEGER NOT NULL DEFAULT 0 CHECK(admin_override_recommended IN (0, 1)),
    source_origin TEXT NOT NULL CHECK(source_origin IN ('seed', 'upload')) DEFAULT 'upload',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;

  CREATE INDEX plugin_market_packages_status ON plugin_market_packages(status, category);

  CREATE TABLE plugin_market_versions (
    package_name TEXT NOT NULL REFERENCES plugin_market_packages(package_name) ON DELETE CASCADE,
    version TEXT NOT NULL,
    tarball_filename TEXT NOT NULL,
    tarball_relpath TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    shasum TEXT NOT NULL,
    integrity TEXT NOT NULL,
    engines_dsh TEXT,
    engines_node TEXT,
    dependencies_json TEXT NOT NULL DEFAULT '{}',
    peer_dependencies_json TEXT NOT NULL DEFAULT '{}',
    publish_timestamp INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('published', 'unpublished')) DEFAULT 'published',
    admin_override_status INTEGER NOT NULL DEFAULT 0 CHECK(admin_override_status IN (0, 1)),
    has_detail INTEGER NOT NULL DEFAULT 0 CHECK(has_detail IN (0, 1)),
    detail_relpath TEXT,
    source_origin TEXT NOT NULL CHECK(source_origin IN ('seed', 'upload')) DEFAULT 'upload',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (package_name, version)
  ) STRICT;

  CREATE INDEX plugin_market_versions_status ON plugin_market_versions(status);

  CREATE TABLE plugin_market_npm_tarballs (
    package_name TEXT NOT NULL,
    version TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('plugin', 'dependency')) DEFAULT 'dependency',
    tarball_filename TEXT NOT NULL,
    tarball_relpath TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    shasum TEXT NOT NULL,
    integrity TEXT NOT NULL,
    package_json_raw TEXT NOT NULL,
    publish_timestamp INTEGER NOT NULL,
    source_origin TEXT NOT NULL CHECK(source_origin IN ('seed', 'upload')) DEFAULT 'upload',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (package_name, version)
  ) STRICT;

  CREATE INDEX plugin_market_npm_tarballs_role ON plugin_market_npm_tarballs(role);

  CREATE TABLE plugin_market_skills (
    skill_name TEXT PRIMARY KEY,
    version TEXT NOT NULL,
    title_zh TEXT,
    title_en TEXT,
    description_zh TEXT,
    description_en TEXT,
    category TEXT NOT NULL DEFAULT 'tools',
    tags_json TEXT NOT NULL DEFAULT '[]',
    architectures_json TEXT NOT NULL DEFAULT '["amd64"]',
    runtime_condition TEXT,
    prerequisites TEXT,
    tarball_sha256 TEXT NOT NULL,
    tarball_relpath TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('published', 'unpublished')) DEFAULT 'published',
    recommended INTEGER NOT NULL DEFAULT 0 CHECK(recommended IN (0, 1)),
    admin_override_status INTEGER NOT NULL DEFAULT 0 CHECK(admin_override_status IN (0, 1)),
    admin_override_meta INTEGER NOT NULL DEFAULT 0 CHECK(admin_override_meta IN (0, 1)),
    admin_override_recommended INTEGER NOT NULL DEFAULT 0 CHECK(admin_override_recommended IN (0, 1)),
    source_origin TEXT NOT NULL CHECK(source_origin IN ('seed', 'upload')) DEFAULT 'upload',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;

  CREATE INDEX plugin_market_skills_status ON plugin_market_skills(status, category);

  CREATE TABLE plugin_market_uploads (
    upload_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('plugin', 'dependency', 'skill')),
    filename TEXT NOT NULL,
    declared_size_bytes INTEGER NOT NULL,
    received_bytes INTEGER NOT NULL DEFAULT 0,
    next_part_index INTEGER NOT NULL DEFAULT 0,
    expected_sha256 TEXT,
    temp_relpath TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT;

  CREATE INDEX plugin_market_uploads_expires ON plugin_market_uploads(expires_at);
`

/**
 * Complete schema v9 layout. Exported so migration tests can inspect the fresh
 * layout containing plugin market packages, versions, npm tarballs, skills, and uploads.
 */
export const SCHEMA_V9_SQL = `
  ${SCHEMA_V8_SQL}

  ${PLUGIN_MARKET_TABLES_SQL}
`

/**
 * Apply the v8 -> v9 plugin market migration inside the caller's transaction:
 * create the five plugin market tables and their indexes without touching any
 * existing enterprise data.
 * @param db - Open database with the v8 layout and an active transaction.
 */
export function migrateV8ToV9(db: DatabaseSync): void {
  db.exec(PLUGIN_MARKET_TABLES_SQL)
}

function readSupportedVersion(db: DatabaseSync): number {
  const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number }
  if (version !== 0 && version !== 1 && version !== 2 && version !== 3 && version !== 4 && version !== 5
      && version !== 6 && version !== 7 && version !== 8 && version !== ENTERPRISE_SERVER_SCHEMA_VERSION) {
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
  const users = db.prepare('SELECT * FROM users').all() as LegacyUserRow[]
  const models = db.prepare('SELECT * FROM models').all() as LegacyModelRow[]
  const grants = db.prepare('SELECT model_id, kind, value FROM model_grants').all() as LegacyGrantRow[]
  const refreshTokens = db.prepare('SELECT * FROM refresh_tokens').all() as LegacyRefreshTokenRow[]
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

/**
 * Apply the v3 -> v4 notification migration inside the caller's transaction:
 * create the notification table and its published index without touching any
 * existing enterprise data.
 * @param db - Open database with the v3 layout and an active transaction.
 */
function migrateV3ToV4(db: DatabaseSync): void {
  db.exec(SYSTEM_NOTIFICATIONS_TABLE_SQL)
}

/**
 * Apply the v4 -> v5 token usage migration inside the caller's transaction:
 * create the daily aggregate table and its query indexes without touching any
 * existing enterprise data.
 * @param db - Open database with the v4 layout and an active transaction.
 */
function migrateV4ToV5(db: DatabaseSync): void {
  db.exec(TOKEN_USAGE_DAILY_TABLE_SQL)
}

/**
 * Apply the v5 -> v6 model description migration inside the caller's transaction:
 * add the administrator description column with an empty default so every
 * existing model retains its configuration and grants.
 * @param db - Open database with the v5 layout and an active transaction.
 */
function migrateV5ToV6(db: DatabaseSync): void {
  db.exec("ALTER TABLE models ADD COLUMN description TEXT NOT NULL DEFAULT ''")
}

/**
 * Apply the v6 -> v7 password age migration inside the caller's transaction:
 * add the credential change timestamp column, backfill existing accounts to the
 * migration time so upgrades never lock them immediately, rebuild settings with
 * the widened numeric CHECK constraint, and seed the 90-day maximum age policy.
 * @param db - Open database with the v6 layout and an active transaction.
 * @param now - Migration time in Unix milliseconds used to backfill existing accounts.
 */
export function migrateV6ToV7(db: DatabaseSync, now: number = Date.now()): void {
  db.exec('ALTER TABLE users ADD COLUMN password_changed_at INTEGER NOT NULL DEFAULT 0')
  db.prepare('UPDATE users SET password_changed_at = ?').run(now)
  db.exec(`
    CREATE TABLE settings_v7 (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      ${SETTINGS_V7_CHECK}
    ) STRICT;
    INSERT INTO settings_v7 (key, value) SELECT key, value FROM settings;
    DROP TABLE settings;
    ALTER TABLE settings_v7 RENAME TO settings;
  `)
  db.prepare(
    "INSERT INTO settings (key, value) VALUES ('password_max_age_days', '90') ON CONFLICT(key) DO NOTHING",
  ).run()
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
      db.exec(SCHEMA_V9_SQL)
      seedEnterpriseDb(db, bootstrapAdminUsername, bootstrapAdminPassword, config.upstreamTimeoutMs)
    } else if (version === 1) {
      migrateV1ToV2(db, config)
      migrateV2ToV3(db)
      migrateV3ToV4(db)
      migrateV4ToV5(db)
      migrateV5ToV6(db)
      migrateV6ToV7(db)
      migrateV7ToV8(db)
      migrateV8ToV9(db)
    } else if (version === 2) {
      migrateV2ToV3(db)
      migrateV3ToV4(db)
      migrateV4ToV5(db)
      migrateV5ToV6(db)
      migrateV6ToV7(db)
      migrateV7ToV8(db)
      migrateV8ToV9(db)
    } else if (version === 3) {
      migrateV3ToV4(db)
      migrateV4ToV5(db)
      migrateV5ToV6(db)
      migrateV6ToV7(db)
      migrateV7ToV8(db)
      migrateV8ToV9(db)
    } else if (version === 4) {
      migrateV4ToV5(db)
      migrateV5ToV6(db)
      migrateV6ToV7(db)
      migrateV7ToV8(db)
      migrateV8ToV9(db)
    } else if (version === 5) {
      migrateV5ToV6(db)
      migrateV6ToV7(db)
      migrateV7ToV8(db)
      migrateV8ToV9(db)
    } else if (version === 6) {
      migrateV6ToV7(db)
      migrateV7ToV8(db)
      migrateV8ToV9(db)
    } else if (version === 7) {
      migrateV7ToV8(db)
      migrateV8ToV9(db)
    } else {
      migrateV8ToV9(db)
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
 * Bootstrap a version-zero database atomically and migrate version-one through
 * version-seven databases to the current layout in one transaction. On POSIX,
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
