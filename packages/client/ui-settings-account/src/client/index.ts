/** Enterprise account settings, login overlay and reconnecting Remote subscription. */
import type { Context } from '@deepseek-ai/cordis'
import { createElement } from 'react'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { EnterpriseAccountView } from '@deepseek-ai/dsh-identity-enterprise/types'
import { AccountMenu, type AccountMenuInjected } from './AccountMenu.tsx'
import { EnterpriseAccountSection, type EnterpriseAccountSnapshot } from './AccountSection.tsx'
import { EnterpriseLoginOverlay, type EnterpriseLoginProps } from './EnterpriseLoginOverlay.tsx'
import { NotificationBell, type NotificationBellInjected } from './NotificationBell.tsx'
import { NotificationCenter, resolveNotificationStorage } from './notifications.ts'
import { enterpriseAttemptBusy } from './onboarding-state.ts'
import { en, ja, es, fr, de, ru, pt, zh, type AccountKey } from './locales.ts'

export type { AccountSectionInjected, AccountSectionProps, AccountSnapshot } from './AccountSection.tsx'
export type { EnterpriseAccountSectionInjected, EnterpriseAccountSectionProps, EnterpriseAccountSnapshot } from './AccountSection.tsx'
export type { AccountMenuProps } from './AccountMenu.tsx'
export type { AccountKey } from './locales.ts'
export type { AccountUi, AccountUiState, AccountNotificationsOwnerProps } from './account-ui.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap { 'settings.account': AccountKey }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Optional narrow compatibility contract for disabled public consumers. */
    accountSignIn?: {
      open(): void
    }
  }
}

/** Services required by enterprise account settings. */
export const inject = ['slots', 'locale', 'remote', 'remote.account', 'remoteAccess']

/** Register the shared Web and desktop account surface. @param ctx - owning Client context. */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register('settings.account', { en, zh, ja, es, fr, de, ru, pt }))
  const t = ctx.locale.bind('settings.account')
  const notifications = new NotificationCenter({
    fetch: async (signal) => {
      const result = await ctx.remote.account.listNotifications(signal)
      if (!result.ok) throw result.error
      return result.value
    },
    storage: resolveNotificationStorage(),
  })
  ctx.effect(() => () => { notifications.dispose() }, 'account: notification center lifetime')
  const listeners = new Set<() => void>()
  let snapshot: EnterpriseAccountSnapshot = { view: undefined }
  let revision = 0
  let pending: Promise<void> | undefined
  const publish = (next: EnterpriseAccountSnapshot): void => {
    snapshot = next
    notifications.setAccount(next.view)
    for (const listener of listeners) listener()
  }
  const update = (view: EnterpriseAccountView): void => {
    const previous = snapshot.view
    if (previous === undefined && view.status === 'signed-out' && enterpriseAttemptBusy(view.attempt)) return
    const currentUserId = view.profile?.userId
    const previousUserId = previous?.profile?.userId
    if (view.status !== previous?.status || currentUserId !== previousUserId) {
      revision++
      pending = undefined
      publish({ view })
    } else {
      publish({ ...snapshot, view })
    }
  }

  const refreshAccount = (): Promise<void> => {
    if (snapshot.view?.status !== 'signed-in') return Promise.resolve()
    if (pending !== undefined) return pending
    const current = revision
    const request = (async () => {
      try {
        const result = await ctx.remote.account.getProfile()
        if (current !== revision) return
        publish({ ...snapshot, profile: result.ok && result.value !== null
          ? { status: 'ready', value: result.value } : { status: 'failed' } })
      } catch {
        if (current === revision) publish({ ...snapshot, profile: { status: 'failed' } })
      } finally {
        if (current === revision) pending = undefined
      }
    })()
    pending = request
    return request
  }

  const operations: AccountMenuInjected = {
    hooks: { account: {
      getSnapshot: () => snapshot,
      subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    } },
    refreshAccount,
    subscribeSessionExpired: listener => ctx.remote.$on('enterprise-identity/session-expired', listener),
    async hasRunningAccountTasks() {
      const result = await ctx.remote.account.hasRunningAccountTasks()
      if (!result.ok) throw result.error
      return result.value
    },
    async signOut() {
      const result = await ctx.remote.account.signOut()
      if (!result.ok) throw result.error
    },
  }
  const commands: Omit<EnterpriseLoginProps, 'view' | 't'> = {
    async start(input) {
      const result = await ctx.remote.account.startSignIn(input)
      if (!result.ok) throw result.error
      return result.value
    },
    async changePassword(input) {
      const result = await ctx.remote.account.changePassword(input)
      if (!result.ok) throw result.error
      return result.value
    },
    async retryStartupRefresh() {
      const result = await ctx.remote.account.retryStartupRefresh()
      if (!result.ok) throw result.error
      return result.value
    },
    async cancel(attemptId) {
      const result = await ctx.remote.account.cancelSignIn(attemptId)
      if (!result.ok) throw result.error
      return result.value
    },
    async refreshCompanies() {
      const result = await ctx.remote.account.refreshCompanies()
      if (!result.ok) throw result.error
      return result.value
    },
  }

  ctx.remoteAccess.whenAccess('account/watch', function* () {
    const stream = ctx.remote.$stream<EnterpriseAccountView>({
      name: 'account', open: signal => ctx.remote.account.watch(signal), ended: () => new Error('account stream ended'),
    })
    let disposed = false
    const isDisposed = (): boolean => disposed
    let connected = ctx.remote.$host.home !== undefined
    yield () => {
      disposed = true
      revision++
      pending = undefined
      publish({ view: undefined })
      return stream.dispose()
    }
    yield ctx.on('connection/reset', () => {
      if (!connected) { connected = true; return }
      stream.restart()
    })
    void (async () => {
      for await (const frame of stream) {
        if (isDisposed()) return
        update(frame.value)
        frame.accept()
      }
    })().catch(() => { /* The connection owns replay. Retain the last accepted view. */ })
  })
  ctx.remoteAccess.whenAccess('account/watch', () => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'enterprise-login', locale: 'settings.account',
    inject: () => ({ ...commands, hooks: operations.hooks }),
  }, ({ useAccount, ...props }) => createElement(EnterpriseLoginOverlay, { ...props, view: useAccount(value => value.view) }))))
  // Enterprise login owns first-run interaction. Keep the automatic model and welcome
  // steps from opening their own portals while this account surface is active.
  ctx.remoteAccess.whenAccess('account/watch', () => ctx.slots.inject('settings.onboarding', () => ctx.slots.register({
    name: 'settings.onboarding', id: 'enterprise-account', order: -1000,
  }, () => null)))
  ctx.remoteAccess.whenAccess('account/watch', () => ctx.slots.inject('settings.launcher', () => ctx.slots.register({
    name: 'settings.launcher', locale: 'settings.account', inject: () => operations,
  }, AccountMenu)))
  ctx.remoteAccess.whenAccess('account/watch', () => ctx.slots.inject('shell.trailing', () => ctx.slots.register({
    name: 'shell.trailing',
    id: 'notifications',
    order: 10,
    locale: 'settings.account',
    inject: (): NotificationBellInjected => ({
      hooks: { notifications },
      refreshNotifications: () => { void notifications.refresh() },
      markNotificationRead: (id) => { notifications.markRead(id) },
      markAllNotificationsRead: () => { notifications.markAllRead() },
      notificationsOpened: () => { notifications.refreshIfStale() },
    }),
  }, NotificationBell)))
  ctx.remoteAccess.whenAccess('account/watch', () => ctx.slots.inject('settings.section', () => {
    let unregister: (() => void) | undefined
    const updateSection = (): void => {
      if (snapshot.view?.status === 'signed-in') {
        unregister ??= ctx.slots.register({
          name: 'settings.section', id: 'account', order: -10, label: () => t('nav'),
          locale: 'settings.account', inject: () => operations,
        }, EnterpriseAccountSection)
      } else {
        unregister?.()
        unregister = undefined
      }
    }
    listeners.add(updateSection)
    updateSection()
    return () => { listeners.delete(updateSection); unregister?.() }
  }))
}
