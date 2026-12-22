/** Validate and apply administrative notification writes with lifecycle transitions. */
import type { DatabaseSync } from 'node:sqlite'
import {
  deleteNotification, insertNotification, listAdminNotifications, publishNotification, readAdminNotification,
  unpublishNotification, updateNotificationText, type AdminNotification, type NotificationStatus,
} from '../db/notification-repository.ts'

/** Maximum accepted notification title length in characters. */
export const NOTIFICATION_TITLE_MAX_LENGTH = 120

/** Maximum accepted notification version tag length in characters. */
export const NOTIFICATION_VERSION_TAG_MAX_LENGTH = 40

/** Maximum accepted notification content length in characters. */
export const NOTIFICATION_CONTENT_MAX_LENGTH = 10_000

/** Number of most recent published notifications returned to each client request. */
export const CLIENT_NOTIFICATION_LIMIT = 50

/** Outcome of one administrative notification write. */
export type NotificationWriteResult =
  | { kind: 'success'; notification: AdminNotification }
  | { kind: 'not_found' }
  | { kind: 'invalid_request'; field?: string }

/** Outcome of permanently deleting a notification. */
export type NotificationDeleteResult = { kind: 'success' } | { kind: 'not_found' }

type TextFieldResult = { ok: true; value: string } | { ok: false }

function parseTextField(value: unknown, maxLength: number, allowEmpty: boolean): TextFieldResult {
  if (typeof value !== 'string') return { ok: false }
  const trimmed = value.trim()
  if (!allowEmpty && trimmed.length === 0) return { ok: false }
  if (trimmed.length > maxLength) return { ok: false }
  return { ok: true, value: trimmed }
}

/** Owns administrative notification CRUD, publishing, and retraction in SQLite. */
export class NotificationAdminService {
  /**
   * @param db - Open enterprise database.
   * @param now - Clock returning Unix milliseconds.
   */
  constructor(private readonly db: DatabaseSync, private readonly now: () => number) {}

  /**
   * List stored notifications for the administration console.
   * @param status - Optional lifecycle filter.
   * @returns Notifications ordered by most recent update first.
   */
  list(status?: NotificationStatus): AdminNotification[] {
    return listAdminNotifications(this.db, status)
  }

  /**
   * Create a draft or immediately published notification.
   * @param body - Parsed JSON request object.
   * @param adminUserId - Identifier of the acting administrator.
   * @returns The created notification or a typed validation rejection.
   */
  create(body: Record<string, unknown>, adminUserId: string): NotificationWriteResult {
    const title = parseTextField(body['title'], NOTIFICATION_TITLE_MAX_LENGTH, false)
    if (!title.ok) return { kind: 'invalid_request', field: 'title' }
    const rawVersionTag = body['versionTag']
    const versionTag = parseTextField(rawVersionTag === undefined ? '' : rawVersionTag, NOTIFICATION_VERSION_TAG_MAX_LENGTH, true)
    if (!versionTag.ok) return { kind: 'invalid_request', field: 'versionTag' }
    const content = parseTextField(body['content'], NOTIFICATION_CONTENT_MAX_LENGTH, false)
    if (!content.ok) return { kind: 'invalid_request', field: 'content' }

    const rawStatus = body['status']
    if (rawStatus !== undefined && rawStatus !== 'draft' && rawStatus !== 'published') {
      return { kind: 'invalid_request', field: 'status' }
    }
    const publishNow = body['publishNow']
    if (publishNow !== undefined && typeof publishNow !== 'boolean') {
      return { kind: 'invalid_request', field: 'publishNow' }
    }
    const status: NotificationStatus = rawStatus === 'published' || (rawStatus === undefined && publishNow === true)
      ? 'published'
      : 'draft'
    if (rawStatus !== undefined && publishNow !== undefined && publishNow !== (status === 'published')) {
      return { kind: 'invalid_request', field: 'publishNow' }
    }

    const now = this.now()
    const notification = insertNotification(this.db, {
      title: title.value,
      versionTag: versionTag.value,
      content: content.value,
      status,
      publishedAt: status === 'published' ? now : null,
      createdBy: adminUserId,
      createdAt: now,
      updatedAt: now,
    })
    return { kind: 'success', notification }
  }

  /**
   * Edit a notification's title, version tag, and content in place.
   * @param id - Notification identifier.
   * @param body - Parsed JSON request object.
   * @returns The updated notification or a typed validation rejection.
   */
  edit(id: string, body: Record<string, unknown>): NotificationWriteResult {
    return this.write(() => {
      const current = readAdminNotification(this.db, id)
      if (current === undefined) return { kind: 'not_found' }

      let title = current.title
      if (body['title'] !== undefined) {
        const parsed = parseTextField(body['title'], NOTIFICATION_TITLE_MAX_LENGTH, false)
        if (!parsed.ok) return { kind: 'invalid_request', field: 'title' }
        title = parsed.value
      }
      let versionTag = current.versionTag
      if (body['versionTag'] !== undefined) {
        const parsed = parseTextField(body['versionTag'], NOTIFICATION_VERSION_TAG_MAX_LENGTH, true)
        if (!parsed.ok) return { kind: 'invalid_request', field: 'versionTag' }
        versionTag = parsed.value
      }
      let content = current.content
      if (body['content'] !== undefined) {
        const parsed = parseTextField(body['content'], NOTIFICATION_CONTENT_MAX_LENGTH, false)
        if (!parsed.ok) return { kind: 'invalid_request', field: 'content' }
        content = parsed.value
      }
      const rawStatus = body['status']
      if (rawStatus !== undefined) {
        if (rawStatus !== 'draft' && rawStatus !== 'published' && rawStatus !== 'unpublished') {
          return { kind: 'invalid_request', field: 'status' }
        }
        if (rawStatus !== current.status) return { kind: 'invalid_request', field: 'status' }
      }
      if (body['title'] === undefined && body['versionTag'] === undefined && body['content'] === undefined) {
        return { kind: 'invalid_request' }
      }
      const notification = updateNotificationText(this.db, id, { title, versionTag, content }, this.now())
      return notification === undefined ? { kind: 'not_found' } : { kind: 'success', notification }
    })
  }

  /**
   * Publish a draft or republish a retracted notification.
   * @param id - Notification identifier.
   * @returns The published notification or a lookup rejection.
   */
  publish(id: string): NotificationWriteResult {
    return this.write(() => {
      const notification = publishNotification(this.db, id, this.now())
      return notification === undefined ? { kind: 'not_found' } : { kind: 'success', notification }
    })
  }

  /**
   * Retract a published notification so clients stop receiving it.
   * @param id - Notification identifier.
   * @returns The retracted notification or a typed rejection.
   */
  unpublish(id: string): NotificationWriteResult {
    return this.write(() => {
      const current = readAdminNotification(this.db, id)
      if (current === undefined) return { kind: 'not_found' }
      if (current.status === 'draft') return { kind: 'invalid_request', field: 'status' }
      if (current.status === 'unpublished') return { kind: 'success', notification: current }
      const notification = unpublishNotification(this.db, id, this.now())
      return notification === undefined ? { kind: 'not_found' } : { kind: 'success', notification }
    })
  }

  /**
   * Permanently delete one notification.
   * @param id - Notification identifier.
   * @returns Whether the row was deleted or absent.
   */
  remove(id: string): NotificationDeleteResult {
    return this.write(() => deleteNotification(this.db, id) ? { kind: 'success' } : { kind: 'not_found' })
  }

  private write<Result>(run: () => Result): Result {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = run()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }
}

/**
 * Check whether a query value names a supported administrative list filter.
 * @param value - Raw query parameter value.
 * @returns Whether the value is a notification lifecycle status.
 */
export function isNotificationStatus(value: string): value is NotificationStatus {
  return value === 'draft' || value === 'published' || value === 'unpublished'
}
