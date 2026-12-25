// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { apply, inject } from '../src/client/index.ts'
import { OfficialBrandMark, OfficialBrandName } from '../src/client/Brand.tsx'
import { OFFICIAL_BRAND_NAME } from '../src/client/locales.ts'
import { PixelWhale } from '../src/client/home-whale/PixelWhale.tsx'
import { apply as hostApply } from '../src/index.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const HOLES = [
  'sidebar.brand.mark',
  'sidebar.brand.name',
  'conversation.hero.brand.mark',
] as const

async function bench(declare = true) {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  const slots = ctx.get('slots') as SlotRegistry
  const declareHoles = () => slots.register({
    name: 'root',
    children: Object.fromEntries([...HOLES].map(name => [name, { kind: 'single', scope: 'root' }])),
  } as never, () => null)
  const disposeHoles = declare ? declareHoles() : undefined
  return { ctx, slots, declareHoles, disposeHoles }
}

describe('official browser-brand plugin', () => {
  it('keeps the host Loader entry inert', () => {
    expect(hostApply).not.toThrow()
  })

  it('declares only the slot registry service', () => {
    expect(inject).toEqual(['slots'])
  })

  it('keeps local builds on the shell fallbacks and omits the home whale layer', async () => {
    vi.stubEnv('DSH_CLIENT_BUILD_PROFILE', 'local')
    const subject = await bench()
    await subject.ctx.plugin({ inject: [...inject], apply }).await()
    for (const hole of HOLES) expect(subject.slots.entries(hole)).toHaveLength(0)
    expect(subject.slots.entries('conversation.hero.frame')).toHaveLength(0)
  })

  it('fills declarations before or after apply and removes every occupant on teardown', async () => {
    vi.stubEnv('DSH_CLIENT_BUILD_PROFILE', 'official')
    const before = await bench()
    const fiber = before.ctx.plugin({ inject: [...inject], apply })
    await fiber.await()
    for (const hole of HOLES) expect(before.slots.entries(hole)).toHaveLength(1)
    expect(before.slots.entries('conversation.hero.frame')).toHaveLength(0)

    before.disposeHoles?.()
    for (const hole of HOLES) expect(before.slots.entries(hole)).toHaveLength(0)
    before.declareHoles()
    await Promise.resolve()
    for (const hole of HOLES) expect(before.slots.entries(hole)).toHaveLength(1)

    await fiber.dispose()
    for (const hole of HOLES) expect(before.slots.entries(hole)).toHaveLength(0)

    const after = await bench(false)
    await after.ctx.plugin({ inject: [...inject], apply }).await()
    for (const hole of HOLES) expect(after.slots.entries(hole)).toHaveLength(0)
    after.declareHoles()
    await Promise.resolve()
    for (const hole of HOLES) expect(after.slots.entries(hole)).toHaveLength(1)
  })

  it('keeps the PixelWhale frame wrapper as a pure enterprise pass-through with no canvas', () => {
    const view = render(<PixelWhale hero><span>content</span></PixelWhale>)
    expect(view.container.querySelector('canvas')).toBeNull()
    expect(view.container.querySelector('[data-home-whale]')).toBeNull()
    expect(view.container.textContent).toBe('content')
  })

  it('renders the pure square emblem in every requested presentation', () => {
    expect(OFFICIAL_BRAND_NAME).toBe('JZ Harness')
    const name = render(<OfficialBrandName title="机载Harness办公助手" />)
    expect(name.container.textContent).toBe('机载Harness办公助手')
    expect(name.container.children).toHaveLength(0)
    name.unmount()
    const untitled = render(<OfficialBrandName />)
    expect(untitled.container.textContent).toBe('')
    untitled.unmount()

    const square = render(<OfficialBrandMark size={34} />)
    const squareImg = square.container.querySelector('img')
    expect(squareImg?.getAttribute('width')).toBe('34')
    expect(squareImg?.getAttribute('height')).toBe('34')
    expect(squareImg?.getAttribute('alt')).toBe('')
    square.unmount()

    const rail = render(<OfficialBrandMark size={24} variant="square" />)
    expect(rail.container.querySelector('img')?.getAttribute('width')).toBe('24')
    expect(rail.container.querySelector('img')?.getAttribute('height')).toBe('24')
    rail.unmount()

    const wide = render(<OfficialBrandMark size={24} variant="horizontal" />)
    const wideImg = wide.container.querySelector('img')
    expect(wideImg?.getAttribute('height')).toBe('24')
    expect(wideImg?.getAttribute('width')).toBe('24')
    expect(wideImg?.getAttribute('alt')).toBe('')
    expect(wideImg?.getAttribute('src')).toBe(squareImg?.getAttribute('src'))
    wide.unmount()

    const hosted = render(<OfficialBrandMark size={24} className="host-mark" />)
    expect(hosted.container.querySelector('img')?.className).toContain('host-mark')
    hosted.unmount()
  })
})
