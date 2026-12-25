/**
 * Intranet-diagnostics settings browser half: registers the `settings.intranet`
 * dictionaries while the Settings navigation section remains hidden.
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { de, en, es, fr, ja, pt, ru, zh } from './locales.ts'
import type { IntranetSettingsKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Diagnostic labels and classified repair advice. */
    'settings.intranet': IntranetSettingsKey
  }
}

/** Locale service required to register the diagnostics dictionary. */
export const inject = ['locale']

/**
 * Register the diagnostics dictionary without rendering a Settings navigation entry.
 * @param ctx - Client context carrying the locale service.
 */
export function apply(ctx: Context): void {
  const ns = 'settings.intranet'
  ctx.effect(() => ctx.locale.register(ns, { en, zh, ja, es, fr, de, ru, pt }))
}
