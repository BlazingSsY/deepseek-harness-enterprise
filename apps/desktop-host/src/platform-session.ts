/** Keeps Electron's private Platform credentials bound to the active account provider. */
import type { Context } from '@deepseek-ai/cordis'

/** Narrow Platform session shape decoupled from the disabled public deepseek-account package. */
export interface DesktopPlatformSession {
  readonly origin: string
  readonly token: string
  readonly userId: string | null
  readonly embeddedPageDist?: string
  readonly requestHeaders?: Record<string, string>
}

interface LegacyAccountProvider {
  watch(signal: AbortSignal, includeIdentityChanges?: boolean): AsyncIterable<unknown>
  getPlatformSession(): Promise<DesktopPlatformSession | null>
}

function hasLegacyAccountProvider(ctx: object): ctx is Context & { deepseekAccount: LegacyAccountProvider } {
  if (!('deepseekAccount' in ctx) || typeof ctx.deepseekAccount !== 'object' || ctx.deepseekAccount === null) {
    return false
  }
  return 'watch' in ctx.deepseekAccount && typeof ctx.deepseekAccount.watch === 'function'
    && 'getPlatformSession' in ctx.deepseekAccount && typeof ctx.deepseekAccount.getPlatformSession === 'function'
}

/**
 * Publish account sessions for each provider lifetime, clearing them on removal or stream termination.
 * @param ctx - Host context owning the account dependency subscription.
 * @param publish - Synchronous private IPC delivery; never forwards credentials to the renderer.
 */
export function installPlatformSessionPublisher(ctx: Context, publish: (session: DesktopPlatformSession | null) => void): void {
  ctx.inject(['deepseekAccount'], (accountCtx) => {
    if (!hasLegacyAccountProvider(accountCtx)) return
    const account = accountCtx.deepseekAccount
    accountCtx.effect(() => {
      const lifetime = new AbortController()
      const updates = (async () => {
        try {
          for await (const _state of account.watch(lifetime.signal, true)) {
            if (lifetime.signal.aborted) break
            const session = await account.getPlatformSession()
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Disposal can abort during the credential read.
            if (!lifetime.signal.aborted) publish(session)
          }
        } catch {
          if (!lifetime.signal.aborted) accountCtx.logger('desktop-platform').warn('Account session subscription failed')
        } finally {
          if (!lifetime.signal.aborted) publish(null)
        }
      })()
      return async () => {
        lifetime.abort()
        publish(null)
        await updates
      }
    })
  })
}
