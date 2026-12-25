/** Persist administrative audit records next to the structured log stream. */
import type { DatabaseSync } from 'node:sqlite'
import {
  findLoginUserById, insertAdminAuditLog, queryAdminAuditLogs, recentAdminAuditLogs,
  type AdminAuditLogInsert, type AdminAuditLogQuery, type AdminAuditLogRecord,
} from '../db/repository.ts'
import type { EnterpriseUserId } from '../types.ts'
import type { AdminAuditLogger } from '../http/admin-routes.ts'

/** A write action worth persisting, excluding every credential and key. */
export type AdminAuditEntry = {
  /** Acting administrator's user ID, or an empty string when unknown (failed login). */
  adminUserId: EnterpriseUserId | string
  /** Acting administrator's username, resolved from the database when omitted. */
  adminUsername?: string
  /** Stable action label such as `user.unlock` or `model.rotate_key`. */
  action: string
  /** Public identifier of the affected record. */
  targetId?: string
  /** Safe human-readable summary without URLs, keys, or passwords. */
  summary?: string
  /** Whether the write was applied or refused. */
  result: 'ok' | 'rejected'
  /** Public error code when the write was refused. */
  errorCode?: string
}

/** Public search parameters of the audit log API. */
export type AdminAuditSearchParams = AdminAuditLogQuery & {
  /** One-based page number. */
  page: number
  /** Page size clamped to 1..200. */
  pageSize: number
}

/** Writes administrative audit records to SQLite and the structured logger. */
export class AuditLogService {
  /**
   * @param db - Open enterprise database.
   * @param now - Clock returning Unix milliseconds.
   */
  constructor(private readonly db: DatabaseSync, private readonly now: () => number) {}

  /**
   * Persist one audit record, resolving the administrator username when omitted.
   * @param entry - Safe action metadata without credentials.
   */
  record(entry: AdminAuditEntry): void {
    const insert: AdminAuditLogInsert = {
      timestamp: this.now(),
      adminUserId: typeof entry.adminUserId === 'string' ? entry.adminUserId : String(entry.adminUserId),
      adminUsername: entry.adminUsername ?? this.resolveUsername(entry.adminUserId),
      action: entry.action,
      targetId: entry.targetId ?? null,
      summary: entry.summary ?? null,
      result: entry.result,
      errorCode: entry.errorCode ?? null,
    }
    insertAdminAuditLog(this.db, insert)
  }

  /**
   * Search persisted audit records with pagination.
   * @param params - Filters plus the requested page.
   * @returns The newest-first page and the total record count.
   */
  search(params: AdminAuditSearchParams): { items: AdminAuditLogRecord[]; total: number; page: number; pageSize: number } {
    const pageSize = Math.min(Math.max(1, params.pageSize), 200)
    const page = Math.max(1, params.page)
    const { items, total } = queryAdminAuditLogs(this.db, params, pageSize, (page - 1) * pageSize)
    return { items, total, page, pageSize }
  }

  /**
   * Read the newest audit records for the overview timeline.
   * @param limit - Number of records to return.
   * @returns The newest records in newest-first order.
   */
  recent(limit: number): AdminAuditLogRecord[] {
    return recentAdminAuditLogs(this.db, limit)
  }

  private resolveUsername(adminUserId: EnterpriseUserId | string): string {
    if (typeof adminUserId !== 'string' || adminUserId === '') return ''
    return findLoginUserById(this.db, adminUserId as EnterpriseUserId)?.username ?? ''
  }
}

/**
 * Route administrative audit events to the structured logger and the audit table.
 * Persistence failures never fail the audited HTTP response.
 */
export class AdminAuditRecorder implements AdminAuditLogger {
  /**
   * @param logger - Optional structured logger.
   * @param logs - The audit persistence service.
   */
  constructor(
    private readonly logger: AdminAuditLogger | undefined,
    private readonly logs: AuditLogService,
  ) {}

  /**
   * Emit a structured audit log record excluding secrets.
   * @param format - Fixed event label.
   * @param details - Safe action metadata.
   */
  info(format: string, details: object): void {
    this.logger?.info(format, details)
  }

  /**
   * Emit the structured event and persist the record.
   * @param entry - Safe action metadata without credentials.
   */
  record(entry: AdminAuditEntry): void {
    this.info('enterprise.admin.audit', {
      adminUserId: entry.adminUserId,
      action: entry.action,
      ...(entry.targetId === undefined ? {} : { targetId: entry.targetId }),
      result: entry.result,
      ...(entry.errorCode === undefined ? {} : { code: entry.errorCode }),
    })
    try {
      this.logs.record(entry)
    } catch (error) {
      // Audit persistence is best effort; the audited response still succeeds.
      // The failure is surfaced as a sanitized structured log: only the safe
      // action metadata and the error message, never credentials or keys.
      this.info('enterprise.admin.audit.persist_failed', {
        action: entry.action,
        ...(entry.targetId === undefined ? {} : { targetId: entry.targetId }),
        result: entry.result,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
}
