/** SQL operations for enterprise service notifications shown in the administration console and client. */
import { randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { NotificationId } from '../types.ts'

/** Lifecycle state of a stored notification. */
export type NotificationStatus = 'draft' | 'published' | 'unpublished'

/** Administrative view of a stored notification. */
export type AdminNotification = {
  id: NotificationId
  title: string
  versionTag: string
  content: string
  status: NotificationStatus
  publishedAt: number | null
  createdBy: string
  createdAt: number
  updatedAt: number
}

/** Public notification view returned to authenticated clients. */
export type ClientNotification = {
  id: NotificationId
  title: string
  versionTag: string
  content: string
  publishedAt: number
  updatedAt: number
}

/** Fields required to insert one notification row. */
export type NewNotification = {
  title: string
  versionTag: string
  content: string
  status: NotificationStatus
  publishedAt: number | null
  createdBy: string
  createdAt: number
  updatedAt: number
}

type AdminNotificationRow = Omit<AdminNotification, 'id'> & { id: string }
type ClientNotificationRow = Omit<ClientNotification, 'id'> & { id: string }

const ADMIN_NOTIFICATION_COLUMNS = 'id, title, version_tag AS versionTag, content, status, '
  + 'published_at AS publishedAt, created_by AS createdBy, created_at AS createdAt, updated_at AS updatedAt'

const CLIENT_NOTIFICATION_COLUMNS = 'id, title, version_tag AS versionTag, content, '
  + 'published_at AS publishedAt, updated_at AS updatedAt'

function adminNotification(row: AdminNotificationRow): AdminNotification {
  return { ...row, id: brandString<NotificationId>(row.id) }
}

function clientNotification(row: ClientNotificationRow): ClientNotification {
  return { ...row, id: brandString<NotificationId>(row.id) }
}

/**
 * Generate a new branded notification identifier.
 * @returns A freshly generated notification identifier.
 */
export function newNotificationId(): NotificationId {
  return brandString<NotificationId>('ntf_' + randomBytes(16).toString('hex'))
}

/**
 * List notifications for the administration console in update order.
 * @param db - Open enterprise database.
 * @param status - Optional lifecycle filter.
 * @returns Matching notifications ordered by most recent update first.
 */
export function listAdminNotifications(db: DatabaseSync, status?: NotificationStatus): AdminNotification[] {
  const rows = status === undefined
    ? db.prepare(
      'SELECT ' + ADMIN_NOTIFICATION_COLUMNS + ' FROM system_notifications ORDER BY updated_at DESC, id DESC',
    ).all() as AdminNotificationRow[]
    : db.prepare(
      'SELECT ' + ADMIN_NOTIFICATION_COLUMNS + ' FROM system_notifications WHERE status = ? ORDER BY updated_at DESC, id DESC',
    ).all(status) as AdminNotificationRow[]
  return rows.map(adminNotification)
}

/**
 * Read one stored notification in its administrative shape.
 * @param db - Open enterprise database.
 * @param id - Notification identifier.
 * @returns The notification, or undefined when it does not exist.
 */
export function readAdminNotification(db: DatabaseSync, id: string): AdminNotification | undefined {
  const row = db.prepare(
    'SELECT ' + ADMIN_NOTIFICATION_COLUMNS + ' FROM system_notifications WHERE id = ?',
  ).get(id) as AdminNotificationRow | undefined
  return row === undefined ? undefined : adminNotification(row)
}

/**
 * Insert one notification row.
 * @param db - Open enterprise database.
 * @param input - Validated notification fields.
 * @returns The inserted administrative notification.
 */
export function insertNotification(db: DatabaseSync, input: NewNotification): AdminNotification {
  const id = newNotificationId()
  const row = db.prepare(`
    INSERT INTO system_notifications (
      id, title, version_tag, content, status, published_at, created_by, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING ${ADMIN_NOTIFICATION_COLUMNS}
  `).get(
    id, input.title, input.versionTag, input.content, input.status, input.publishedAt,
    input.createdBy, input.createdAt, input.updatedAt,
  ) as AdminNotificationRow
  return adminNotification(row)
}

/** Validated editable notification text fields. */
export type NotificationTextPatch = {
  title: string
  versionTag: string
  content: string
}

/**
 * Update notification text fields while preserving its lifecycle state.
 * @param db - Open enterprise database.
 * @param id - Notification identifier.
 * @param patch - Validated replacement fields.
 * @param now - Update time in Unix milliseconds.
 * @returns The updated notification, or undefined when it does not exist.
 */
export function updateNotificationText(
  db: DatabaseSync, id: string, patch: NotificationTextPatch, now: number,
): AdminNotification | undefined {
  const row = db.prepare(`
    UPDATE system_notifications
    SET title = ?, version_tag = ?, content = ?, updated_at = ?
    WHERE id = ?
    RETURNING ${ADMIN_NOTIFICATION_COLUMNS}
  `).get(patch.title, patch.versionTag, patch.content, now, id) as AdminNotificationRow | undefined
  return row === undefined ? undefined : adminNotification(row)
}

/**
 * Publish or republish a notification, recording the current publish time.
 * @param db - Open enterprise database.
 * @param id - Notification identifier.
 * @param now - Publish time in Unix milliseconds.
 * @returns The published notification, or undefined when it does not exist.
 */
export function publishNotification(db: DatabaseSync, id: string, now: number): AdminNotification | undefined {
  const row = db.prepare(`
    UPDATE system_notifications
    SET status = 'published', published_at = ?, updated_at = ?
    WHERE id = ?
    RETURNING ${ADMIN_NOTIFICATION_COLUMNS}
  `).get(now, now, id) as AdminNotificationRow | undefined
  return row === undefined ? undefined : adminNotification(row)
}

/**
 * Retract a notification from client delivery while retaining its row and history.
 * @param db - Open enterprise database.
 * @param id - Notification identifier.
 * @param now - Update time in Unix milliseconds.
 * @returns The unpublished notification, or undefined when it does not exist.
 */
export function unpublishNotification(db: DatabaseSync, id: string, now: number): AdminNotification | undefined {
  const row = db.prepare(`
    UPDATE system_notifications
    SET status = 'unpublished', updated_at = ?
    WHERE id = ?
    RETURNING ${ADMIN_NOTIFICATION_COLUMNS}
  `).get(now, id) as AdminNotificationRow | undefined
  return row === undefined ? undefined : adminNotification(row)
}

/**
 * Permanently delete one notification row.
 * @param db - Open enterprise database.
 * @param id - Notification identifier.
 * @returns Whether a row existed and was deleted.
 */
export function deleteNotification(db: DatabaseSync, id: string): boolean {
  return db.prepare('DELETE FROM system_notifications WHERE id = ?').run(id).changes !== 0
}

/**
 * List published notifications for authenticated clients in reverse publish order.
 * @param db - Open enterprise database.
 * @param limit - Maximum number of recent notifications to return.
 * @returns Published notifications ordered by publish time and ID descending.
 */
export function listPublishedNotifications(db: DatabaseSync, limit: number): ClientNotification[] {
  const bounded = Math.min(Math.max(1, Math.trunc(limit)), 200)
  const rows = db.prepare(`
    SELECT ${CLIENT_NOTIFICATION_COLUMNS}
    FROM system_notifications
    WHERE status = 'published' AND published_at IS NOT NULL
    ORDER BY published_at DESC, id DESC
    LIMIT ?
  `).all(bounded) as ClientNotificationRow[]
  return rows.map(clientNotification)
}
