/** Aggregate the administrator overview: counts, service queue, and runtime summary. */
import type { DatabaseSync } from 'node:sqlite'
import {
  readAdminOverview, readSecuritySettings, recentAdminAuditLogs,
  type AdminAuditLogRecord, type AdminOverviewData, type SecuritySettings,
} from '../db/repository.ts'

/** Payload of `GET /admin/api/overview`. */
export type AdminOverview = {
  counts: AdminOverviewData['counts']
  queue: AdminOverviewData['queue']
  runtime: {
    /** Enterprise server package version. */
    serviceVersion: string
    /** SQLite schema layout version. */
    schemaVersion: number
    /** Whether the database answers a trivial probe. */
    healthy: boolean
    /** The five effective runtime settings. */
    settings: SecuritySettings
  }
  /** The ten most recent administrative audit records. */
  recentAuditLogs: AdminAuditLogRecord[]
}

/** The version of the enterprise-server package reported to the management UI. */
export const ENTERPRISE_SERVICE_VERSION = '0.1.1'

/**
 * Read the full management overview from one database snapshot.
 */
export class OverviewService {
  /**
   * @param db - Open enterprise database.
   * @param now - Clock returning Unix milliseconds.
   * @param schemaVersion - SQLite schema version reported by the open database.
   */
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number,
    private readonly schemaVersion: number,
  ) {}

  /**
   * Assemble the overview payload.
   * @returns Counts, queue items, runtime summary, and recent audit records.
   */
  read(): AdminOverview {
    let healthy = true
    try {
      this.db.prepare('SELECT 1').get()
    } catch {
      healthy = false
    }
    const { counts, queue } = readAdminOverview(this.db, this.now())
    return {
      counts,
      queue,
      runtime: {
        serviceVersion: ENTERPRISE_SERVICE_VERSION,
        schemaVersion: this.schemaVersion,
        healthy,
        settings: readSecuritySettings(this.db),
      },
      recentAuditLogs: recentAdminAuditLogs(this.db, 10),
    }
  }
}
