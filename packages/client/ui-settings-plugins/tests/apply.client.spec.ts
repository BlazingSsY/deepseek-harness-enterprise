/** What the browser half registers now that its Settings entry is hidden. */

import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { apply, inject } from '@deepseek-ai/dsh-client-ui-settings-plugins/client'
import { apply as hostApply } from '../src/index.ts'

async function bench() {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  const locale = new LocaleRuntime(ctx)
  locale.setLocale('zh')
  ctx.provide('locale', locale)
  return { ctx, slots: ctx.get('slots') as SlotRegistry, locale }
}

function declareRoot(slots: SlotRegistry): () => void {
  return slots.register({
    name: 'root',
    children: { 'settings.section': { kind: 'list', scope: 'root' } },
  } as never, () => null)
}

describe('ui-settings-plugins apply', () => {
  it('keeps the host Loader entry inert', () => {
    expect(hostApply).not.toThrow()
  })

  it('declares the services it uses', () => {
    expect(inject).toEqual(['locale'])
  })

  it('registers dictionaries without adding a Settings navigation section or tab slot', async () => {
    const { ctx, slots, locale } = await bench()
    declareRoot(slots)
    const fiber = ctx.plugin({ inject: [...inject], apply })
    await fiber.await()

    expect(slots.entries('settings.section')).toEqual([])
    expect(slots.spec('settings.plugins.tab')).toBeUndefined()
    expect(ctx.locale.bind('settings.plugins')('nav')).toBe('内置插件')
    expect(locale.bind('settings.plugins')('nav')).toBe('内置插件')

    await fiber.dispose()
    expect(() => locale.register('settings.plugins', 'zh', {})).not.toThrow()
  })
})
