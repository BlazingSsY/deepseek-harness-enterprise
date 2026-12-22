/** Permanent compatibility, font, CSP, offline, and copy red-line gate for the shipped portal-static build. */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = fileURLToPath(new URL('../portal-static/', import.meta.url))
const KNOWN_TAGS = [
  'cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm', 'glyf', 'loca', 'prep', 'CFF ', 'VORG', 'EBDT',
  'EBLC', 'gasp', 'hdmx', 'kern', 'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE', 'GDEF', 'GPOS', 'GSUB', 'EBSC', 'JSTF', 'MATH',
  'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar', 'bdat', 'bloc', 'bsln', 'cvar', 'fdsc', 'feat', 'fmtx', 'fvar',
  'gvar', 'hsty', 'just', 'lcar', 'mort', 'morx', 'opbd', 'prop', 'trak', 'Zapf', 'Silf', 'Glat', 'Gloc', 'Feat', 'Sill',
]
const VARIATION_TABLES = new Set(['fvar', 'gvar', 'avar', 'cvar', 'HVAR', 'MVAR', 'VVAR', 'STAT'])

function readBase128(buf: Buffer, state: { pos: number }): number {
  let value = 0
  for (let index = 0; index < 5; index++) {
    const byte = buf[state.pos++] ?? 0
    if (index === 0 && byte === 0x80) throw new Error('UIntBase128 leading zero')
    if ((value & 0xfe000000) !== 0) throw new Error('UIntBase128 overflow')
    value = (value * 128) + (byte & 0x7f)
    if ((byte & 0x80) === 0) return value
  }
  throw new Error('UIntBase128 too long')
}

function inspectWoff2(buf: Buffer): { signature: string; tables: string[]; variable: string[] } {
  const signature = buf.toString('latin1', 0, 4)
  if (signature !== 'wOF2') return { signature, tables: [], variable: [] }
  const numTables = buf.readUInt16BE(12)
  const state = { pos: 48 }
  const tables: string[] = []
  for (let index = 0; index < numTables; index++) {
    const flags = buf[state.pos++] ?? 0
    const tableIndex = flags & 0x3f
    const version = (flags >> 6) & 0x03
    let tag: string
    if (tableIndex === 63) {
      tag = buf.toString('latin1', state.pos, state.pos + 4)
      state.pos += 4
    } else {
      tag = KNOWN_TAGS[tableIndex] ?? ''
    }
    readBase128(buf, state)
    const isGlyfLoca = tag === 'glyf' || tag === 'loca'
    if (isGlyfLoca ? version === 0 : version !== 0) readBase128(buf, state)
    tables.push(tag)
  }
  return { signature, tables, variable: tables.filter(tag => VARIATION_TABLES.has(tag)) }
}

const JS_RULES: ReadonlyArray<readonly [string, RegExp]> = [
  ['.toSorted(', /\.toSorted\(/],
  ['.toReversed(', /\.toReversed\(/],
  ['.toSpliced(', /\.toSpliced\(/],
  ['.at(', /\.at\(/],
  ['Object.hasOwn', /Object\.hasOwn\b/],
  ['structuredClone', /\bstructuredClone\b/],
  ['Promise.withResolvers', /Promise\.withResolvers\b/],
  ['URL.canParse', /URL\.canParse\b/],
  ['.findLast(', /\.findLast(?:Index)?\(/],
  ['Object.groupBy', /Object\.groupBy\b/],
  ['Map.groupBy', /Map\.groupBy\b/],
  ['.replaceAll(', /\.replaceAll\(/],
  ['Promise.any(', /Promise\.any\(/],
  ['WeakRef', /\bWeakRef\b/],
  ['logical assignment', /(?:\|\||&&|\?\?)=/],
  ['class static block', /\bstatic\s*\{/],
  ['top-level await', /^\s*await\b/m],
  ['eval (CSP)', /\beval\(/],
  ['new Function (CSP)', /\bnew Function\(/],
  ['external import()', /\bimport\s*\(\s*["'`]https?:/],
  ['fetch external', /fetch\(\s*["'`]https?:/],
]

const CSS_RULES: ReadonlyArray<readonly [string, RegExp]> = [
  [':has(', /:has\(/],
  ['color-mix(', /color-mix\(/],
  ['light-dark(', /light-dark\(/],
  ['@layer', /@layer\b/],
  ['@container', /@container\b/],
  [':is(', /:is\(/],
  [':where(', /:where\(/],
  [':focus-visible', /:focus-visible/],
  ['subgrid', /\bsubgrid\b/],
  ['dvh/svh/lvh units', /\d(?:dvh|svh|lvh)\b/],
  ['@import', /@import\b/],
  ['logical property', /(?:^|[\s;{])(?:margin|padding|border|inset)-(?:inline|block)(?:-start|-end)?\s*:/],
  ['inset shorthand', /(?:^|[\s;{])inset\s*:/],
  ['aspect-ratio', /aspect-ratio\s*:/],
  ['unquoted format(woff2)', /format\(\s*woff2/],
  ['variable font-weight range', /font-weight\s*:\s*\d+\s+\d+/],
  ['font-variation-settings', /font-variation-settings/],
  ['size-adjust', /(?:^|[\s;{])size-adjust\s*:/],
  ['ascent-override', /ascent-override/],
  ['descent-override', /descent-override/],
  ['line-gap-override', /line-gap-override/],
  ['font-palette', /font-palette/],
  ['tech()', /\btech\(/],
  ['external url()', /url\(\s*["']?\s*(?:https?:)?\/\//i],
]

const RED_LINE = /Windows\s*(?:7|10|11)\b|Win\s*7|\bSP1\b|10\s*\/\s*11|deepseek|\bDSH\b|win7/iu

describe('portal-static compatibility and release gate', () => {
  it('ships ten static WOFF2 faces with wOF2 magic and no variation tables', () => {
    const fontsDir = join(ROOT, 'fonts')
    const fonts = readdirSync(fontsDir).filter(name => name.endsWith('.woff2')).sort()
    expect(fonts).toHaveLength(10)
    for (const font of fonts) {
      const buffer = readFileSync(join(fontsDir, font))
      const info = inspectWoff2(buffer)
      expect(info.signature, font).toBe('wOF2')
      expect(info.variable, font).toEqual([])
      expect(info.tables, font).not.toContain('fvar')
      expect(info.tables, font).not.toContain('gvar')
      expect(info.tables, font).not.toContain('STAT')
    }
  })

  it('declares ten static @font-face rules with quoted format(woff2) and valid local fonts', () => {
    const css = readFileSync(join(ROOT, 'portal.css'), 'utf8')
    const faces = css.match(/@font-face\s*\{[^}]*\}/gu) ?? []
    expect(faces).toHaveLength(10)
    for (const face of faces) {
      expect(face).toMatch(/font-family\s*:\s*['"][^'"]+['"]/u)
      const weight = /font-weight\s*:\s*([^;}]+)/u.exec(face)?.[1]?.trim()
      expect(weight).toMatch(/^(?:400|500|600|700)$/u)
      expect(face).toContain("format('woff2')")
      expect(face).not.toMatch(/format\(\s*woff2|format\("woff2"\)/u)
      const url = /src\s*:\s*url\(\s*"(\/portal-assets\/fonts\/[a-z0-9-]+\.woff2)"\s*\)/u.exec(face)?.[1]
      expect(url, face.slice(0, 80)).toBeDefined()
      const filename = url!.slice('/portal-assets/fonts/'.length)
      expect(existsSync(join(ROOT, 'fonts', filename)), filename).toBe(true)
    }
    expect(css).not.toMatch(/data:font/u)
  })

  it('passes Chromium 83-92 JavaScript and CSS compatibility checks', () => {
    const js = readFileSync(join(ROOT, 'portal.js'), 'utf8')
    const css = readFileSync(join(ROOT, 'portal.css'), 'utf8')
    expect(js).toMatch(/^\s*(?:\(function|!function|var |\(\(\)=>|\(\(\) =>)/u)
    for (const [name, pattern] of JS_RULES) {
      expect(pattern.test(js), 'portal.js must not use ' + name).toBe(false)
    }
    for (const [name, pattern] of CSS_RULES) {
      expect(pattern.test(css), 'portal.css must not use ' + name).toBe(false)
    }
    for (const block of css.match(/\{[^{}]*\}/gu) ?? []) {
      if (/display\s*:\s*(?:inline-)?flex\b/u.test(block)) {
        expect(/(?:^|[\s;{])(?:row-|column-)?gap\s*:/u.test(block), 'flex gap: ' + block.slice(0, 80)).toBe(false)
      }
    }
  })

  it('keeps the HTML CSP-compatible, offline, and free of copy red-lines', () => {
    const html = readFileSync(join(ROOT, 'index.html'), 'utf8')
    const css = readFileSync(join(ROOT, 'portal.css'), 'utf8')
    const js = readFileSync(join(ROOT, 'portal.js'), 'utf8')
    expect(html).toContain('<script defer src="/portal-assets/portal.js"></script>')
    expect(html).toContain('<link rel="stylesheet" href="/portal-assets/portal.css">')
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>\s*\S/iu)
    expect(html).not.toMatch(/<style\b/iu)
    expect(html).not.toMatch(/<script[^>]*type=["']module["']/iu)
    expect(html).not.toMatch(/\son[a-z]+\s*=\s*["']/iu)
    expect(html).not.toMatch(/\sstyle\s*=\s*["']/iu)
    expect(html).not.toMatch(/(?:src|href)\s*=\s*["']\s*(?:https?:)?\/\//iu)
    expect(existsSync(join(ROOT, 'logos', 'avic-logo.png'))).toBe(true)
    for (const text of [html, css, js]) {
      expect(text).not.toMatch(RED_LINE)
      expect(text).not.toContain('suny288@avic.com')
      expect(text).not.toMatch(/mailto:/iu)
    }
  })
})
