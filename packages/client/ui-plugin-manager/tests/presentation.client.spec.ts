/** Localization and presentation behavior for policy-locked plugins and refusal notices. */

import type { BundleInfo, ManagementError, PluginEntryId, PluginInfo } from '@deepseek-ai/dsh-api-remotes/client'
import { describe, expect, it, vi } from 'vitest'
import { de, en, es, fr, ja, pt, ru, zh, type PluginManagerLocaleKey } from '../src/client/locales.ts'
import { packageView } from '../src/client/manager-store.ts'
import { isKnownReadOnlyReason, managementText, noticeText, readOnlyText, type Translate } from '../src/client/presentation.ts'

const ALL_LOCALES = { zh, en, ja, es, fr, de, ru, pt } as const

function makeTranslator(dict: Readonly<Record<PluginManagerLocaleKey, string>>): Translate {
  return ((key: PluginManagerLocaleKey, params?: Record<string, string>): string =>
    Object.entries(params ?? {}).reduce(
      (text, [name, value]) => text.replaceAll(`{${name}}`, value),
      dict[key],
    )) as Translate
}

describe('policy-locked presentation', () => {
  it.each(Object.entries(ALL_LOCALES))('provides non-empty reasonPolicyLocked copy in %s locale', (_locale, dict) => {
    const t = makeTranslator(dict)
    expect(dict.reasonPolicyLocked.trim()).not.toBe('')
    expect(managementText({ code: 'policy-locked' }, t)).toBe(dict.reasonPolicyLocked)
  })

  it('renders policy-locked refusal notices across plugin and row actions', () => {
    const t = makeTranslator(en)
    expect(noticeText({ kind: 'failed', action: 'enable', code: 'policy-locked', reason: '', seq: 1 }, t))
      .toBe(`Could not enable: ${en.reasonPolicyLocked}`)
    expect(noticeText({ kind: 'failed', action: 'rowDisable', code: 'policy-locked', reason: '', seq: 2 }, t))
      .toBe(`Could not disable the component: ${en.reasonPolicyLocked}`)
  })

  it('retains policy-locked readOnlyReason on package rows in packageView', () => {
    const lockedEntry = 'include:deepseek-account' as PluginEntryId
    const bundle: BundleInfo = {
      name: 'enterprise-pack',
      official: false,
      availability: 'profile',
      version: '1.0.0',
      enabled: true,
      installed: true,
      optional: false,
      removable: true,
      updatable: false,
      rows: [{ rowId: 'deepseek-account', moduleName: '@deepseek-ai/dsh-deepseek-account-platform', entryId: lockedEntry }],
      overrides: [],
    }
    const plugins: PluginInfo[] = [
      {
        entryId: lockedEntry,
        moduleName: '@deepseek-ai/dsh-deepseek-account-platform',
        enabled: false,
        fiberPhase: null,
        readOnlyReason: 'policy-locked',
      },
    ]

    const view = packageView(bundle, plugins)
    expect(view.rows).toEqual([
      {
        rowId: 'deepseek-account',
        moduleName: '@deepseek-ai/dsh-deepseek-account-platform',
        enabled: false,
        phase: null,
        entryId: lockedEntry,
        readOnlyReason: 'policy-locked',
      },
    ])
  })

  it.each(Object.entries(ALL_LOCALES))('provides non-empty admin badge and fallback read-only copy in %s locale', (_locale, dict) => {
    expect(dict.configuredByAdmin.trim()).not.toBe('')
    expect(dict.reasonReadOnlyFallback.trim()).not.toBe('')
  })

  it('maps known read-only reasons without warning and falls back safely on unknown reasons', () => {
    const t = makeTranslator(en)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(isKnownReadOnlyReason('management-required')).toBe(true)
      expect(isKnownReadOnlyReason('unaddressable')).toBe(true)
      expect(isKnownReadOnlyReason('policy-locked')).toBe(true)
      expect(isKnownReadOnlyReason('future-lock')).toBe(false)

      expect(readOnlyText('management-required', t)).toBe(en.reasonManagementRequired)
      expect(readOnlyText('unaddressable', t)).toBe(en.reasonUnaddressable)
      expect(readOnlyText('policy-locked', t)).toBe(en.reasonPolicyLocked)
      expect(warn).not.toHaveBeenCalled()

      expect(readOnlyText('future-lock', t)).toBe(en.reasonReadOnlyFallback)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]?.[0]).toContain('plugin_manager.ui.unknown_readonly_reason')
      expect(warn.mock.calls[0]?.[0]).toContain('future-lock')

      const rawCode: string = 'future-management-code'
      const unknownCode = rawCode as ManagementError['code']
      expect(managementText({ code: unknownCode }, t)).toBe(en.reasonReadOnlyFallback)
      expect(warn).toHaveBeenCalledTimes(2)
      expect(warn.mock.calls[1]?.[0]).toContain('plugin_manager.ui.unknown_readonly_reason')
      expect(warn.mock.calls[1]?.[0]).toContain('future-management-code')
    } finally {
      warn.mockRestore()
    }
  })
})
