/** Settings registration for explicit intranet diagnostics and local report export. */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { IntranetSection } from './IntranetSection.tsx'
import type { IntranetSectionInjected } from './IntranetSection.tsx'
import { de, en, es, fr, ja, pt, ru, zh } from './locales.ts'
import type { IntranetSettingsKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Diagnostic labels and classified repair advice. */
    'settings.intranet': IntranetSettingsKey
  }
}

/** Settings owner, locale service and generated Host diagnostics namespace. */
export const inject = ['slots', 'locale', 'remote', 'remote.intranetDiagnostics']

/**
 * Register the page without collecting facts or contacting a gateway.
 * @param ctx - Client context carrying settings slots and the generated Remote.
 */
export function apply(ctx: Context): void {
  const ns = 'settings.intranet'
  ctx.effect(() => ctx.locale.register(ns, { en, zh, ja, es, fr, de, ru, pt }))
  const t = ctx.locale.bind(ns)
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: 'intranet', order: 80, locale: ns, label: () => t('title'),
    inject: (): IntranetSectionInjected => ({ collect: (probe, signal) => ctx.remote.intranetDiagnostics.report(probe, signal) }),
  }, IntranetSection))
}
