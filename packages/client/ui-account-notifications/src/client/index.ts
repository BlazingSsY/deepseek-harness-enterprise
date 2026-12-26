/** Account notifications driven by the existing account UI stream. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { SyncedConfig } from '@deepseek-ai/dsh-client-config/types'
import type { AccountNotificationBatch, AccountNotificationEvent, AccountNotificationId } from '@deepseek-ai/dsh-deepseek-account/types'
import type { AccountNotificationsConfig } from '../types.ts'
import { AccountNotifications, type AccountNotificationsInjected } from './AccountNotifications.tsx'
import { createNotificationController, type AccountNotice } from './notification-controller.ts'
import { en, zh, ja, es, fr, de, ru, pt } from './locales.ts'
export type { AccountNotificationsInjected, AccountNotificationsProps } from './AccountNotifications.tsx'

/** Narrow local view of the disabled public account UI state. */
interface LegacyAccountUiState {
  readonly view?: { readonly status?: string } | null
  readonly failed?: boolean
}

/** Narrow local view of the disabled public account UI service. */
interface LegacyAccountUiService {
  clientMetadata(locale: string): unknown
  getSnapshot(): LegacyAccountUiState
}

/** Narrow local view of the notification batch response. */
type AccountNotificationsView = AccountNotificationBatch | null

/** Narrow local view of the disabled public account Remote methods. */
interface LegacyAccountRemote {
  getNotifications(client: unknown): Promise<{ ok: true; value: AccountNotificationsView } | { ok: false; error: unknown }>
  getNotificationContent(
    id: AccountNotificationId,
    client: unknown,
  ): Promise<{ ok: true; value: AccountNotice } | { ok: false; error: unknown }>
  reportNotificationEvent(
    id: AccountNotificationId,
    event: AccountNotificationEvent,
    client: unknown,
  ): Promise<{ ok: true; value: boolean } | { ok: false; error: unknown }>
}

interface LegacyAccountContext {
  on(event: 'account-ui/change', listener: (state: LegacyAccountUiState, reset: boolean) => void): () => void
  on(event: 'account-ui/refresh', listener: () => void): () => void
  accountUi: LegacyAccountUiService
  remote: { account: LegacyAccountRemote }
}

interface LegacySlots {
  inject(name: string, register: () => () => void): void
  register(spec: Record<string, unknown>, component: unknown): () => void
}

function isLegacyAccountContext(value: object): value is LegacyAccountContext {
  return 'on' in value && typeof value.on === 'function'
    && 'accountUi' in value && typeof value.accountUi === 'object' && value.accountUi !== null
    && 'remote' in value && typeof value.remote === 'object' && value.remote !== null
}

function isLegacySlots(value: object): value is LegacySlots {
  return 'inject' in value && typeof value.inject === 'function'
    && 'register' in value && typeof value.register === 'function'
}

/** Initial polling delay while the Host sends none; equals the Host schema default. */
const ABSENT_POLL_INTERVAL_MS = 600_000

/** Services used for notification lifecycle and presentation. */
export const inject = ['slots', 'locale', 'remote', 'remote.account', 'accountUi']

/**
 * @param ctx - client plugin context sharing the account owner's existing state stream.
 * @param config - Host-synced initial polling delay, read whenever a poll without a server-provided delay is scheduled.
 */
export function apply(ctx: Context, config: SyncedConfig<AccountNotificationsConfig>): void {
  if (!isLegacyAccountContext(ctx)) return
  const legacyCtx = ctx
  ctx.effect(() => ctx.locale.register('account.notifications', { en, zh, ja, es, fr, de, ru, pt }), 'notifications: dictionaries')
  let snapshot: readonly AccountNotice[] = []
  const listeners = new Set<() => void>()
  const controller = createNotificationController({
    locale: ctx.locale.getSnapshot().active,
    pollIntervalMs: () => config.notificationPollIntervalMs.get() ?? ABSENT_POLL_INTERVAL_MS,
    read: async (locale) => {
      const result = await legacyCtx.remote.account.getNotifications(legacyCtx.accountUi.clientMetadata(locale))
      if (!result.ok) throw new Error('account notification read failed')
      return result.value
    },
    readContent: async (id, locale) => {
      const result = await legacyCtx.remote.account.getNotificationContent(id, legacyCtx.accountUi.clientMetadata(locale))
      if (!result.ok) throw new Error('account notification content read failed')
      return result.value
    },
    reportEvent: async (id, event) => {
      const result = await legacyCtx.remote.account.reportNotificationEvent(id, event,
        legacyCtx.accountUi.clientMetadata(ctx.locale.getSnapshot().active))
      if (!result.ok) throw new Error('account notification event report failed')
      return result.value
    },
    publish: (notices) => { snapshot = notices; for (const listener of listeners) listener() },
  })
  const update = (state: LegacyAccountUiState, reset: boolean): void => {
    const signedIn = state.view?.status === 'credential-stored' && !state.failed
    if (reset || !signedIn) controller.end()
    if (signedIn && reset) controller.begin()
  }
  ctx.effect(() => () => { controller.end() }, 'notifications: account lifetime')
  legacyCtx.on('account-ui/change', update)
  legacyCtx.on('account-ui/refresh', () => { void controller.refresh() })
  ctx.on('locale/change', (state) => { void controller.setLocale(state.active) })
  update(legacyCtx.accountUi.getSnapshot(), true)
  const state = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  const injected: AccountNotificationsInjected = {
    hooks: { notices: state },
    shown: (id) => { controller.shown(id) },
    ctaClicked: (id) => { controller.ctaClicked(id) },
    dismiss: (id) => { controller.dismiss(id) },
  }
  const slotsValue: object = ctx.slots
  if (!isLegacySlots(slotsValue)) return
  const slots = slotsValue
  slots.inject('settings.launcher.notifications', () => slots.register({
    name: 'settings.launcher.notifications', locale: 'account.notifications',
    inject: () => injected,
  }, AccountNotifications))
}
