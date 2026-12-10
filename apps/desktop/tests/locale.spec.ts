import { SHIPPED_LOCALE_IDS } from '../../../scripts/shipped-locales.ts'
import { describe, expect, it } from 'vitest'
import { en, formatDesktopMessage, resolveDesktopLocale, resolveDesktopStartupLocale, ja, zh, es, fr, de, ru, pt } from '../src/locale.ts'

describe('desktop locale dictionaries', () => {
  it('ships baseline and Japanese keys and falls back for unsupported languages', () => {
    expect(Object.keys(zh)).toEqual(Object.keys(en))
    expect(Object.keys(ja)).toEqual(Object.keys(en))
    expect(resolveDesktopLocale('JA-jp')).toEqual({ id: 'ja', messages: ja })
    expect(resolveDesktopLocale('zh-Hans-CN').messages).toEqual(zh)
    expect(resolveDesktopLocale('en-US').messages).toEqual(en)
    expect(resolveDesktopLocale('it-IT').messages).toEqual(en)
  })

  it.each([
    ['es', 'es-MX', es], ['fr', 'fr-CA', fr], ['de', 'de-DE', de],
    ['ru', 'ru-RU', ru], ['pt', 'pt-BR', pt],
  ] as const)('resolves %s, preserves placeholders, and honors saved preferences', (id, tag, messages) => {
    expect(resolveDesktopLocale(tag.toUpperCase())).toEqual({ id, messages })
    expect(resolveDesktopStartupLocale(id, ['zh-CN']).id).toBe(id)
    expect(resolveDesktopStartupLocale(null, ['it-IT', tag, 'en-US']).id).toBe(id)
    expect(Object.keys(messages)).toEqual(Object.keys(en))
    for (const key of Object.keys(en) as (keyof typeof en)[]) {
      const placeholders = (text: string): string[] => (text.match(/\{\w+\}/gu) ?? []).sort()
      expect(placeholders(messages[key]), key).toEqual(placeholders(en[key]))
    }
  })

  it.each(SHIPPED_LOCALE_IDS)('resolves every shipped language %s without fallback', (id) => {
    expect(resolveDesktopLocale(id).id).toBe(id === 'zh' ? 'zh-CN' : id)
    expect(resolveDesktopStartupLocale(null, [id]).id).toBe(id === 'zh' ? 'zh-CN' : id)
  })

  it('formats named values without consuming unknown placeholders', () => {
    expect(formatDesktopMessage('{name}@{version} {missing}', { name: 'plugin', version: '1.2.3' }))
      .toBe('plugin@1.2.3 {missing}')
  })

  it('prefers an explicit supported choice, then the first supported system language', () => {
    expect(resolveDesktopStartupLocale('zh', ['en-US']).id).toBe('zh-CN')
    expect(resolveDesktopStartupLocale('EN', ['zh-CN']).id).toBe('en')
    expect(resolveDesktopStartupLocale(null, ['ja-JP', 'zh-Hant', 'en-US']).id).toBe('ja')
    expect(resolveDesktopStartupLocale(null, ['en-US', 'zh-CN']).id).toBe('en')
    expect(resolveDesktopStartupLocale(null, ['ja-JP']).id).toBe('ja')
    expect(resolveDesktopStartupLocale(null, []).id).toBe('en')
    expect(resolveDesktopStartupLocale('ja', ['zh-CN']).id).toBe('ja')
  })

  it('T21 uses JZ_Harness_Assistant across all shipped dictionaries without legacy branding', () => {
    const dictionaries = { en, zh, ja, es, fr, de, ru, pt }
    const brandOnlyKeys = ['aboutProduct', 'welcomeTitle', 'welcomeBrand', 'welcomeTaglineBrand'] as const
    const brandedCopyKeys = [
      'appImageShortcutCreated', 'aboutMenu', 'hideApplication', 'quitApplication',
      'openApplication', 'quitTitle', 'linuxCloseTitle', 'startupFailed', 'updateTitle',
    ] as const
    for (const [id, messages] of Object.entries(dictionaries)) {
      for (const key of brandOnlyKeys) expect(messages[key], `${id}.${key}`).toBe('JZ_Harness_Assistant')
      for (const key of brandedCopyKeys) expect(messages[key], `${id}.${key}`).toContain('JZ_Harness_Assistant')
      for (const [key, value] of Object.entries(messages)) {
        expect(value, `${id}.${key}`).not.toContain('DeepSeek Harness')
        expect(value, `${id}.${key}`).not.toContain('DSH Local Build')
      }
    }
  })

  it('T23 falls back to English JZ_Harness_Assistant when a language is unsupported', () => {
    for (const resolved of [
      resolveDesktopLocale('ko-KR'),
      resolveDesktopLocale('it-IT'),
      resolveDesktopStartupLocale(null, ['ko-KR', 'it-IT']),
      resolveDesktopStartupLocale(null, []),
    ]) {
      expect(resolved.id).toBe('en')
      expect(resolved.messages.aboutProduct).toBe('JZ_Harness_Assistant')
      expect(resolved.messages.aboutMenu).toBe('About JZ_Harness_Assistant')
      expect(resolved.messages.welcomeTitle).toBe('JZ_Harness_Assistant')
      expect(resolved.messages.startupFailed).toBe('JZ_Harness_Assistant is unavailable')
      expect(resolved.messages.aboutProduct.length).toBeGreaterThan(0)
    }
  })

})
