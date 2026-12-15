/**
 * Chromium 92 compatibility regression gate for the administration console (`admin-ui`).
 * Intranet Kylin workstations access `/admin` from Chromium 92 browsers, which predate
 * `URL.parse` (126), `URL.canParse` (120), `Object.hasOwn` (93), `structuredClone` (98),
 * `Array.prototype.toSorted` / `findLast` (97-110), `Promise.withResolvers` (119),
 * `AbortSignal.timeout` (103), and CSS `:has()` (105).
 */
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseUpstreamBaseUrl } from '../src/services/upstream-probe-service.ts'

interface GatewayUrlModule {
  readonly validateUrl: (_: unknown, value?: string) => Promise<void>
}

const ASSETS_DIR = fileURLToPath(new URL('../static/assets', import.meta.url))

const FORBIDDEN_JS_APIS: readonly [name: string, pattern: RegExp][] = [
  ['URL.parse', /\bURL\.parse\b/u],
  ['URL.canParse', /\bURL\.canParse\b/u],
  ['Object.hasOwn', /\bObject\.hasOwn\b/u],
  ['Object.groupBy', /\bObject\.groupBy\b/u],
  ['Map.groupBy', /\bMap\.groupBy\b/u],
  ['structuredClone', /\bstructuredClone\b/u],
  ['crypto.randomUUID', /\brandomUUID\b/u],
  ['Promise.withResolvers', /\bPromise\.withResolvers\b/u],
  ['AbortSignal.timeout', /\bAbortSignal\.timeout\b/u],
  ['AbortSignal.any', /\bAbortSignal\.any\b/u],
  ['Array.prototype.toSorted', /\.toSorted\(/u],
  ['Array.prototype.toReversed', /\.toReversed\(/u],
  ['Array.prototype.toSpliced', /\.toSpliced\(/u],
  ['Array.prototype.findLast', /\.findLast\(/u],
  ['Array.prototype.findLastIndex', /\.findLastIndex\(/u],
]

describe('admin-ui Chromium 92 compatibility', () => {
  it('validates upstream gateway URLs when URL.parse and URL.canParse are absent (Chromium 92)', async () => {
    const { validateUrl } = await import(new URL('../admin-ui/src/gateway-url.ts', import.meta.url).href) as GatewayUrlModule
    const urlCtor = URL as unknown as { parse?: unknown; canParse?: unknown }
    const savedParse = urlCtor.parse
    const savedCanParse = urlCtor.canParse
    Reflect.deleteProperty(urlCtor, 'parse')
    Reflect.deleteProperty(urlCtor, 'canParse')
    try {
      expect('parse' in URL).toBe(false)
      expect('canParse' in URL).toBe(false)

      await expect(validateUrl(undefined, 'http://10.24.8.15:8000/v1')).resolves.toBeUndefined()
      await expect(validateUrl(undefined, '  https://llm.harness.jz/v1/openai  ')).resolves.toBeUndefined()
      expect(parseUpstreamBaseUrl('http://10.24.8.15:8000/v1')).toBe('http://10.24.8.15:8000/v1')
      expect(parseUpstreamBaseUrl('  https://llm.harness.jz/v1  ')).toBe('https://llm.harness.jz/v1')

      for (const bad of ['', '   ', 'not-a-url', 'ftp://10.0.0.1/v1', 'ws://10.0.0.1/v1', '10.0.0.1:8000/v1']) {
        await expect(validateUrl(undefined, bad)).rejects.toThrow('请输入以 http:// 或 https:// 开头的地址')
        expect(parseUpstreamBaseUrl(bad)).toBeUndefined()
      }
      for (const tainted of [
        'http://user:pass@10.0.0.1:8000/v1',
        'https://token@llm.harness.jz/v1',
        'http://10.0.0.1:8000/v1?key=secret',
        'https://llm.harness.jz/v1#frag',
      ]) {
        await expect(validateUrl(undefined, tainted)).rejects.toThrow('地址不能包含账号、查询参数或片段')
        expect(parseUpstreamBaseUrl(tainted)).toBeUndefined()
      }
    } finally {
      if (savedParse !== undefined) urlCtor.parse = savedParse
      if (savedCanParse !== undefined) urlCtor.canParse = savedCanParse
    }
  })

  it('ships static JS and CSS bundles free of post-Chromium-92 runtime APIs and selectors', () => {
    const files = readdirSync(ASSETS_DIR)
    const jsFiles = files.filter(name => name.endsWith('.js'))
    const cssFiles = files.filter(name => name.endsWith('.css'))
    expect(jsFiles.length).toBeGreaterThanOrEqual(3)
    expect(cssFiles.length).toBeGreaterThanOrEqual(1)

    for (const file of jsFiles) {
      const content = readFileSync(join(ASSETS_DIR, file), 'utf8')
      for (const [apiName, pattern] of FORBIDDEN_JS_APIS) {
        expect(pattern.test(content), `${file} must not call ${apiName}`).toBe(false)
      }
    }

    for (const file of cssFiles) {
      const content = readFileSync(join(ASSETS_DIR, file), 'utf8')
      expect(/:has\(/u.test(content), `${file} must not rely on CSS :has() (Chromium 105+)`).toBe(false)
      expect(/color-mix\(/u.test(content), `${file} must not rely on CSS color-mix() (Chromium 111+)`).toBe(false)
      expect(/@container\b/u.test(content), `${file} must not rely on CSS @container (Chromium 105+)`).toBe(false)
    }
  })
})
