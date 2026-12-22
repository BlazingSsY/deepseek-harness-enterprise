/** Fixture for the account plugin's Remote and slot registration boundaries. */
import type { EnterpriseAccountView, EnterpriseNotificationItem, EnterpriseUserId } from '@deepseek-ai/dsh-identity-enterprise/types'
import { vi } from 'vitest'
import { apply } from '../src/client/index.ts'
import type { AccountMenuInjected } from '../src/client/AccountMenu.tsx'
import type { NotificationBellInjected } from '../src/client/NotificationBell.tsx'

export const profile = {
  userId: 'usr_0123456789abcdef0123456789abcdef' as EnterpriseUserId,
  username: 'gzealwrj',
  employeeNo: '009527',
  displayName: 'Fixture User',
  company: 'Example Company',
  department: 'Engineering',
}
export const signedOut: EnterpriseAccountView = { status: 'signed-out', profile: null, attempt: null }
export const signedIn: EnterpriseAccountView = { status: 'signed-in', profile, attempt: null }

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

export function accountFixture() {
  type Frame = { value: EnterpriseAccountView; accept: () => void }
  type Injected = AccountMenuInjected | NotificationBellInjected
  const registrations = new Map<string, { inject?: () => Injected }>()
  const controllers: (() => ((() => void) | Iterable<() => void>))[] = []
  const effects: (() => void)[] = []
  let cleanup: (() => void)[] = []
  let send: (frame: Frame | undefined) => void = () => { throw new Error('Account stream not opened') }
  const nextFrame = () => {
    const next = deferred<Frame | undefined>()
    send = next.resolve
    return next.promise
  }
  const initializeDefaultModel = vi.fn()
  const getProfile = vi.fn().mockResolvedValue({ ok: true, value: profile })
  type NotificationResult = { ok: true; value: EnterpriseNotificationItem[] } | { ok: false; error: unknown }
  const listNotifications = vi.fn<() => Promise<NotificationResult>>().mockResolvedValue({ ok: true, value: [] })
  const ctx = {
    effect: (install: () => (() => void) | undefined) => {
      const dispose = install()
      if (dispose !== undefined) effects.push(dispose)
    },
    on: () => () => {},
    locale: { register: () => () => {}, bind: () => (key: string) => key },
    slots: {
      inject: (_slot: string, install: () => () => void) => install(),
      register(entry: { name: string; id?: string; inject?: () => Injected }) {
        const key = entry.id ?? entry.name
        registrations.set(key, entry)
        return () => { registrations.delete(key) }
      },
    },
    remoteAccess: {
      whenAccess: (_method: string, install: () => (() => void) | Iterable<() => void>) => { controllers.push(install) },
    },
    remote: {
      $host: { home: undefined, isLoopback: true },
      $on: () => () => {},
      session: { initializeDefaultModel },
      account: { getProfile, listNotifications },
      $stream: () => ({
        dispose: () => { send(undefined) },
        async *[Symbol.asyncIterator]() {
          let frame = await nextFrame()
          while (frame !== undefined) {
            const next = nextFrame()
            yield frame
            frame = await next
          }
        },
      }),
    },
  }
  apply(ctx as never)
  return {
    registrations,
    initializeDefaultModel,
    getProfile,
    listNotifications,
    account: () => registrations.get('settings.launcher')?.inject?.() as AccountMenuInjected | undefined,
    notifications: () => registrations.get('shell.trailing')?.inject?.() as NotificationBellInjected | undefined,
    grant: () => {
      cleanup = controllers.flatMap((controller) => {
        const item = controller()
        return typeof item === 'function' ? [item] : [...item]
      })
    },
    revoke: () => {
      for (const stop of cleanup.splice(0).reverse()) stop()
      for (const stop of effects.splice(0).reverse()) stop()
    },
    push: (value: EnterpriseAccountView) => {
      const accepted = deferred<undefined>()
      send({ value, accept: () => { accepted.resolve(undefined) } })
      return accepted.promise
    },
    disconnect: () => { send(undefined) },
  }
}
