import { useSyncExternalStore } from 'react'
import type { AccessResponse } from './api.ts'

/** Administrator access session. The backend issues no refresh token. */
export interface Session {
  username: string
  displayName: string
  accessToken: string
  accessExpiresAt: number
  mustChangePassword: boolean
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
  })
}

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
  if (current?.accessToken === token) set({ ...current, mustChangePassword: true })
}

export function useSession(): Session | undefined {
  return useSyncExternalStore((listener) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }, getSession)
}
