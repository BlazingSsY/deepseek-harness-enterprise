import { SHIPPED_LOCALE_IDS } from '../../../scripts/shipped-locales.ts'
import { describe, expect, it } from 'vitest'
import { en, formatDesktopMessage, resolveDesktopLocale, resolveDesktopStartupLocale, ja, zh, es, fr, de, ru, pt } from '../src/locale.ts'

describe('desktop locale dictionaries', () => {
  it('uses the same concise Chinese configuration error in the toast and details', () => {
    for (const message of [zh.updateConfigurationRead, zh.updateConfigurationFormat, zh.updateConfigurationChannel]) {
      expect(message).toBe('配置文件异常，更新已暂停')
    }
  })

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

  it('T21 uses JZ Harness (Chinese display name in zh) across all shipped dictionaries without legacy branding', () => {
    const dictionaries = { en, zh, ja, es, fr, de, ru, pt }
    const brandOnlyKeys = ['aboutProduct', 'welcomeTitle', 'welcomeBrand', 'welcomeTaglineBrand'] as const
    const brandedCopyKeys = [
      'appImageShortcutCreated', 'aboutMenu', 'hideApplication', 'quitApplication',
      'openApplication', 'quitTitle', 'linuxCloseTitle', 'startupFailed', 'updateTitle',
    ] as const
    for (const [id, messages] of Object.entries(dictionaries)) {
      const brand = id === 'zh' ? '机载Harness办公助手' : 'JZ Harness'
      for (const key of brandOnlyKeys) expect(messages[key], `${id}.${key}`).toBe(brand)
      for (const key of brandedCopyKeys) expect(messages[key], `${id}.${key}`).toContain(brand)
      for (const [key, value] of Object.entries(messages)) {
        expect(value, `${id}.${key}`).not.toContain('DeepSeek Harness')
        expect(value, `${id}.${key}`).not.toContain('DSH Local Build')
      }
    }
  })

  it('ships the finalized About copy in Chinese and no product-metadata residue in any dictionary', () => {
    expect(zh.aboutMenu).toBe('关于 机载Harness办公助手')
    expect(zh.aboutProduct).toBe('机载Harness办公助手')
    expect(zh.aboutVersion).toBe('版本 V{version}')
    expect(zh.aboutDescription).toBe('机载Harness办公助手是面向企业内网打造的智能办公与研发辅助平台，集成统一身份认证与多级单位模型管控，支持智能问答与深度推理、公文及 Office 文档（Word / Excel / PPT）生成与处理、代码编写与分析以及本地安全沙箱隔离等核心功能。')
    for (const messages of Object.values({ en, zh, ja, es, fr, de, ru, pt })) {
      expect('aboutContact' in messages).toBe(false)
    }
    for (const [id, messages] of Object.entries({ en, zh, ja, es, fr, de, ru, pt })) {
      for (const [key, value] of Object.entries(messages)) {
        expect(value, `${id}.${key}`).not.toContain('DeepSeek AI')
        expect(value, `${id}.${key}`).not.toContain('MIT License')
        expect(value, `${id}.${key}`).not.toContain('THIRD_PARTY_NOTICES')
      }
    }
  })

  it('T23 falls back to English JZ Harness when a language is unsupported', () => {
    for (const resolved of [
      resolveDesktopLocale('ko-KR'),
      resolveDesktopLocale('it-IT'),
      resolveDesktopStartupLocale(null, ['ko-KR', 'it-IT']),
      resolveDesktopStartupLocale(null, []),
    ]) {
      expect(resolved.id).toBe('en')
      expect(resolved.messages.aboutProduct).toBe('JZ Harness')
      expect(resolved.messages.aboutMenu).toBe('About JZ Harness')
      expect(resolved.messages.welcomeTitle).toBe('JZ Harness')
      expect(resolved.messages.startupFailed).toBe('JZ Harness is unavailable')
      expect(resolved.messages.aboutProduct.length).toBeGreaterThan(0)
    }
  })

})
