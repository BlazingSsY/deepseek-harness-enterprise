// @vitest-environment jsdom
/** Notification center polling, unread tracking, persistence, and account isolation. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EnterpriseAccountView, EnterpriseNotificationItem, EnterpriseNotificationId, EnterpriseUserId } from '@deepseek-ai/dsh-identity-enterprise/types'
import {
  NotificationCenter, NOTIFICATION_POLL_INTERVAL_MS, NOTIFICATION_STALE_MS,
  readNotificationReadState, resolveNotificationStorage, writeNotificationReadState,
  type NotificationStorage,
} from '../src/client/notifications.ts'
import { profile, signedIn, signedOut } from './enterprise-account-fixture.client.ts'

const otherProfile = { ...profile, userId: 'usr_fedcba9876543210fedcba9876543210' as EnterpriseUserId }
const otherSignedIn: EnterpriseAccountView = { status: 'signed-in', profile: otherProfile, attempt: null }

function notification(id: string, publishedAt: number, updatedAt = publishedAt, title = 'Title ' + id): EnterpriseNotificationItem {
  return {
    id: id as EnterpriseNotificationId,
    title,
    versionTag: 'V0.1.1',
    content: 'Body ' + id,
    publishedAt,
    updatedAt,
  }
}

function memoryStorage(initial: Record<string, string> = {}): NotificationStorage & { data: Record<string, string> } {
  const data = { ...initial }
  return {
    data,
    getItem: key => data[key] ?? null,
    setItem: (key, value) => { data[key] = value },
  }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function flush(): Promise<void> {
  for (let index = 0; index < 6; index++) await Promise.resolve()
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('notification read persistence', () => {
  it('resolves accessible local storage and tolerates a throwing storage accessor', () => {
    expect(resolveNotificationStorage()).toBe(window.localStorage)
    const descriptor = Object.getOwnPropertyDescriptor(window, 'localStorage')
    try {
      Object.defineProperty(window, 'localStorage', {
        configurable: true,
        get() { throw new Error('storage blocked') },
      })
      expect(resolveNotificationStorage()).toBeUndefined()
    } finally {
      if (descriptor !== undefined) Object.defineProperty(window, 'localStorage', descriptor)
    }
  })

  it('reads only valid per-account markers and handles absent or malformed storage', () => {
    expect(readNotificationReadState(undefined, 'usr_a')).toEqual({})
    expect(readNotificationReadState(memoryStorage(), 'usr_a')).toEqual({})
    expect(readNotificationReadState(memoryStorage({ 'dsh.enterprise.notifications.read.usr_a': 'not json' }), 'usr_a')).toEqual({})
    expect(readNotificationReadState(memoryStorage({ 'dsh.enterprise.notifications.read.usr_a': '[]' }), 'usr_a')).toEqual({})
    expect(readNotificationReadState(memoryStorage({ 'dsh.enterprise.notifications.read.usr_a': 'null' }), 'usr_a')).toEqual({})
    const mixed = JSON.stringify({ 'ntf_one': 10, 'ntf_bad-text': '10', 'ntf_bad-negative': -1, 'ntf_bad-inf': null })
    expect(readNotificationReadState(memoryStorage({ 'dsh.enterprise.notifications.read.usr_a': mixed }), 'usr_a'))
      .toEqual({ 'ntf_one': 10 })
    const throwing: NotificationStorage = {
      getItem() { throw new Error('blocked') },
      setItem() {},
    }
    expect(readNotificationReadState(throwing, 'usr_a')).toEqual({})
  })

  it('persists per-account markers and ignores unavailable or failing storage', () => {
    writeNotificationReadState(undefined, 'usr_a', { ntf_one: 10 })
    const storage = memoryStorage()
    writeNotificationReadState(storage, 'usr_a', { ntf_one: 10 })
    expect(storage.data['dsh.enterprise.notifications.read.usr_a']).toBe('{"ntf_one":10}')
    const failing: NotificationStorage = {
      getItem: () => null,
      setItem() { throw new Error('quota') },
    }
    expect(() => { writeNotificationReadState(failing, 'usr_a', { ntf_one: 10 }) }).not.toThrow()
  })
})

describe('NotificationCenter', () => {
  it('follows signed-in accounts, loads immediately, sorts published dates, and derives unread state', async () => {
    const storage = memoryStorage({
      'dsh.enterprise.notifications.read.usr_0123456789abcdef0123456789abcdef': '{"ntf_old":100}',
    })
    const pending = deferred<readonly EnterpriseNotificationItem[]>()
    const fetch = vi.fn<(signal: AbortSignal) => Promise<readonly EnterpriseNotificationItem[]>>(() => pending.promise)
    const center = new NotificationCenter({ fetch, storage })
    await center.refresh()
    expect(fetch).not.toHaveBeenCalled()
    const listener = vi.fn()
    const unsubscribe = center.subscribe(listener)
    const initial = center.getSnapshot()
    expect(initial).toEqual({ status: 'signed-out', items: [], unreadCount: 0, refreshing: false })
    expect(center.getSnapshot()).toBe(initial)

    center.setAccount(undefined)
    center.setAccount(signedOut)
    center.setAccount({ status: 'signed-in', profile: null, attempt: null })
    expect(listener).not.toHaveBeenCalled()

    center.setAccount(signedIn)
    expect(center.getSnapshot()).toMatchObject({ status: 'loading', items: [], refreshing: true })
    expect(listener).toHaveBeenCalledTimes(2)
    const duplicate = center.refresh()
    await flush()
    expect(fetch).toHaveBeenCalledTimes(1)
    const signal = fetch.mock.calls[0]?.[0] as AbortSignal
    expect(signal).toBeInstanceOf(AbortSignal)

    pending.resolve([notification('ntf_new', 200), notification('ntf_old', 100)])
    await duplicate
    expect(center.getSnapshot().status).toBe('ready')
    expect(center.getSnapshot().items.map(item => item.id)).toEqual(['ntf_new', 'ntf_old'])
    expect(center.getSnapshot().items[1]?.read).toBe(true)
    expect(center.getSnapshot().unreadCount).toBe(1)
    expect(center.getSnapshot().refreshing).toBe(false)
    unsubscribe()
    center.dispose()
  })

  it('marks one card read, marks all read, and re-alerts when an administrator updates a published secret', async () => {
    const storage = memoryStorage()
    const fetch = vi.fn<(signal: AbortSignal) => Promise<readonly EnterpriseNotificationItem[]>>()
      .mockResolvedValueOnce([notification('ntf_a', 200, 200), notification('ntf_b', 100, 100)])
      .mockResolvedValueOnce([notification('ntf_a', 200, 300), notification('ntf_b', 100, 100)])
    const center = new NotificationCenter({ fetch, storage })
    center.markRead('ntf_a')
    center.markAllRead()
    center.setAccount(signedIn)
    await vi.waitFor(() => { expect(center.getSnapshot().status).toBe('ready') })
    expect(center.getSnapshot().unreadCount).toBe(2)
    center.markRead('ntf_missing')
    expect(center.getSnapshot().unreadCount).toBe(2)
    center.markRead('ntf_a')
    expect(center.getSnapshot().unreadCount).toBe(1)
    expect(center.getSnapshot().items.find(item => item.id === 'ntf_a')?.read).toBe(true)
    expect(storage.data['dsh.enterprise.notifications.read.' + profile.userId]).toContain('ntf_a')
    const before = listenerCount(center)
    center.markAllRead()
    expect(center.getSnapshot().unreadCount).toBe(0)
    expect(listenerCount(center)).toBe(before)
    center.markAllRead()
    expect(center.getSnapshot().unreadCount).toBe(0)

    await center.refresh()
    expect(center.getSnapshot().unreadCount).toBe(1)
    expect(center.getSnapshot().items.find(item => item.id === 'ntf_a')?.read).toBe(false)
    center.dispose()
  })

  it('reports empty errors, retains cached items on refresh failures, and retries successfully', async () => {
    const fetch = vi.fn<(signal: AbortSignal) => Promise<readonly EnterpriseNotificationItem[]>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce([notification('ntf_a', 200)])
      .mockRejectedValueOnce(new Error('offline again'))
    const center = new NotificationCenter({ fetch, storage: undefined })
    center.setAccount(signedIn)
    await vi.waitFor(() => { expect(center.getSnapshot().status).toBe('error') })
    expect(center.getSnapshot()).toMatchObject({ items: [], unreadCount: 0, refreshing: false })
    await center.refresh()
    expect(center.getSnapshot()).toMatchObject({ status: 'ready', unreadCount: 1 })
    await center.refresh()
    expect(center.getSnapshot()).toMatchObject({ status: 'ready', unreadCount: 1 })
    expect(center.getSnapshot().items[0]?.id).toBe('ntf_a')
    center.dispose()
  })

  it('isolates read markers and in-flight results across account switches and sign-out', async () => {
    vi.useFakeTimers()
    const storage = memoryStorage({
      ['dsh.enterprise.notifications.read.' + profile.userId]: '{"ntf_a":200}',
    })
    const first = deferred<readonly EnterpriseNotificationItem[]>()
    const second = deferred<readonly EnterpriseNotificationItem[]>()
    const fetch = vi.fn<(signal: AbortSignal) => Promise<readonly EnterpriseNotificationItem[]>>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)
    const center = new NotificationCenter({ fetch, storage })
    center.setAccount(signedIn)
    await flush()
    const firstSignal = (fetch.mock.calls[0]?.[0] as AbortSignal)
    center.setAccount(otherSignedIn)
    await flush()
    expect(firstSignal).toBeDefined()
    expect(firstSignal?.aborted).toBe(true)
    expect(center.getSnapshot().status).toBe('loading')
    first.resolve([notification('ntf_a', 200)])
    second.resolve([notification('ntf_a', 200)])
    await flush()
    expect(center.getSnapshot().status).toBe('ready')
    expect(center.getSnapshot().unreadCount).toBe(1)

    const third = deferred<readonly EnterpriseNotificationItem[]>()
    fetch.mockImplementationOnce(() => third.promise)
    const pending = center.refresh()
    await flush()
    expect(fetch).toHaveBeenCalledTimes(3)
    center.setAccount(signedOut)
    third.reject(new Error('late rejection'))
    await pending
    expect(center.getSnapshot()).toEqual({ status: 'signed-out', items: [], unreadCount: 0, refreshing: false })
    center.dispose()
  })

  it('polls every three minutes while signed in, refreshes stale panels, and cleans up on sign-out and disposal', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
    const fetch = vi.fn<(signal: AbortSignal) => Promise<readonly EnterpriseNotificationItem[]>>().mockResolvedValue([notification('ntf_a', 999_000)])
    const center = new NotificationCenter({ fetch, storage: undefined })
    center.refreshIfStale()
    expect(fetch).not.toHaveBeenCalled()
    center.setAccount(signedIn)
    await vi.waitFor(() => { expect(center.getSnapshot().status).toBe('ready') })
    expect(fetch).toHaveBeenCalledTimes(1)
    center.refreshIfStale()
    expect(fetch).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(NOTIFICATION_STALE_MS + 1)
    center.refreshIfStale()
    await flush()
    expect(fetch).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(NOTIFICATION_POLL_INTERVAL_MS)
    await flush()
    expect(fetch).toHaveBeenCalledTimes(3)

    const pending = deferred<readonly EnterpriseNotificationItem[]>()
    fetch.mockImplementationOnce(() => pending.promise)
    const refreshing = center.refresh()
    expect(center.getSnapshot().refreshing).toBe(true)
    center.dispose()
    expect(center.getSnapshot()).toEqual({ status: 'signed-out', items: [], unreadCount: 0, refreshing: false })
    pending.resolve([])
    await refreshing
    expect(fetch).toHaveBeenCalledTimes(4)
    vi.advanceTimersByTime(NOTIFICATION_POLL_INTERVAL_MS * 2)
    await flush()
    expect(fetch).toHaveBeenCalledTimes(4)
    center.setAccount(signedOut)
    center.dispose()
  })

  it('merges cross-tab read markers from storage instead of clobbering concurrent tabs and publishes accountId', async () => {
    const storage = memoryStorage()
    const items = [notification('ntf_a', 200, 200), notification('ntf_b', 100, 100)]
    const tabA = new NotificationCenter({ fetch: vi.fn().mockResolvedValue(items), storage })
    const tabB = new NotificationCenter({ fetch: vi.fn().mockResolvedValue(items), storage })
    tabA.setAccount(signedIn)
    tabB.setAccount(signedIn)
    await vi.waitFor(() => {
      expect(tabA.getSnapshot().status).toBe('ready')
      expect(tabB.getSnapshot().status).toBe('ready')
    })
    expect(tabA.getSnapshot().accountId).toBe(profile.userId)
    tabA.markRead('ntf_a')
    tabB.markRead('ntf_b')
    expect(readNotificationReadState(storage, profile.userId)).toEqual({ ntf_a: 200, ntf_b: 100 })
    tabA.setAccount(otherSignedIn)
    expect(tabA.getSnapshot().accountId).toBe(otherProfile.userId)
    tabA.dispose()
    tabB.dispose()
  })
})

function listenerCount(center: NotificationCenter): number {
  let count = 0
  const stop = center.subscribe(() => { count++ })
  stop()
  return count
}
