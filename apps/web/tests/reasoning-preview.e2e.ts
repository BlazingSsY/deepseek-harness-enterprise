/** Streaming reasoning previews through the assembled Chat and a paused model adapter. */
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { expect, it } from 'vitest'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import {
  captureStableAria, compareOrRefreshGolden, launchWebScaffold, watchConsole, webSnapshotMode,
} from './scaffold.ts'
import { connectFreshWorkspace, expandOwningTurnProcess, newEnglishPage, writeComposerDraft } from './support.ts'

const SUMMARY = `Next paragraph: ${'inspect the loaded context and pending tools '.repeat(8).trim()}`
const DELTAS = ['First paragraph', `\nDetails\n\n\n${SUMMARY}`, '\nMore detail', '\n\nExpanded update']
const UI_EXPECTED = fileURLToPath(new URL('./expected/reasoning-preview/running.expected.md', import.meta.url))

class PausedReasoningAdapter extends LlmAdapter {
  constructor(private readonly prefix: string) { super() }
  override async listModels(provider: string) { return [{ provider, id: 'paused', name: `${provider}/paused` }] }
  readonly stages = DELTAS.map(text => ({
    text,
    arrived: Promise.withResolvers<undefined>(),
    proceed: Promise.withResolvers<undefined>(),
  }))

  release(): void {
    for (const stage of this.stages) stage.proceed.resolve(undefined)
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    if (this.prefix !== '') yield { type: 'reasoning-delta', index: 0, text: this.prefix }
    for (const stage of this.stages) {
      yield { type: 'reasoning-delta', index: 0, text: stage.text }
      stage.arrived.resolve(undefined)
      await stage.proceed.promise
      options.signal?.throwIfAborted()
    }
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: this.prefix + DELTAS.join('') } }
    yield { type: 'block-start', index: 1, blockType: 'text' }
    yield { type: 'text-delta', index: 1, text: 'Done' }
    yield { type: 'block-end', index: 1, block: { type: 'text', text: 'Done' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

it.each(['plain', 'signature'])('shows completed paragraph first lines with a right-edge fade (%s)', async (format) => {
  const scaffold = await launchWebScaffold()
  const adapter = new PausedReasoningAdapter(format === 'signature' ? '<signature>metadata.payload</signature>\n\n' : '')
  try {
    scaffold.ctx.effect(() => scaffold.ctx.llm.registerAdapter(['reasoning-preview-test'], adapter))
    await scaffold.ctx.agentDefaultModel.saveSelection({ provider: 'reasoning-preview-test', model: 'paused' })
    if (scaffold.ctx.settings.describe().some(row => row.ns === 'ui-enterprise-style')) {
      await scaffold.ctx.settings.update('ui-enterprise-style', { reasoningDisplay: 'collapsed' })
    }
    const browser = await chromium.launch()
    try {
      const page = await newEnglishPage(browser)
      const console = watchConsole(page)
      await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      await connectFreshWorkspace(page, scaffold.workspaceCwd)
      await page.setViewportSize({ width: 480, height: 1000 })
      const input = page.locator('[data-composer-input]').first()
      const settled = scaffold.whenTurnSettled(60_000)
      void settled.catch(() => undefined)
      await writeComposerDraft(page, input, 'Show a streamed reasoning preview.')
      await input.press('Enter')

      const [first, second, third, fourth] = adapter.stages
      if (first === undefined || second === undefined || third === undefined || fourth === undefined) {
        throw new Error('preview stages are incomplete')
      }
      await first.arrived.promise
      const reasoning = page.locator('[data-variant="think"][data-state="running"]')
      await expandOwningTurnProcess(page, reasoning)
      await reasoning.waitFor()
      const running = page.locator('[data-chat-running]')
      await running.waitFor()
      const icon = running.locator('span[aria-hidden="true"]:has(> svg)')
      const glyph = icon.locator(':scope > svg')
      const arcs = icon.locator(':scope > svg > g')
      await icon.waitFor({ state: 'attached' })
      expect(await running.locator('img').count()).toBe(0)
      expect(await running.locator('animate').count()).toBe(0)
      expect(await running.innerHTML()).not.toContain('running-whale')
      expect(await glyph.evaluate(element => getComputedStyle(element).maskImage)).toBe('none')
      const skinLoader = running.locator('.dsh-claude-chat-wait-loader')
      const enterpriseSkinActive = await page.evaluate(() => (
        document.body.hasAttribute('data-dsh-claude-style')
        && document.body.getAttribute('data-dsh-claude-brand') === 'claude'
      ))
      if (enterpriseSkinActive) {
        await skinLoader.waitFor()
        await expect.poll(() => icon.isVisible()).toBe(false)
        expect(await skinLoader.isVisible()).toBe(true)
      } else {
        await icon.waitFor()
        expect(await glyph.isVisible()).toBe(true)
      }
      try {
        await page.emulateMedia({ reducedMotion: 'no-preference', forcedColors: 'none' })
        await expect.poll(() => arcs.evaluate(element => getComputedStyle(element).animationName))
          .toMatch(/(?:^|_)running-arcs-turn$/)
        if (enterpriseSkinActive) {
          const skinDots = skinLoader.locator('.dsh-claude-chat-wait-dot')
          await expect.poll(() => skinDots.evaluateAll(elements => (
            elements.some(element => element.getAnimations().some(animation => animation.playState === 'running'))
          ))).toBe(true)
          const firstFrame = await skinLoader.screenshot({ animations: 'allow' })
          await expect.poll(async () => !(await skinLoader.screenshot({ animations: 'allow' })).equals(firstFrame), {
            timeout: 5000,
          }).toBe(true)
          await page.emulateMedia({ reducedMotion: 'reduce' })
          await expect.poll(() => skinLoader.isVisible()).toBe(true)
          await expect.poll(() => skinDots.evaluateAll(elements => (
            elements.every(element => element.getAnimations().length === 0)
          ))).toBe(true)
          await expect.poll(() => arcs.evaluate(element => getComputedStyle(element).animationName)).toBe('none')
          await page.emulateMedia({ reducedMotion: 'no-preference', forcedColors: 'active' })
          await expect.poll(() => skinLoader.isVisible()).toBe(true)
          await expect.poll(() => arcs.evaluate(element => getComputedStyle(element).animationName)).toBe('none')
        } else {
          const firstFrame = await icon.screenshot({ animations: 'allow' })
          await expect.poll(async () => !(await icon.screenshot({ animations: 'allow' })).equals(firstFrame), {
            timeout: 5000,
          }).toBe(true)
          await page.emulateMedia({ reducedMotion: 'reduce' })
          await expect.poll(() => glyph.isVisible()).toBe(true)
          await expect.poll(() => arcs.evaluate(element => getComputedStyle(element).animationName)).toBe('none')
          await page.emulateMedia({ reducedMotion: 'no-preference', forcedColors: 'active' })
          await expect.poll(() => glyph.isVisible()).toBe(true)
          await expect.poll(() => arcs.evaluate(element => getComputedStyle(element).animationName)).toBe('none')
        }
      } finally {
        await page.emulateMedia({ reducedMotion: null, forcedColors: null })
      }
      expect(await reasoning.getAttribute('data-preview')).toBeNull()
      expect(await reasoning.textContent()).not.toContain('metadata.payload')

      first.proceed.resolve(undefined)
      await second.arrived.promise
      const preview = reasoning.locator('[data-streaming]:not([inert] *)')
      await expect.poll(() => preview.textContent()).toBe('First paragraph')
      expect(await preview.isVisible()).toBe(true)
      await preview.evaluate((element) => { element.setAttribute('data-retained-preview', 'true') })

      second.proceed.resolve(undefined)
      await third.arrived.promise
      await expect.poll(() => preview.textContent()).toBe(SUMMARY)
      expect(await preview.getAttribute('data-retained-preview')).toBe('true')
      expect(await preview.evaluate(element => getComputedStyle(element).maskImage)).toContain('linear-gradient')
      expect(await preview.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true)
      expect(await reasoning.getByRole('button').getAttribute('aria-expanded')).toBe('false')
      await compareOrRefreshGolden(UI_EXPECTED,
        await captureStableAria(page, '[data-variant="think"]', scaffold.workspaceCwd), webSnapshotMode())

      await reasoning.getByRole('button').click()
      await reasoning.getByText('More detail', { exact: false }).waitFor()
      expect(await reasoning.textContent()).not.toContain('metadata.payload')
      third.proceed.resolve(undefined)
      await fourth.arrived.promise
      await reasoning.getByText('Expanded update', { exact: true }).waitFor()
      expect(await reasoning.textContent()).not.toContain('metadata.payload')
      fourth.proceed.resolve(undefined)
      await settled
      await page.getByText('Done', { exact: true }).waitFor()
      await running.waitFor({ state: 'detached' })
      expect(console.pageErrors).toEqual([])
      expect(console.warnings).toEqual([])
    } finally {
      adapter.release()
      await browser.close()
    }
  } finally {
    adapter.release()
    await scaffold.close()
  }
})
