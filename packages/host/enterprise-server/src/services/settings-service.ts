/** Validate and apply runtime setting updates. */
import type { DatabaseSync } from 'node:sqlite'
import {
  RUNTIME_SETTING_KEYS, readSecuritySettings, type SecuritySettings, writeSecuritySettings,
} from '../db/repository.ts'
import { PASSWORD_MAX_AGE_DAYS_MAX, PASSWORD_MAX_AGE_DAYS_MIN, PROVIDER_DISPLAY_NAME_MAX_LENGTH } from '../db/schema.ts'

/** Inclusive range accepted for the runtime upstream timeout. */
const UPSTREAM_TIMEOUT_MS_MIN = 5_000
const UPSTREAM_TIMEOUT_MS_MAX = 600_000

/** Result of validating and persisting a partial security settings update. */
export type SettingsUpdate =
  | { kind: 'success'; settings: SecuritySettings }
  | { kind: 'invalid_request'; field?: keyof SecuritySettings }

/** Owns administrative updates to the authentication policy in SQLite. */
export class SettingsService {
  /**
   * @param db - Open enterprise database.
   */
  constructor(private readonly db: DatabaseSync) {}

  /**
   * Read the configurable runtime policy values without internal secrets.
   * @returns The current runtime settings.
   */
  read(): SecuritySettings {
    return readSecuritySettings(this.db)
  }

  /**
   * Validate and atomically apply changes to the allowed runtime setting keys.
   * @param body - Parsed JSON request object.
   * @returns The updated settings or the validation rejection.
   */
  update(body: object): SettingsUpdate {
    const patch: Partial<SecuritySettings> = {}
    for (const [name, value] of Object.entries(body)) {
      if (!Object.hasOwn(RUNTIME_SETTING_KEYS, name)) return { kind: 'invalid_request' }
      const field = name as keyof SecuritySettings
      if (field === 'providerDisplayName') {
        if (typeof value !== 'string') return { kind: 'invalid_request', field }
        const trimmed = value.trim()
        if (trimmed.length < 1 || trimmed.length > PROVIDER_DISPLAY_NAME_MAX_LENGTH) {
          return { kind: 'invalid_request', field }
        }
        patch.providerDisplayName = trimmed
        continue
      }
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
        return { kind: 'invalid_request', field }
      }
      if (field === 'upstreamTimeoutMs' && (value < UPSTREAM_TIMEOUT_MS_MIN || value > UPSTREAM_TIMEOUT_MS_MAX)) {
        return { kind: 'invalid_request', field }
      }
      if (field === 'passwordMaxAgeDays' && (value < PASSWORD_MAX_AGE_DAYS_MIN || value > PASSWORD_MAX_AGE_DAYS_MAX)) {
        return { kind: 'invalid_request', field }
      }
      patch[field] = value
    }

    this.db.exec('BEGIN IMMEDIATE')
    try {
      writeSecuritySettings(this.db, patch)
      const settings = this.read()
      this.db.exec('COMMIT')
      return { kind: 'success', settings }
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }
}
