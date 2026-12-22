import { useSyncExternalStore } from 'react'
import type { AccessResponse } from './api.ts'

/**
 * Administrator access session. The backend issues no refresh token; the access token is
 * renewed with `POST /admin/api/auth/refresh` up to the absolute `sessionExpiresAt` cap.
 */
export interface Session {
  username: string
  displayName: string
  accessToken: string
  accessExpiresAt: number
  mustChangePassword: boolean
  passwordChangeReason?: 'initial' | 'expired'
  /** Absolute session cap in Unix ms; refreshes never extend past it. */
  sessionExpiresAt?: number
}

// sessionStorage keeps a reload in the same tab signed in; closing the tab discards the token.
const STORAGE_KEY = 'dsh.enterprise.admin'
const MAX_TIMER_MS = 2_147_483_647

const listeners = new Set<() => void>()
let timer: ReturnType<typeof setTimeout> | undefined
let notice: string | undefined
let current: Session | undefined = load()
schedule()

function isSession(value: unknown): value is Session {
  if (typeof value !== 'object' || value === null) return false
  const session = value as Partial<Session>
  return typeof session.accessToken === 'string' && session.accessToken !== ''
    && typeof session.accessExpiresAt === 'number' && session.accessExpiresAt > Date.now()
    && typeof session.username === 'string' && typeof session.displayName === 'string'
    && typeof session.mustChangePassword === 'boolean'
    && (session.passwordChangeReason === undefined
      || session.passwordChangeReason === 'initial' || session.passwordChangeReason === 'expired')
    && (session.sessionExpiresAt === undefined || typeof session.sessionExpiresAt === 'number')
}

function load(): Session | undefined {
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? 'null')
    if (isSession(stored)) return stored
    sessionStorage.removeItem(STORAGE_KEY)
  } catch {
    // Storage can be blocked; the session then lives in memory only.
  }
  return undefined
}

function schedule(): void {
  clearTimeout(timer)
  if (current === undefined) return
  const { accessToken, accessExpiresAt } = current
  timer = setTimeout(() => {
    if (accessExpiresAt > Date.now()) schedule()
    else endSession('登录已过期，请重新登录。', accessToken)
  }, Math.min(Math.max(0, accessExpiresAt - Date.now()), MAX_TIMER_MS))
}

function set(next: Session | undefined): void {
  current = next
  try {
    if (next === undefined) sessionStorage.removeItem(STORAGE_KEY)
    else sessionStorage.setItem(STORAGE_KEY, JSON.stringify(next))
  } catch {
    // See load().
  }
  schedule()
  for (const listener of listeners) listener()
}

export function getSession(): Session | undefined {
  return current
}

/** Message explaining why the last session ended, for the login page. */
export function sessionNotice(): string | undefined {
  return notice
}

export function startSession(body: AccessResponse): void {
  notice = undefined
  set({
    username: body.username,
    displayName: body.displayName,
    accessToken: body.accessToken,
    accessExpiresAt: body.accessExpiresAt,
    mustChangePassword: body.mustChangePassword,
    ...(body.passwordChangeReason === undefined ? {} : { passwordChangeReason: body.passwordChangeReason }),
    ...(typeof body.sessionExpiresAt === 'number' ? { sessionExpiresAt: body.sessionExpiresAt } : {}),
  })
}

/**
 * Replace the access token after a refresh. A response for a token that was meanwhile signed out
 * or replaced by a new login is dropped, so a late refresh cannot resurrect an ended session.
 * @param patch - New token, its expiry, and the absolute session cap when the server sent one.
 * @param expectedToken - Token the refresh request was authorized with.
 */
export function updateSessionTokens(
  patch: { accessToken: string; accessExpiresAt: number; sessionExpiresAt?: number },
  expectedToken: string,
): void {
  if (current === undefined || current.accessToken !== expectedToken) return
  const next: Session = { ...current, accessToken: patch.accessToken, accessExpiresAt: patch.accessExpiresAt }
  if (typeof patch.sessionExpiresAt === 'number') next.sessionExpiresAt = patch.sessionExpiresAt
  set(next)
}

/** Minimum spacing between two recorded user activity timestamps. */
export const ACTIVITY_THROTTLE_MS = 30_000
const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const

let lastActivityAt = Date.now()
const activityListeners = new Set<() => void>()
let detachActivity: (() => void) | undefined

/** Time of the last recorded user interaction, in Unix ms. */
export function getLastActivityAt(): number {
  return lastActivityAt
}

/**
 * Record a user interaction, throttled to one update per {@link ACTIVITY_THROTTLE_MS}.
 * @param now - Interaction time; defaults to the current clock.
 * @returns Whether the timestamp was updated.
 */
export function markUserActivity(now: number = Date.now()): boolean {
  if (now - lastActivityAt < ACTIVITY_THROTTLE_MS && now >= lastActivityAt) return false
  lastActivityAt = now
  for (const listener of activityListeners) listener()
  return true
}

/**
 * Subscribe to throttled user activity updates.
 * @returns Unsubscribe function.
 */
export function onUserActivity(listener: () => void): () => void {
  activityListeners.add(listener)
  return () => { activityListeners.delete(listener) }
}

/** Attach passive window listeners that feed {@link markUserActivity}; idempotent and a no-op outside browsers. */
export function initActivityTracking(): void {
  if (detachActivity !== undefined || typeof window === 'undefined') return
  const handler = (): void => { markUserActivity() }
  for (const type of ACTIVITY_EVENTS) window.addEventListener(type, handler, { passive: true })
  detachActivity = () => {
    for (const type of ACTIVITY_EVENTS) window.removeEventListener(type, handler)
  }
}

/** Detach the activity listeners attached by {@link initActivityTracking}. */
export function stopActivityTracking(): void {
  detachActivity?.()
  detachActivity = undefined
}

/** Test helper: set the last activity timestamp directly, bypassing the throttle. */
export function setLastActivityAtForTest(value: number): void {
  lastActivityAt = value
}

initActivityTracking()

/**
 * End the session. A late response for a replaced token leaves the newer session in place.
 * @param message - Reason shown on the login page.
 * @param token - Token the caller used; omitted for an explicit sign-out.
 */
export function endSession(message?: string, token?: string): void {
  if (token !== undefined && current?.accessToken !== token) return
  notice = message
  set(undefined)
}

/** Send the user to the forced password change after the server demands it. */
export function requirePasswordChange(token: string): void {
  if (current?.accessToken === token) set({ ...current, mustChangePassword: true, passwordChangeReason: 'expired' })
}

export function useSession(): Session | undefined {
  return useSyncExternalStore((listener) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }, getSession)
}
