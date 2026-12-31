/** Notification center state, periodic refresh, and per-account local read persistence. */
import type { EnterpriseAccountView, EnterpriseNotificationItem } from '@deepseek-ai/dsh-identity-enterprise/types'

/** Background poll interval while an enterprise account is signed in. */
export const NOTIFICATION_POLL_INTERVAL_MS = 180_000

/** Freshness window after which opening the panel requests another refresh. */
export const NOTIFICATION_STALE_MS = 10_000

const READ_KEY_PREFIX = 'dsh.enterprise.notifications.read.'

/** Minimal synchronous storage used for per-account read markers. */
export interface NotificationStorage {
  /** @param key - storage key. @returns stored JSON text or null. */
  getItem(key: string): string | null
  /** @param key - storage key. @param value - JSON text to persist. */
  setItem(key: string, value: string): void
}

/** Notification item plus its locally tracked read state. */
export interface NotificationViewItem extends EnterpriseNotificationItem {
  /** Whether this user has read the current updatedAt revision of the notification. */
  readonly read: boolean
}

/** Immutable snapshot published to notification UI consumers. */
export interface NotificationSnapshot {
  /** Signed-out empty state, initial loading, ready list, or empty error state. */
  readonly status: 'signed-out' | 'loading' | 'ready' | 'error'
  /** Notifications sorted by publishedAt descending, each with its read state. */
  readonly items: readonly NotificationViewItem[]
  /** Number of notifications whose current revision is unread. */
  readonly unreadCount: number
  /** Whether a background or manual refresh is currently in flight. */
  readonly refreshing: boolean
  /** Signed-in enterprise account id owning this snapshot; omitted while signed out. */
  readonly accountId?: string
}

/** Dependencies of one notification center controller. */
export interface NotificationCenterOptions {
  /** Pull published notifications for the signed-in account. */
  readonly fetch: (signal: AbortSignal) => Promise<readonly EnterpriseNotificationItem[]>
  /** Local storage used for per-account read markers; undefined disables persistence. */
  readonly storage: NotificationStorage | undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Resolve browser local storage without letting a restricted environment throw.
 * @returns local storage when accessible, otherwise undefined.
 */
export function resolveNotificationStorage(): NotificationStorage | undefined {
  try {
    return globalThis.localStorage
  } catch {
    // Storage access can throw in sandboxed or privacy-restricted documents.
    return undefined
  }
}

/**
 * Read one account's notification read markers, ignoring malformed or unavailable storage.
 * @param storage - local storage implementation, when available.
 * @param userId - signed-in account id that isolates the stored markers.
 * @returns mapping of notification id to the updatedAt revision the user read.
 */
export function readNotificationReadState(
  storage: NotificationStorage | undefined,
  userId: string,
): Record<string, number> {
  if (storage === undefined) return {}
  try {
    const raw = storage.getItem(READ_KEY_PREFIX + userId)
    if (raw === null) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return {}
    const read: Record<string, number> = {}
    for (const [id, updatedAt] of Object.entries(parsed)) {
      if (typeof updatedAt === 'number' && Number.isFinite(updatedAt) && updatedAt >= 0) read[id] = updatedAt
    }
    return read
  } catch {
    // Disabled or malformed storage falls back to an empty read map.
    return {}
  }
}

/**
 * Persist one account's notification read markers, ignoring storage failures.
 * @param storage - local storage implementation, when available.
 * @param userId - signed-in account id that isolates the stored markers.
 * @param read - complete read map for the account.
 */
export function writeNotificationReadState(
  storage: NotificationStorage | undefined,
  userId: string,
  read: Record<string, number>,
): void {
  if (storage === undefined) return
  try {
    storage.setItem(READ_KEY_PREFIX + userId, JSON.stringify(read))
  } catch {
    // Quota and privacy failures leave the in-memory read map active for this session.
  }
}

/**
 * Owns notification polling, request cancellation, unread calculation, and
 * per-account local read persistence for one Client plugin instance.
 */
export class NotificationCenter {
  private readonly fetchNotifications: NotificationCenterOptions['fetch']
  private readonly storage: NotificationStorage | undefined
  private readonly listeners = new Set<() => void>()
  private snapshot: NotificationSnapshot = { status: 'signed-out', items: [], unreadCount: 0, refreshing: false }
  private userId: string | undefined
  private items: readonly EnterpriseNotificationItem[] = []
  private read: Record<string, number> = {}
  private status: NotificationSnapshot['status'] = 'signed-out'
  private refreshing = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private inFlight: { readonly controller: AbortController; readonly promise: Promise<void> } | undefined
  private lastFetchedAt = 0
  private generation = 0

  /** @param options - fetch transport and local storage dependency. */
  constructor(options: NotificationCenterOptions) {
    this.fetchNotifications = options.fetch
    this.storage = options.storage
  }

  /**
   * Read the latest notification snapshot.
   * @returns the latest immutable notification snapshot.
   */
  getSnapshot = (): NotificationSnapshot => this.snapshot

  /**
   * Subscribe to notification snapshot updates.
   * @param listener - callback invoked after each published snapshot change.
   * @returns unsubscribe callback.
   */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /**
   * Follow account-state transitions: signed-in starts immediate loading and
   * polling, while signed-out or account switches clear state and timers.
   * @param view - latest account projection, or undefined before the stream opens.
   */
  setAccount(view: EnterpriseAccountView | undefined): void {
    const next = view?.status === 'signed-in' && view.profile !== null ? view.profile.userId : undefined
    if (next === this.userId) return
    this.generation += 1
    this.stopTimer()
    this.abortInFlight()
    this.userId = next
    this.items = []
    this.lastFetchedAt = 0
    this.refreshing = false
    if (next === undefined) {
      this.read = {}
      this.status = 'signed-out'
      this.publish()
      return
    }
    this.read = readNotificationReadState(this.storage, next)
    this.status = 'loading'
    this.publish()
    this.startTimer()
    void this.load()
  }

  /**
   * Pull notifications when the panel opens and the last successful read is stale.
   */
  refreshIfStale(): void {
    if (this.userId === undefined) return
    if (Date.now() - this.lastFetchedAt <= NOTIFICATION_STALE_MS) return
    void this.load()
  }

  /**
   * Pull notifications now. Concurrent calls share one in-flight request.
   * @returns completion of the current or newly started request.
   */
  refresh(): Promise<void> {
    return this.load()
  }

  /**
   * Mark one notification read at its current updatedAt revision.
   * @param id - notification id from the displayed list.
   */
  markRead(id: string): void {
    if (this.userId === undefined) return
    const item = this.items.find(entry => entry.id === id)
    if (item === undefined || this.isRead(item)) return
    this.persistMergedRead({ [id]: item.updatedAt })
    this.publish()
  }

  /** Mark every currently unread notification read at its updatedAt revision. */
  markAllRead(): void {
    if (this.userId === undefined) return
    const unread = this.items.filter(item => !this.isRead(item))
    if (unread.length === 0) return
    const updates: Record<string, number> = {}
    for (const item of unread) updates[item.id] = item.updatedAt
    this.persistMergedRead(updates)
    this.publish()
  }

  /** Cancel polling and any in-flight request, and release all subscribers. */
  dispose(): void {
    this.generation += 1
    this.stopTimer()
    this.abortInFlight()
    this.userId = undefined
    this.items = []
    this.read = {}
    this.refreshing = false
    this.status = 'signed-out'
    this.publish()
    this.listeners.clear()
  }

  private persistMergedRead(updates: Readonly<Record<string, number>>): void {
    if (this.userId === undefined) return
    const stored = readNotificationReadState(this.storage, this.userId)
    const merged: Record<string, number> = { ...stored }
    for (const [id, updatedAt] of Object.entries(this.read)) {
      merged[id] = Math.max(merged[id] ?? 0, updatedAt)
    }
    for (const [id, updatedAt] of Object.entries(updates)) {
      merged[id] = Math.max(merged[id] ?? 0, updatedAt)
    }
    this.read = merged
    writeNotificationReadState(this.storage, this.userId, merged)
  }

  private isRead(item: EnterpriseNotificationItem): boolean {
    const updatedAt = this.read[item.id]
    return updatedAt !== undefined && updatedAt >= item.updatedAt
  }

  private publish(): void {
    const items = this.items.map(item => ({ ...item, read: this.isRead(item) }))
    const unreadCount = items.filter(item => !item.read).length
    this.snapshot = {
      status: this.status,
      items,
      unreadCount,
      refreshing: this.refreshing,
      ...(this.userId === undefined ? {} : { accountId: this.userId }),
    }
    for (const listener of this.listeners) listener()
  }

  private startTimer(): void {
    this.stopTimer()
    const tick = (): void => {
      void this.load()
      this.timer = setTimeout(tick, NOTIFICATION_POLL_INTERVAL_MS)
    }
    this.timer = setTimeout(tick, NOTIFICATION_POLL_INTERVAL_MS)
  }

  private stopTimer(): void {
    if (this.timer === undefined) return
    clearTimeout(this.timer)
    this.timer = undefined
  }

  private abortInFlight(): void {
    const current = this.inFlight
    this.inFlight = undefined
    current?.controller.abort()
  }

  private load(): Promise<void> {
    if (this.userId === undefined) return Promise.resolve()
    if (this.inFlight !== undefined) return this.inFlight.promise
    const generation = this.generation
    const controller = new AbortController()
    this.refreshing = true
    this.publish()
    const promise = Promise.resolve()
      .then(() => this.fetchNotifications(controller.signal))
      .then((loaded) => {
        if (generation !== this.generation) return
        this.items = [...loaded].sort((left, right) => right.publishedAt - left.publishedAt)
        this.status = 'ready'
        this.lastFetchedAt = Date.now()
      }, () => {
        if (generation !== this.generation) return
        this.status = this.items.length === 0 ? 'error' : 'ready'
      })
      .finally(() => {
        if (generation !== this.generation) return
        this.refreshing = false
        this.inFlight = undefined
        this.publish()
      })
    this.inFlight = { controller, promise }
    return promise
  }
}
