// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BootPage } from '../src/boot-page.ts'

const SVG_NS = 'http://www.w3.org/2000/svg'
const TITLE = '机载Harness办公助手'
const HINT = '正在加载智能工作台组件…'
const FAILURE_TITLE = '工作台组件加载异常'
/** Circumference of the r=62 progress circle, as the arc's `stroke-dasharray` writes it. */
const CIRCUMFERENCE = 2 * Math.PI * 62

afterEach(() => { document.body.innerHTML = '' })

function mount() {
  const el = document.createElement('div')
  document.body.append(el)
  return { el, page: new BootPage(el) }
}

function textNode(el: HTMLElement, text: string): HTMLElement | undefined {
  return [...el.querySelectorAll<HTMLElement>('div')].find(node => node.textContent === text)
}

function arcOffset(el: HTMLElement): number {
  return Number(el.querySelector('[data-dsh-boot-arc]')?.getAttribute('stroke-dashoffset'))
}

describe('BootPage', () => {
  it('draws the branded loading skeleton before any plugin state arrives', () => {
    const { el } = mount()
    const boot = el.firstElementChild
    expect(boot?.getAttribute('data-dsh-boot')).toBe('')
    expect(el.children).toHaveLength(1)
    expect(el.textContent).toContain(TITLE)
    expect(el.textContent).toContain(HINT)
    for (const legacy of ['HARNESS', 'Loading plugins', 'Failed to load plugins', 'DeepSeek']) {
      expect(el.textContent).not.toContain(legacy)
    }
    const hint = textNode(el, HINT)
    expect(hint?.parentElement?.parentElement).toBe(boot)
    expect(textNode(el, TITLE)?.parentElement).toBe(hint?.parentElement)
  })

  it('draws the instrument, emblem, and progress arc as inline SVG without external references', () => {
    const { el } = mount()
    const svgs = [...el.querySelectorAll('svg')]
    expect(svgs).toHaveLength(2)
    for (const node of svgs) {
      expect(node.namespaceURI).toBe(SVG_NS)
      expect(node.getAttribute('aria-hidden')).toBe('true')
    }
    const emblem = el.querySelector('[data-dsh-boot-emblem]')
    expect(emblem?.namespaceURI).toBe(SVG_NS)
    expect(emblem?.querySelectorAll('path')).toHaveLength(0)
    const image = emblem?.querySelector('image')
    expect(image?.namespaceURI).toBe(SVG_NS)
    expect(image?.getAttribute('href')?.startsWith('data:image/png;base64,')).toBe(true)
    const spinner = el.querySelector('[data-dsh-boot-spinner]')
    const arc = el.querySelector('[data-dsh-boot-arc]')
    expect(spinner?.contains(arc)).toBe(true)
    expect(spinner?.contains(emblem)).toBe(false)
    expect(Number(arc?.getAttribute('stroke-dasharray'))).toBeCloseTo(CIRCUMFERENCE, 1)
    expect(el.innerHTML).not.toMatch(/https?:|url\(|<use|<script|<img/)
  })

  it('keeps loading while entries are active or loading', () => {
    const { el, page } = mount()
    page.setTotal(2)
    const spinner = el.querySelector<HTMLElement>('[data-dsh-boot-spinner]')
    expect(spinner?.style.getPropertyValue('--dsh-boot-arc')).toBe('72deg')
    expect(arcOffset(el)).toBeCloseTo(CIRCUMFERENCE * 0.8, 1)
    page.setState('a', 'active')
    expect(spinner?.style.getPropertyValue('--dsh-boot-arc')).toBe('180deg')
    expect(arcOffset(el)).toBeCloseTo(CIRCUMFERENCE * 0.5, 1)
    page.setState('b', 'loading')
    expect(el.querySelector('[data-dsh-boot-spinner]')).toBe(spinner)
    page.setState('b', 'active')
    expect(spinner?.style.getPropertyValue('--dsh-boot-arc')).toBe('288deg')
    expect(arcOffset(el)).toBeCloseTo(CIRCUMFERENCE * 0.2, 1)
    expect(el.querySelector('[data-dsh-boot-spinner]')).toBe(spinner)
    expect(el.textContent).toContain(HINT)
    expect(el.textContent).not.toContain(FAILURE_TITLE)
  })

  it('keeps the empty arc for a zero-entry roster', () => {
    const { el, page } = mount()
    page.setTotal(0)
    page.setState('stray', 'active')
    const spinner = el.querySelector<HTMLElement>('[data-dsh-boot-spinner]')
    expect(spinner?.style.getPropertyValue('--dsh-boot-arc')).toBe('72deg')
    expect(arcOffset(el)).toBeCloseTo(CIRCUMFERENCE * 0.8, 1)
    expect(el.textContent).toContain(HINT)
  })

  it('counts a repeated active report once', () => {
    const { el, page } = mount()
    page.setTotal(2)
    page.setState('a', 'active')
    page.setState('a', 'active')
    page.setState('a', 'active')
    const spinner = el.querySelector<HTMLElement>('[data-dsh-boot-spinner]')
    expect(spinner?.style.getPropertyValue('--dsh-boot-arc')).toBe('180deg')
    expect(arcOffset(el)).toBeCloseTo(CIRCUMFERENCE * 0.5, 1)
  })

  it('lists failed entries below the emblem and title', () => {
    const { el, page } = mount()
    const boot = el.firstElementChild
    page.setState('@deepseek-ai/dsh-client-ui-layout', 'failed')
    page.setState('ok', 'active')
    page.setState('@deepseek-ai/dsh-client-ui-tool', 'failed')
    expect(el.textContent).toContain('@deepseek-ai/dsh-client-ui-layout')
    expect(el.textContent).toContain('@deepseek-ai/dsh-client-ui-tool')
    expect(el.textContent).not.toContain('ok')
    expect(el.textContent).not.toContain(HINT)
    expect(el.textContent).toContain(TITLE)
    expect(el.querySelector('[data-dsh-boot-emblem]')).not.toBeNull()
    expect(el.querySelector('[data-dsh-boot-spinner]')).toBeNull()
    expect(el.firstElementChild).toBe(boot)
    expect(textNode(el, FAILURE_TITLE)).toBeDefined()
  })

  it('shows the complete sweep report and never reverts to loading', () => {
    const { el, page } = mount()
    page.setTotal(2)
    page.setState('a', 'active')
    const spinner = el.querySelector<HTMLElement>('[data-dsh-boot-spinner]')
    const report = 'web boot: 1 entry did not activate\nx: pending (waiting for service: y)'
    page.fail(report)
    page.setState('a', 'active')
    expect(spinner?.style.getPropertyValue('--dsh-boot-arc')).toBe('180deg')
    page.setState('b', 'active')
    expect(el.textContent).toContain(FAILURE_TITLE)
    expect(el.textContent).toContain(report)
    expect(el.textContent).toContain(TITLE)
    expect(el.textContent).not.toContain(HINT)
    expect(el.querySelector('[data-dsh-boot-spinner]')).toBeNull()
    expect(el.querySelector('[data-dsh-boot-emblem]')).not.toBeNull()
  })

  it('detaches on disposal', () => {
    const { el, page } = mount()
    page.dispose()
    expect(el.childNodes).toHaveLength(0)
  })

  it('preserves inherited --dsh-boot-bg and pairs dark fallback canvas with dark labels', () => {
    const css = readFileSync(resolve(process.cwd(), 'packages/client/web/src/boot-page.module.css'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//gu, '')
    expect(css).not.toMatch(/--dsh-boot-bg\s*:/u)
    expect(css).toContain(
      'background: var(--dsw-alias-bg-base, var(--dsh-boot-bg, var(--dsh-boot-fallback-bg, Canvas)));',
    )
    const darkFallback = css.match(
      /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:global\(html:not\(\[data-ds-theme-source\]\)\)\s*\.boot\s*\{([^}]*)\}\s*\}/u,
    )
    expect(darkFallback).not.toBeNull()
    expect(darkFallback?.[1]).toContain('--dsh-boot-fallback-bg: #13171e;')
    expect(darkFallback?.[1]).toContain('--dsh-boot-label-primary: #f1f5f9;')
  })
})
