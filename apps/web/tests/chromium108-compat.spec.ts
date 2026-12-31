/**
 * Chromium 108 (Electron 22 on Windows 7 SP1) frontend compatibility gate.
 *
 * Verifies:
 * 1. Polyfills behave per ES2023+ / Web specs on a simulated Chromium 108 global.
 * 2. Web entrypoints install polyfills before any app or plugin code runs.
 * 3. Inline HTML boot scripts do not call Chrome 119+ APIs before module polyfills load.
 * 4. Frontend & shared-client source trees do not use unreplaced Chrome 110+ array methods.
 * 5. Built `apps/web/dist` (including preview worker) and dynamic client plugin bundles
 *    carry polyfills and Chromium 108 CSS fallbacks when build artifacts are present.
 */
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { transform as lightningTransform } from 'lightningcss'
import {
  addChromium108CssFallbacks,
  CHROMIUM_108_LIGHTNINGCSS_TARGETS,
} from '../../../packages/client/chromium108-css.ts'
import {
  installChromium108Polyfills,
  type Chromium108GlobalTarget,
} from '../src/chromium108-polyfills.ts'

const WEB_ROOT = resolve(import.meta.dirname, '..')
const REPO_ROOT = resolve(WEB_ROOT, '../..')
const CLIENT_PACKAGES_ROOT = join(REPO_ROOT, 'packages', 'client')
const EXPERIMENTAL_PACKAGES_ROOT = join(REPO_ROOT, 'packages', 'experimental')
const COMPUTER_USE_PACKAGES_ROOT = join(REPO_ROOT, 'packages', 'computer-use')
const EXTENSIONS_PACKAGES_ROOT = join(REPO_ROOT, 'packages', 'extensions')
const UTIL_TIME_SRC = join(REPO_ROOT, 'packages', 'util', 'time', 'src')
const DIST_ASSETS_DIR = join(WEB_ROOT, 'dist', 'assets')
const DIST_PREVIEW_DIR = join(WEB_ROOT, 'dist', 'preview')
const PDF_CLIENT_BUNDLE_PATH = join(CLIENT_PACKAGES_ROOT, 'ui-sidebar-documentpreview', 'lib', 'client.pdf.js')

async function walkFiles(dir: string, predicate: (filePath: string) => boolean): Promise<string[]> {
  const results: string[] = []
  if (!existsSync(dir)) return results
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'lib' || entry.name === 'dist') continue
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...await walkFiles(fullPath, predicate))
    } else if (predicate(fullPath)) {
      results.push(fullPath)
    }
  }
  return results
}

interface UnprotectedCssHit {
  readonly prop: string
  readonly value: string
  readonly reason: string
}

interface C108CssGuard {
  readonly colorMix: boolean
  readonly lightDark: boolean
  readonly anchor: boolean
  readonly subgridColumns: boolean
  readonly subgridRows: boolean
  readonly nthOf: boolean
}

const DEFAULT_C108_GUARD: C108CssGuard = {
  colorMix: false,
  lightDark: false,
  anchor: false,
  subgridColumns: false,
  subgridRows: false,
  nthOf: false,
}

/**
 * Audit a CSS stylesheet (minified or formatted) for Chromium 108 unsafe
 * `color-mix()`, `light-dark()`, `position-area`, `anchor()`, `subgrid`,
 * or `:nth-(last-)child(... of ...)` without a preceding fallback or matching
 * `@supports` guard.
 */
function findUnprotectedModernColorDeclarations(
  css: string,
  guard: C108CssGuard = DEFAULT_C108_GUARD,
): UnprotectedCssHit[] {
  const hits: UnprotectedCssHit[] = []
  let i = 0

  while (i < css.length) {
    if (css[i] === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2)
      i = end === -1 ? css.length : end + 2
      continue
    }
    if (/\s/.test(css.charAt(i))) { i++; continue }

    const start = i
    let parenDepth = 0
    let quote: string | undefined
    while (i < css.length) {
      const ch = css[i]
      if (quote !== undefined) {
        if (ch === '\\') { i += 2; continue }
        if (ch === quote) quote = undefined
        i++
        continue
      }
      if (ch === '/' && css[i + 1] === '*') {
        const end = css.indexOf('*/', i + 2)
        i = end === -1 ? css.length : end + 2
        continue
      }
      if (ch === '"' || ch === '\'') { quote = ch; i++; continue }
      if (ch === '(') { parenDepth++; i++; continue }
      if (ch === ')') { parenDepth = Math.max(0, parenDepth - 1); i++; continue }
      if ((ch === '{' || ch === ';') && parenDepth === 0) break
      i++
    }
    if (i >= css.length || css[i] === ';') {
      i = i < css.length ? i + 1 : i
      continue
    }

    const prelude = css.slice(start, i).trim()
    const bodyStart = i + 1
    let braceDepth = 1
    i = bodyStart
    quote = undefined
    while (i < css.length && braceDepth > 0) {
      const ch = css[i]
      if (quote !== undefined) {
        if (ch === '\\') { i += 2; continue }
        if (ch === quote) quote = undefined
        i++
        continue
      }
      if (ch === '/' && css[i + 1] === '*') {
        const end = css.indexOf('*/', i + 2)
        i = end === -1 ? css.length : end + 2
        continue
      }
      if (ch === '"' || ch === '\'') { quote = ch; i++; continue }
      if (ch === '{') braceDepth++
      else if (ch === '}') braceDepth--
      i++
    }
    const bodyEnd = braceDepth === 0 ? i - 1 : i
    const body = css.slice(bodyStart, bodyEnd)

    if (/^@(?:media|supports|layer|container|document|scope|starting-style|(?:-webkit-)?keyframes)\b/i.test(prelude)) {
      const isSupports = /^@supports\b/i.test(prelude)
      const isNegatedSupports = isSupports && /^@supports\s+not\b/i.test(prelude)
      const nextGuard: C108CssGuard = {
        colorMix: guard.colorMix || (isSupports && !isNegatedSupports && /color-mix\(/i.test(prelude)),
        lightDark: guard.lightDark || (isSupports && !isNegatedSupports && /light-dark\(/i.test(prelude)),
        anchor: guard.anchor || (isSupports && /anchor-name\s*:/i.test(prelude)),
        subgridColumns: guard.subgridColumns
          || (isSupports && !isNegatedSupports && /grid-template-columns\s*:\s*subgrid\b/i.test(prelude)),
        subgridRows: guard.subgridRows || (isSupports && !isNegatedSupports && /grid-template-rows\s*:\s*subgrid\b/i.test(prelude)),
        nthOf: guard.nthOf || (isSupports && /selector\(:nth-(?:last-)?child\([^)]*\bof\b/i.test(prelude)),
      }
      hits.push(...findUnprotectedModernColorDeclarations(body, nextGuard))
      continue
    }

    if (!guard.nthOf && /:nth-(?:last-)?child\([^)]*\bof\b/i.test(prelude)) {
      hits.push({
        prop: 'selector',
        value: prelude,
        reason: ':nth-(last-)child(... of ...) must be guarded by @supports selector(:nth-child(1 of *))',
      })
    }

    if (!/(?:color-mix|light-dark|anchor|anchor-size)\(|position-area\s*:|\bsubgrid\b/i.test(body)) continue

    // Scan declarations inside this rule block (skipping nested blocks cleanly).
    const decls: Array<{ prop: string; value: string }> = []
    let pos = 0
    while (pos < body.length) {
      while (pos < body.length && (/\s/.test(body.charAt(pos)) || (body[pos] === '/' && body[pos + 1] === '*'))) {
        if (body[pos] === '/' && body[pos + 1] === '*') {
          const end = body.indexOf('*/', pos + 2)
          pos = end === -1 ? body.length : end + 2
        } else {
          pos++
        }
      }
      if (pos >= body.length) break
      const dStart = pos
      let pDepth = 0
      let dQuote: string | undefined
      let colon = -1
      let nested = false
      while (pos < body.length) {
        const ch = body[pos]
        if (dQuote !== undefined) {
          if (ch === '\\') { pos += 2; continue }
          if (ch === dQuote) dQuote = undefined
          pos++
          continue
        }
        if (ch === '"' || ch === '\'') { dQuote = ch; pos++; continue }
        if (ch === '(') { pDepth++; pos++; continue }
        if (ch === ')') { pDepth = Math.max(0, pDepth - 1); pos++; continue }
        if (ch === '{' && pDepth === 0) { nested = true; break }
        if (ch === ':' && pDepth === 0 && colon === -1) colon = pos
        if (ch === ';' && pDepth === 0) { pos++; break }
        pos++
      }
      if (nested) {
        let depth = 1
        pos++
        while (pos < body.length && depth > 0) {
          if (body[pos] === '{') depth++
          else if (body[pos] === '}') depth--
          pos++
        }
        hits.push(...findUnprotectedModernColorDeclarations(body.slice(dStart, pos), guard))
        continue
      }
      if (colon === -1) continue
      const prop = body.slice(dStart, colon).trim()
      const rawVal = body.slice(colon + 1, pos).replace(/;$/, '').trim()
      decls.push({ prop, value: rawVal })
    }

    for (let idx = 0; idx < decls.length; idx++) {
      const decl = decls[idx]
      if (decl === undefined) continue
      const lowerProp = decl.prop.toLowerCase()
      if (!guard.anchor && lowerProp === 'position-area') {
        hits.push({ prop: decl.prop, value: decl.value, reason: 'position-area must be guarded by @supports (anchor-name: --a)' })
        continue
      }
      if (!guard.anchor && !decl.prop.startsWith('--') && /\banchor(?:-size)?\(/i.test(decl.value)) {
        hits.push({ prop: decl.prop, value: decl.value, reason: 'anchor()/anchor-size() must be guarded by @supports (anchor-name: --a)' })
        continue
      }
      if (!guard.subgridColumns && lowerProp === 'grid-template-columns' && /^subgrid\b/i.test(decl.value)) {
        hits.push({ prop: decl.prop, value: decl.value, reason: 'subgrid columns must be guarded by @supports (grid-template-columns: subgrid)' })
        continue
      }
      if (!guard.subgridRows && lowerProp === 'grid-template-rows' && /^subgrid\b/i.test(decl.value)) {
        hits.push({ prop: decl.prop, value: decl.value, reason: 'subgrid rows must be guarded by @supports (grid-template-rows: subgrid)' })
        continue
      }
      const needsColorMix = /color-mix\(/i.test(decl.value) && !guard.colorMix
      const needsLightDark = /light-dark\(/i.test(decl.value) && !guard.lightDark
      if (!needsColorMix && !needsLightDark) continue
      if (decl.prop.startsWith('--')) {
        hits.push({
          prop: decl.prop,
          value: decl.value,
          reason: 'custom property with color-mix()/light-dark() must be guarded by matching @supports',
        })
        continue
      }
      const hasFallbackBefore = decls.slice(0, idx).some(
        prev => prev.prop === decl.prop && !/(?:color-mix|light-dark)\(/i.test(prev.value),
      )
      if (!hasFallbackBefore) {
        hits.push({
          prop: decl.prop,
          value: decl.value,
          reason: 'missing preceding Chromium 108 fallback declaration for same property',
        })
      }
    }
  }

  return hits
}

describe('Chromium 108 JS polyfills', () => {
  it('installs missing ES2023+ and PDF.js 6 runtime methods onto a Chromium 108 global', async () => {
    class MockPromise<T> extends Promise<T> {}
    class MockArray<T> extends Array<T> {}
    const MockAbortSignal: {
      any?: (signals: Iterable<AbortSignal>) => AbortSignal
      timeout?: (milliseconds: number) => AbortSignal
    } = {}
    class MockURL extends URL {}
    const MockObject: {
      groupBy?: <K extends PropertyKey, T>(
        items: Iterable<T>,
        keySelector: (item: T, index: number) => K,
      ) => Partial<Record<K, T[]>>
    } = {}
    class MockMap<K, V> extends Map<K, V> {}
    class MockUint8Array extends Uint8Array {}
    class MockRegExp extends RegExp {}
    class MockArrayBuffer extends ArrayBuffer {}
    class MockSet<T> extends Set<T> {}
    const mockIteratorProto: Record<string, unknown> = {}
    const mockIteratorCtor = { prototype: mockIteratorProto }
    const mockMath: { readonly PI: number; sumPrecise?: (items: Iterable<number>) => number } = { PI: Math.PI }

    // Strip inherited static/prototype methods to simulate Chromium 108.
    void Object.defineProperty(MockPromise, 'withResolvers', { value: undefined, configurable: true, writable: true })
    void Object.defineProperty(MockPromise, 'try', { value: undefined, configurable: true, writable: true })
    Object.defineProperty(MockArray.prototype, 'toSorted', { value: undefined, configurable: true, writable: true })
    Object.defineProperty(MockArray.prototype, 'toReversed', { value: undefined, configurable: true, writable: true })
    Object.defineProperty(MockArray.prototype, 'toSpliced', { value: undefined, configurable: true, writable: true })
    Object.defineProperty(MockArray.prototype, 'with', { value: undefined, configurable: true, writable: true })
    Object.defineProperty(MockURL, 'canParse', { value: undefined, configurable: true, writable: true })
    Object.defineProperty(MockURL, 'parse', { value: undefined, configurable: true, writable: true })
    Object.defineProperty(MockObject, 'groupBy', { value: undefined, configurable: true, writable: true })
    Object.defineProperty(MockMap, 'groupBy', { value: undefined, configurable: true, writable: true })
    Object.defineProperty(MockMap.prototype, 'getOrInsert', { value: undefined, configurable: true, writable: true })
    Object.defineProperty(MockMap.prototype, 'getOrInsertComputed', { value: undefined, configurable: true, writable: true })
    Object.defineProperty(MockUint8Array, 'fromBase64', { value: undefined, configurable: true, writable: true })
    Object.defineProperty(MockUint8Array.prototype, 'toBase64', { value: undefined, configurable: true, writable: true })
    Object.defineProperty(MockUint8Array.prototype, 'toHex', { value: undefined, configurable: true, writable: true })
    Object.defineProperty(MockRegExp, 'escape', { value: undefined, configurable: true, writable: true })
    Object.defineProperty(MockArrayBuffer.prototype, 'transfer', { value: undefined, configurable: true, writable: true })
    Object.defineProperty(MockArrayBuffer.prototype, 'transferToFixedLength', { value: undefined, configurable: true, writable: true })
    Object.defineProperty(MockSet.prototype, 'intersection', { value: undefined, configurable: true, writable: true })

    const target: Chromium108GlobalTarget = {
      Promise: MockPromise,
      Array: MockArray,
      AbortSignal: MockAbortSignal,
      AbortController,
      URL: MockURL,
      Object: MockObject,
      Map: MockMap,
      Math: mockMath,
      Uint8Array: MockUint8Array,
      RegExp: MockRegExp,
      ArrayBuffer: MockArrayBuffer,
      Set: MockSet,
      Iterator: mockIteratorCtor,
    }

    installChromium108Polyfills(target)

    // Promise.withResolvers & Promise.try
    const deferred = target.Promise!.withResolvers!<number>()
    deferred.resolve(42)
    await expect(deferred.promise).resolves.toBe(42)

    const failed = target.Promise!.withResolvers!<number>()
    failed.reject(new Error('boom'))
    await expect(failed.promise).rejects.toThrow('boom')

    await expect(target.Promise!.try!((a: number, b: number) => a + b, 3, 4)).resolves.toBe(7)
    await expect(target.Promise!.try!(() => { throw new Error('sync-boom') })).rejects.toThrow('sync-boom')

    // Array.prototype.toSorted / toReversed / toSpliced / with
    const nums = new MockArray(3, 1, 2)
    const toSorted = target.Array!.prototype.toSorted!
    expect(toSorted.call(nums, (a, b) => Number(a) - Number(b))).toEqual([1, 2, 3])
    expect([...nums]).toEqual([3, 1, 2])
    expect(target.Array!.prototype.toReversed!.call(nums)).toEqual([2, 1, 3])
    expect(target.Array!.prototype.toSpliced!.call(nums, 1, 1, 9, 8)).toEqual([3, 9, 8, 2])
    expect(target.Array!.prototype.with!.call(nums, -1, 99)).toEqual([3, 1, 99])
    expect(() => target.Array!.prototype.with!.call(nums, 10, 0)).toThrow(RangeError)

    // AbortSignal.any (immediate abort, multi-signal abort, listener cleanup)
    const c1 = new AbortController()
    const c2 = new AbortController()
    const combined = target.AbortSignal!.any!([c1.signal, c2.signal])
    expect(combined.aborted).toBe(false)
    c2.abort('cancelled')
    expect(combined.aborted).toBe(true)
    expect(combined.reason).toBe('cancelled')

    const alreadyAborted = target.AbortSignal!.any!([c2.signal, c1.signal])
    expect(alreadyAborted.aborted).toBe(true)
    expect(alreadyAborted.reason).toBe('cancelled')

    // AbortSignal.timeout
    expect(typeof target.AbortSignal!.timeout).toBe('function')
    const timedOut = target.AbortSignal!.timeout!(10)
    await new Promise<void>((resolve) => {
      if (timedOut.aborted) { resolve(); return }
      timedOut.addEventListener('abort', () => { resolve() }, { once: true })
    })
    expect(timedOut.aborted).toBe(true)

    // URL.canParse & URL.parse
    expect(target.URL!.canParse!('https://example.com/a')).toBe(true)
    expect(target.URL!.canParse!('/rel', 'https://example.com')).toBe(true)
    expect(target.URL!.canParse!('not a url')).toBe(false)
    expect(target.URL!.parse!('/rel', 'https://example.com')?.href).toBe('https://example.com/rel')
    expect(target.URL!.parse!('not a url')).toBeNull()

    // Object.groupBy / Map.groupBy / Map.prototype.getOrInsert*
    const groupedObj = target.Object!.groupBy!(['aa', 'b', 'cc'], s => s.length)
    expect(groupedObj).toEqual({ 2: ['aa', 'cc'], 1: ['b'] })
    const groupedMap = target.Map!.groupBy!(['aa', 'b', 'cc'], s => s.length)
    expect(groupedMap.get(2)).toEqual(['aa', 'cc'])
    expect(groupedMap.get(1)).toEqual(['b'])

    const cache = new MockMap<string, number>()
    expect(target.Map!.prototype.getOrInsert!.call(cache, 'a', 10)).toBe(10)
    expect(target.Map!.prototype.getOrInsert!.call(cache, 'a', 99)).toBe(10)
    let calls = 0
    expect(target.Map!.prototype.getOrInsertComputed!.call(cache, 'b', () => ++calls)).toBe(1)
    expect(target.Map!.prototype.getOrInsertComputed!.call(cache, 'b', () => ++calls)).toBe(1)
    expect(calls).toBe(1)

    // Math.sumPrecise
    expect(target.Math!.sumPrecise!([1e20, 0.1, -1e20])).toBe(0.1)
    expect(Object.is(target.Math!.sumPrecise!([]), -0)).toBe(true)
    expect(Number.isNaN(target.Math!.sumPrecise!([Infinity, -Infinity]))).toBe(true)

    // Uint8Array base64 & hex
    const bytes = target.Uint8Array!.fromBase64!('SGVsbG8=')
    expect(Array.from(bytes)).toEqual([72, 101, 108, 108, 111])
    expect(target.Uint8Array!.prototype.toBase64!.call(bytes)).toBe('SGVsbG8=')
    expect(target.Uint8Array!.prototype.toHex!.call(bytes)).toBe('48656c6c6f')

    // RegExp.escape
    const escaped = target.RegExp!.escape!('a.b+c?(d)')
    expect(new RegExp(`^${escaped}$`).test('a.b+c?(d)')).toBe(true)
    expect(new RegExp(`^${escaped}$`).test('axb+c?(d)')).toBe(false)

    // ArrayBuffer.prototype.transfer & transferToFixedLength
    const rawBuf = new MockArrayBuffer(4)
    new Uint8Array(rawBuf).set([1, 2, 3, 4])
    const grown = target.ArrayBuffer!.prototype.transfer!.call(rawBuf, 6)
    expect(Array.from(new Uint8Array(grown))).toEqual([1, 2, 3, 4, 0, 0])
    const shrunk = target.ArrayBuffer!.prototype.transferToFixedLength!.call(rawBuf, 2)
    expect(Array.from(new Uint8Array(shrunk))).toEqual([1, 2])

    // Set.prototype.intersection
    const setA = new MockSet([1, 2, 3, 4])
    const setB = new Set([2, 4, 6])
    expect([...target.Set!.prototype.intersection!.call(setA, setB)]).toEqual([2, 4])

    // Iterator.from & Iterator.prototype helpers
    const iter = target.Iterator!.from!([1, 2, 3, 4, 5])
    const filtered = target.Iterator!.prototype.filter!.call(iter, x => Number(x) % 2 === 1)
    const mapped = target.Iterator!.prototype.map!.call(filtered, x => Number(x) * 10)
    expect(target.Iterator!.prototype.toArray!.call(mapped)).toEqual([10, 30, 50])
    expect(target.Iterator!.prototype.toArray!.call(
      target.Iterator!.prototype.take!.call(target.Iterator!.prototype.drop!.call([1, 2, 3, 4][Symbol.iterator](), 1), 2),
    )).toEqual([2, 3])
    expect(target.Iterator!.prototype.reduce!.call([1, 2, 3][Symbol.iterator](), (acc, x) => Number(acc) + Number(x), 10)).toBe(16)
    expect(target.Iterator!.prototype.find!.call([1, 4, 7][Symbol.iterator](), x => Number(x) > 3)).toBe(4)
    expect(target.Iterator!.prototype.some!.call([1, 2, 3][Symbol.iterator](), x => Number(x) === 2)).toBe(true)
    expect(target.Iterator!.prototype.every!.call([2, 4, 6][Symbol.iterator](), x => Number(x) % 2 === 0)).toBe(true)
    expect(target.Iterator!.prototype.toArray!.call(
      target.Iterator!.prototype.flatMap!.call([1, 2][Symbol.iterator](), x => [Number(x), Number(x) * 10]),
    )).toEqual([1, 10, 2, 20])

    // Live derived signal still propagates abort even when sibling short-lived signals exist.
    const longLived = new AbortController()
    const liveDerived = target.AbortSignal!.any!([longLived.signal, new AbortController().signal])
    for (let i = 0; i < 10; i++) {
      void target.AbortSignal!.any!([longLived.signal, new AbortController().signal])
    }
    let receivedAbort = false
    liveDerived.addEventListener('abort', () => { receivedAbort = true })
    longLived.abort('live-cancel')
    expect(liveDerived.aborted).toBe(true)
    expect(liveDerived.reason).toBe('live-cancel')
    expect(receivedAbort).toBe(true)
  })

  it('keeps existing native implementations untouched', () => {
    const sentinel = (): boolean => true
    class PreservedURL extends URL {
      static override canParse = sentinel
    }
    const target: Chromium108GlobalTarget = {
      URL: PreservedURL,
    }
    installChromium108Polyfills(target)
    expect(target.URL?.canParse).toBe(sentinel)
  })
})

describe('Chromium 108 entry & source gates', () => {
  it('loads chromium108-polyfills.ts as the first import in web entrypoints', async () => {
    for (const rel of ['src/main.ts', 'src/preview.ts']) {
      const content = await readFile(join(WEB_ROOT, rel), 'utf8')
      const firstImport = content.split('\n').find(line => line.trim().startsWith('import '))
      expect(firstImport, `${rel} must import chromium108-polyfills.ts first`).toBe("import './chromium108-polyfills.ts'")
    }
  })

  it('does not call Promise.withResolvers() in synchronous inline HTML boot scripts', async () => {
    const bootScriptFiles = [
      join(REPO_ROOT, 'apps', 'desktop', 'src', 'web-document.ts'),
      join(REPO_ROOT, 'packages', 'host', 'webserver', 'src', 'injections.ts'),
    ]
    for (const file of bootScriptFiles) {
      const content = await readFile(file, 'utf8')
      const inlineScripts = [...content.matchAll(/<script[^>]*>[\s\S]*?<\/script>/gi)].map(m => m[0])
      expect(inlineScripts.length, `${file} should contain inline boot script`).toBeGreaterThan(0)
      for (const script of inlineScripts) {
        expect(script, `${file} inline <script> runs before module polyfills`).not.toContain('Promise.withResolvers')
      }
    }
  })

  it('has no unreplaced Chrome 110+ immutable array methods in frontend and client-inlined source trees', { timeout: 60_000 }, async () => {
    const files = [
      ...await walkFiles(join(WEB_ROOT, 'src'), file => /\.(?:ts|tsx)$/.test(file)),
      ...await walkFiles(CLIENT_PACKAGES_ROOT, file => /[/\\]src[/\\].*\.(?:ts|tsx)$/.test(file)),
      ...await walkFiles(EXPERIMENTAL_PACKAGES_ROOT, file => /[/\\]src[/\\](?:client|worker)[/\\].*\.(?:ts|tsx)$/.test(file)),
      ...await walkFiles(COMPUTER_USE_PACKAGES_ROOT, file => /[/\\]src[/\\](?:client|worker)[/\\].*\.(?:ts|tsx)$/.test(file)),
      ...await walkFiles(EXTENSIONS_PACKAGES_ROOT, file => /[/\\]src[/\\](?:client|worker)[/\\].*\.(?:ts|tsx)$/.test(file)),
      ...await walkFiles(UTIL_TIME_SRC, file => /\.(?:ts|tsx)$/.test(file)),
    ]
    const forbidden = /\.(?:toSorted|toReversed|toSpliced)\(|\.\s*with\(\s*[^,)]+\s*,|\b(?:Object|Map)\.groupBy\(/
    const violations: string[] = []
    for (const file of files) {
      if (file.endsWith('chromium108-polyfills.ts')) continue
      const text = await readFile(file, 'utf8')
      if (forbidden.test(text)) violations.push(file)
    }
    expect(violations).toEqual([])
  })

  it('guards literal, nested, and bg-base color-mix/light-dark through lightningcss targeting Chromium 108 without emitting undefined --lightningcss vars', () => {
    const input = [
      '.banner { color: light-dark(#dc2626, #ff4d4f); }',
      '.updateBanner { background-color: light-dark(color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, transparent), color-mix(in srgb, var(--dsw-alias-brand-primary) 16%, transparent)); }',
      '.dropZone { background: color-mix(in srgb, var(--dsw-alias-bg-base) 72%, transparent); }',
    ].join('\n')
    const prepared = addChromium108CssFallbacks(input)
    const compiled = lightningTransform({
      filename: 'chromium108-pipeline-check.css',
      code: Buffer.from(prepared),
      minify: true,
      targets: CHROMIUM_108_LIGHTNINGCSS_TARGETS,
    }).code.toString()

    expect(compiled).not.toContain('--lightningcss-light')
    expect(compiled).not.toContain('--lightningcss-dark')
    expect(compiled).toContain('@supports (color:light-dark(white, black)){.banner{color:light-dark(#dc2626,#ff4d4f)}}')
    expect(compiled).toContain('var(--dsw-alias-bg-mask-drop)')
    expect(findUnprotectedModernColorDeclarations(compiled)).toEqual([])
  })
})

/**
 * Detect lightningcss space-toggle variables (`var(--lightningcss-light,...)` /
 * `var(--lightningcss-dark,...)`) referenced in a stylesheet that never defines
 * them. Without a local `color-scheme` declaration in the same compiled sheet,
 * those variables are undefined at runtime and force IACVT fallback to inherited/initial.
 */
function findUndefinedLightningCssVars(css: string): string[] {
  const usesLight = /var\(\s*--lightningcss-light\b/i.test(css)
  const usesDark = /var\(\s*--lightningcss-dark\b/i.test(css)
  if (!usesLight && !usesDark) return []
  const definesLight = /--lightningcss-light\s*:/i.test(css)
  const definesDark = /--lightningcss-dark\s*:/i.test(css)
  const problems: string[] = []
  if (usesLight && !definesLight) problems.push('uses var(--lightningcss-light) without defining --lightningcss-light')
  if (usesDark && !definesDark) problems.push('uses var(--lightningcss-dark) without defining --lightningcss-dark')
  return problems
}

/** Extract inlined CSS strings from built tsdown client bundles (both legacy string literals and current template factories). */
function extractInlinedPluginCss(code: string): string[] {
  const sheets: string[] = []
  for (const match of code.matchAll(/const css = ("(?:\\.|[^"\\])*");/g)) {
    const literal = match[1]
    if (literal !== undefined) sheets.push(JSON.parse(literal) as string)
  }
  for (const match of code.matchAll(/text\s*:\s*(?:context|\w+)\s*=>\s*`((?:\\.|[^`\\])*)`/g)) {
    const raw = match[1]
    if (raw !== undefined) {
      sheets.push(raw.replace(/\\`/g, '`').replace(/\\\$/g, '$').replace(/\\\\/g, '\\'))
    }
  }
  return sheets
}

const REQUIRE_RELEASE_FIXTURES = process.env['DSH_REQUIRE_RELEASE_FIXTURES'] === '1'
const HAS_WEB_DIST = existsSync(DIST_ASSETS_DIR)
const EXPLICIT_SKIP_WEB_DIST = !REQUIRE_RELEASE_FIXTURES && process.env['DSH_SKIP_WEB_DIST_GATES'] === '1'
const SKIP_WEB_DIST_GATES = EXPLICIT_SKIP_WEB_DIST || (!REQUIRE_RELEASE_FIXTURES && !HAS_WEB_DIST)

describe.skipIf(SKIP_WEB_DIST_GATES)('Chromium 108 built artifact gates', () => {
  it('verifies built apps/web/dist assets contain polyfills and zero unprotected color-mix()/light-dark()', async () => {
    expect(
      existsSync(DIST_ASSETS_DIR),
      `${DIST_ASSETS_DIR} must exist (set DSH_REQUIRE_RELEASE_FIXTURES=1 to require built artifacts, or DSH_SKIP_WEB_DIST_GATES=1 to skip explicitly)`,
    ).toBe(true)
    const assets = await readdir(DIST_ASSETS_DIR)
    const cssAssets = assets.filter(name => name.endsWith('.css'))
    expect(cssAssets.length).toBeGreaterThan(0)

    for (const fileName of cssAssets) {
      const css = await readFile(join(DIST_ASSETS_DIR, fileName), 'utf8')
      const unprotected = findUnprotectedModernColorDeclarations(css)
      expect(unprotected, `dist/assets/${fileName} has unprotected modern color functions`).toEqual([])
      expect(
        findUndefinedLightningCssVars(css),
        `dist/assets/${fileName} references undefined lightningcss light/dark variables`,
      ).toEqual([])
    }

    const indexJs = assets.find(name => /^index-.*\.js$/.test(name))
    expect(indexJs).toBeDefined()
    const js = await readFile(join(DIST_ASSETS_DIR, indexJs!), 'utf8')
    const polyfillChunk = assets.find(name => /^chromium108-polyfills-.*\.js$/.test(name))
    if (polyfillChunk !== undefined) {
      expect(js).toContain(`import"./${polyfillChunk}"`)
      const polyfillCode = await readFile(join(DIST_ASSETS_DIR, polyfillChunk), 'utf8')
      expect(polyfillCode).toContain('withResolvers')
      expect(polyfillCode).toContain('canParse')
      expect(polyfillCode).toContain('toSorted')
      expect(polyfillCode).toContain('getOrInsertComputed')
    } else {
      expect(js, 'index bundle must inline Chromium 108 polyfills when no split chunk exists').toContain('withResolvers')
      expect(js).toContain('canParse')
      expect(js).toContain('toSorted')
      expect(js).toContain('getOrInsertComputed')
    }

    expect(existsSync(DIST_PREVIEW_DIR), `${DIST_PREVIEW_DIR} must exist`).toBe(true)
    const previewFiles = await readdir(DIST_PREVIEW_DIR)
    const workerJs = previewFiles.find(name => /^worker-.*\.js$/.test(name))
    expect(workerJs, `preview worker bundle must exist in ${DIST_PREVIEW_DIR}`).toBeDefined()
    const workerCode = await readFile(join(DIST_PREVIEW_DIR, workerJs!), 'utf8')
    expect(workerCode).toContain('withResolvers')
  })

  it('verifies built client.pdf.js prepends installChromium108Polyfills to its inlined PDF.js 6 worker', async () => {
    expect(existsSync(PDF_CLIENT_BUNDLE_PATH), `${PDF_CLIENT_BUNDLE_PATH} should be built`).toBe(true)
    const pdfBundle = await readFile(PDF_CLIENT_BUNDLE_PATH, 'utf8')
    const workerStartMatch = /\b(?:var|const|let)\s+[\w$]+\s*=\s*['"`](var\s+dshChromium108Polyfills\s*=)/.exec(pdfBundle)
    expect(
      workerStartMatch,
      'client.pdf.js inlined PDF.js 6 worker literal must start with dshChromium108Polyfills',
    ).not.toBeNull()
    const polyfillHeader = workerStartMatch?.[1]
    if (workerStartMatch === null || polyfillHeader === undefined) return
    const workerLiteralStart = workerStartMatch.index + workerStartMatch[0].length - polyfillHeader.length
    const polyfillIndex = pdfBundle.indexOf('installChromium108Polyfills', workerLiteralStart)
    expect(
      polyfillIndex,
      'client.pdf.js inlined PDF.js 6 worker must prepend installChromium108Polyfills',
    ).toBeGreaterThan(-1)
    const workerMessageHandlerIndex = pdfBundle.indexOf('WorkerMessageHandler', polyfillIndex)
    const workerMarkerIndex = pdfBundle.indexOf('globalThis.pdfjsWorker', polyfillIndex)
    expect(
      workerMessageHandlerIndex,
      'inlined PDF.js 6 worker must define WorkerMessageHandler after installChromium108Polyfills',
    ).toBeGreaterThan(polyfillIndex)
    expect(
      workerMarkerIndex,
      'inlined PDF.js 6 worker must expose globalThis.pdfjsWorker after installChromium108Polyfills',
    ).toBeGreaterThan(polyfillIndex)
    expect(
      workerMessageHandlerIndex,
      'inlined PDF.js 6 worker must define WorkerMessageHandler before globalThis.pdfjsWorker',
    ).toBeLessThan(workerMarkerIndex)
    const workerPolyfillPrefix = pdfBundle.slice(workerLiteralStart, polyfillIndex)
    expect(
      workerPolyfillPrefix.startsWith(polyfillHeader),
      'inlined PDF.js 6 worker must begin with the dshChromium108Polyfills IIFE',
    ).toBe(true)
    expect(
      workerPolyfillPrefix,
      'installChromium108Polyfills must precede WorkerMessageHandler inside the inlined PDF.js 6 worker',
    ).not.toContain('WorkerMessageHandler')
    expect(
      workerPolyfillPrefix,
      'installChromium108Polyfills must precede globalThis.pdfjsWorker inside the inlined PDF.js 6 worker',
    ).not.toContain('globalThis.pdfjsWorker')
  })

  it('verifies built client plugin bundles protect every inlined CSS color-mix()/light-dark()', async () => {
    expect(existsSync(CLIENT_PACKAGES_ROOT), `${CLIENT_PACKAGES_ROOT} must exist`).toBe(true)
    const bundleDirs = [CLIENT_PACKAGES_ROOT, EXPERIMENTAL_PACKAGES_ROOT, COMPUTER_USE_PACKAGES_ROOT, EXTENSIONS_PACKAGES_ROOT]
    const foundClientBundles: string[] = []
    const checkedBundles: string[] = []
    for (const root of bundleDirs) {
      if (!existsSync(root)) continue
      for (const pkg of await readdir(root, { withFileTypes: true })) {
        if (!pkg.isDirectory()) continue
        const libDir = join(root, pkg.name, 'lib')
        if (!existsSync(libDir)) continue
        for (const entry of await readdir(libDir)) {
          if (!/^client(?:\.[^.]+)?\.js$/.test(entry) || entry === 'client.node.js') continue
          const bundlePath = join(libDir, entry)
          foundClientBundles.push(bundlePath)
          const code = await readFile(bundlePath, 'utf8')
          const sheets = extractInlinedPluginCss(code)
          if (sheets.length === 0) continue
          checkedBundles.push(bundlePath)
          for (const css of sheets) {
            const unprotected = findUnprotectedModernColorDeclarations(css)
            expect(unprotected, `${bundlePath} has unprotected Chromium 108 CSS`).toEqual([])
            expect(
              findUndefinedLightningCssVars(css),
              `${bundlePath} references undefined lightningcss light/dark variables`,
            ).toEqual([])
          }
        }
      }
    }
    expect(foundClientBundles.length).toBeGreaterThan(0)
    expect(checkedBundles.length).toBeGreaterThan(0)
  })
})
