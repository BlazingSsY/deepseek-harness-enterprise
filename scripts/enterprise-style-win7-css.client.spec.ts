/**
 * Static Win7/Chromium-109 CSS compatibility gate for real built vendor files.
 *
 * Reads `vendor/enterprise-style/lib/` directly from disk (never imports or
 * stubs the client bundle) and checks three invariants:
 * 1. Zero CSS custom property declarations (`--foo: ...`) containing
 *    `color-mix(...)` or `oklch(...)` sit outside an `@supports` block.
 * 2. `vendor/enterprise-style/lib/client.js` positively retains both
 *    `@supports (color: color-mix(...))` and `@supports (color: oklch(from ...))`
 *    guards wrapping modern custom properties.
 * 3. `nR()` no longer restricts its `!fS` fallback to `if (u)` with an `else`
 *    that clears `fK`, and observes `data-ds-dark-theme` attribute changes.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const VENDOR_LIB_DIR = join(REPO_ROOT, 'vendor', 'enterprise-style', 'lib')
const CLIENT_JS_PATH = join(VENDOR_LIB_DIR, 'client.js')

const MODERN_COLOR_FN_RE = /(?:^|[^a-z0-9_-])(?:color-mix|oklch)\s*\(/iu
const CUSTOM_PROP_DECL_RE = /^\s*(--[a-zA-Z0-9_-]+)\s*:([\s\S]*)$/u
const SUPPORTS_COLOR_MIX_RE = /\bcolor\s*:\s*color-mix\s*\(/iu
const SUPPORTS_OKLCH_FROM_RE = /\bcolor\s*:\s*oklch\s*\(\s*from\b/iu
const CSS_HINT_RE = /(?:color-mix\s*\(|oklch\s*\(|@supports\b|--[a-z0-9_-]+\s*:)/iu
const BG_TEXT_MARKER = 'Bg={text:['

interface ExtractedString {
  text: string
  line: number
  column: number
}

interface BlockFrame {
  kind: 'supports' | 'other'
  prelude: string
}

interface CssViolation {
  file: string
  line: number
  column: number
  property: string
  declaration: string
}

interface CssScanSummary {
  violations: CssViolation[]
  supportsBlocks: Array<{ prelude: string; hasColorMixVar: boolean; hasOklchVar: boolean }>
}

function repoRelative(file: string): string {
  return relative(REPO_ROOT, file).split(sep).join('/')
}

function collectJsFiles(dir: string): string[] {
  const out: string[] = []
  const visit = (current: string): void => {
    let entries: string[]
    try {
      entries = readdirSync(current).sort()
    } catch {
      return
    }
    for (const name of entries) {
      const full = join(current, name)
      let info
      try {
        info = statSync(full)
      } catch {
        continue
      }
      if (info.isDirectory()) visit(full)
      else if (name.endsWith('.js')) out.push(full)
    }
  }
  visit(dir)
  return out
}

function lineColAt(source: string, offset: number): { line: number; column: number } {
  let line = 1
  let lastNewline = -1
  for (let i = 0; i < offset && i < source.length; i += 1) {
    if (source[i] === '\n') {
      line += 1
      lastNewline = i
    }
  }
  return { line, column: offset - lastNewline }
}

/** Heuristic: whether a `/` at the current position starts a JS regex literal. */
function canStartRegex(prevToken: string): boolean {
  if (prevToken === '') return true
  if (/^[=(,[!&|?:;{}\n+\-*%<>~^]$/u.test(prevToken)) return true
  return /^(?:return|case|throw|delete|void|typeof|yield|await|in|of|new|else|do)$/u.test(prevToken)
}

function skipLineComment(source: string, start: number): number {
  let idx = start + 2
  while (idx < source.length && source[idx] !== '\n') idx += 1
  return idx
}

function skipBlockComment(source: string, start: number): number {
  let idx = start + 2
  while (idx < source.length && !(source[idx] === '*' && source[idx + 1] === '/')) idx += 1
  return Math.min(source.length, idx + 2)
}

function stitchBgTextParts(parts: readonly string[]): string {
  return parts
    .map((part, idx) => (idx === 0 ? part : `.__dsh_rule_${String(idx - 1)}__${part}`))
    .join('')
}

function decodeEscapeChar(next: string, keepLineContinuation: boolean): string {
  if (next === 'n') return '\n'
  if (next === 'r') return '\r'
  if (next === 't') return '\t'
  if (keepLineContinuation && next === '\n') return '\n'
  return next
}

interface BgTextArrayResult {
  arrayStart: number
  arrayEnd: number
  fragment: ExtractedString
}

/**
 * Parse `Bg={text:[...]}` string-literal stylesheet array and stitch its parts
 * using placeholder selectors matching runtime insertion order.
 */
function extractBgTextArray(source: string): BgTextArrayResult | undefined {
  const markerIdx = source.indexOf(BG_TEXT_MARKER)
  if (markerIdx === -1) return undefined
  const arrayStart = markerIdx + BG_TEXT_MARKER.length - 1
  const parts: string[] = []
  let i = arrayStart + 1

  while (i < source.length) {
    const ch = source[i]
    if (ch === ',' || ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t') {
      i += 1
      continue
    }
    if (ch === ']') {
      const pos = lineColAt(source, arrayStart)
      return {
        arrayStart,
        arrayEnd: i,
        fragment: { text: stitchBgTextParts(parts), line: pos.line, column: pos.column },
      }
    }
    if (ch !== "'" && ch !== '"' && ch !== '`') return undefined
    const quote = ch
    i += 1
    let text = ''
    while (i < source.length) {
      const cur = source[i]
      if (cur === '\\') {
        text += decodeEscapeChar(source[i + 1] ?? '', quote !== '`')
        i += 2
        continue
      }
      if (quote === '`' && cur === '$' && source[i + 1] === '{') return undefined
      if (cur === quote) {
        i += 1
        break
      }
      text += cur ?? ''
      i += 1
    }
    parts.push(text)
  }
  return undefined
}

const extractedStringsCache = new Map<string, { source: string; strings: ExtractedString[] }>()

function getExtractedJsStrings(cacheKey: string, source: string): ExtractedString[] {
  const cached = extractedStringsCache.get(cacheKey)
  if (cached !== undefined && cached.source === source) return cached.strings
  const strings = extractJsStrings(source)
  extractedStringsCache.set(cacheKey, { source, strings })
  return strings
}

/**
 * Extract string and template literal contents from JS source while skipping
 * comments and regex literals. Template interpolations are replaced with a
 * neutral placeholder so CSS structure stays intact.
 */
function extractJsStrings(source: string): ExtractedString[] {
  const results: ExtractedString[] = []
  const bgArray = extractBgTextArray(source)
  if (bgArray !== undefined) results.push(bgArray.fragment)

  let i = 0
  let line = 1
  let lastNewline = -1
  let prevToken = ''

  const advanceTo = (next: number): void => {
    const end = Math.min(source.length, next)
    for (let k = i; k < end; k += 1) {
      if (source[k] === '\n') {
        line += 1
        lastNewline = k
      }
    }
    i = end
  }

  const currentPos = (): { line: number; column: number } => ({
    line,
    column: i - lastNewline,
  })

  const skipRegex = (): void => {
    i += 1
    let inCharClass = false
    while (i < source.length) {
      const ch = source[i]
      if (ch === '\\') {
        advanceTo(i + 2)
        continue
      }
      if (ch === '\n') break
      if (ch === '[') inCharClass = true
      else if (ch === ']') inCharClass = false
      else if (ch === '/' && !inCharClass) {
        i += 1
        while (i < source.length && /[a-z]/iu.test(source[i] ?? '')) i += 1
        break
      }
      i += 1
    }
    prevToken = ')'
  }

  const readQuotedString = (quote: "'" | '"'): ExtractedString => {
    const pos = currentPos()
    i += 1
    let text = ''
    while (i < source.length) {
      const ch = source[i]
      if (ch === '\\') {
        const next = source[i + 1] ?? ''
        if (next === '\n') {
          line += 1
          lastNewline = i + 1
        }
        text += decodeEscapeChar(next, true)
        i += 2
        continue
      }
      if (ch === quote) {
        i += 1
        break
      }
      if (ch === '\n') {
        line += 1
        lastNewline = i
      }
      text += ch ?? ''
      i += 1
    }
    prevToken = 'STR'
    return { text, line: pos.line, column: pos.column }
  }

  const skipExpression = (): void => {
    let depth = 1
    while (i < source.length && depth > 0) {
      const ch = source[i]
      if (ch === '/' && source[i + 1] === '/') {
        i = skipLineComment(source, i)
        continue
      }
      if (ch === '/' && source[i + 1] === '*') {
        advanceTo(skipBlockComment(source, i))
        continue
      }
      if (ch === "'" || ch === '"') {
        readQuotedString(ch)
        continue
      }
      if (ch === '`') {
        const nested = readTemplateLiteral()
        if (CSS_HINT_RE.test(nested.text)) results.push(nested)
        continue
      }
      if (ch === '/' && canStartRegex(prevToken)) {
        skipRegex()
        continue
      }
      if (ch === '{') {
        depth += 1
        prevToken = '{'
        i += 1
        continue
      }
      if (ch === '}') {
        depth -= 1
        prevToken = '}'
        i += 1
        continue
      }
      if (ch !== undefined && /[a-zA-Z0-9_$]/u.test(ch)) {
        let word = ''
        while (i < source.length && /[a-zA-Z0-9_$]/u.test(source[i] ?? '')) {
          word += source[i] ?? ''
          i += 1
        }
        prevToken = word
        continue
      }
      if (ch === '\n') {
        line += 1
        lastNewline = i
      } else if (ch !== undefined && !/\s/u.test(ch)) {
        prevToken = ch
      }
      i += 1
    }
  }

  const readTemplateLiteral = (): ExtractedString => {
    const pos = currentPos()
    i += 1
    let text = ''
    while (i < source.length) {
      const ch = source[i]
      if (ch === '\\') {
        const next = source[i + 1] ?? ''
        if (next === '\n') {
          line += 1
          lastNewline = i + 1
        }
        text += decodeEscapeChar(next, false)
        i += 2
        continue
      }
      if (ch === '`') {
        i += 1
        break
      }
      if (ch === '$' && source[i + 1] === '{') {
        i += 2
        prevToken = '{'
        skipExpression()
        text += '__EXPR__'
        continue
      }
      if (ch === '\n') {
        line += 1
        lastNewline = i
      }
      text += ch ?? ''
      i += 1
    }
    prevToken = 'STR'
    return { text, line: pos.line, column: pos.column }
  }

  while (i < source.length) {
    if (bgArray !== undefined && i === bgArray.arrayStart) {
      advanceTo(bgArray.arrayEnd + 1)
      prevToken = ']'
      continue
    }
    const ch = source[i]
    if (ch === '/' && source[i + 1] === '/') {
      i = skipLineComment(source, i)
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      advanceTo(skipBlockComment(source, i))
      continue
    }
    if (ch === "'" || ch === '"') {
      const extracted = readQuotedString(ch)
      if (CSS_HINT_RE.test(extracted.text)) results.push(extracted)
      continue
    }
    if (ch === '`') {
      const extracted = readTemplateLiteral()
      if (CSS_HINT_RE.test(extracted.text)) results.push(extracted)
      continue
    }
    if (ch === '/' && canStartRegex(prevToken)) {
      skipRegex()
      continue
    }
    if (ch !== undefined && /[a-zA-Z0-9_$]/u.test(ch)) {
      let word = ''
      while (i < source.length && /[a-zA-Z0-9_$]/u.test(source[i] ?? '')) {
        word += source[i] ?? ''
        i += 1
      }
      prevToken = word
      continue
    }
    if (ch === '\n') {
      line += 1
      lastNewline = i
    } else if (ch !== undefined && !/\s/u.test(ch)) {
      prevToken = ch
    }
    i += 1
  }

  return results
}

/**
 * Parse a CSS stylesheet or declaration fragment tracking comments, strings,
 * parentheses, and nested `@supports`/rule blocks.
 */
function scanCssFragment(file: string, fragment: ExtractedString): CssScanSummary {
  const css = fragment.text
  const violations: CssViolation[] = []
  const supportsBlocks: CssScanSummary['supportsBlocks'] = []
  const stack: BlockFrame[] = []
  let supportsDepth = 0
  let parenDepth = 0
  let buffer = ''
  let bufferStart = 0
  let i = 0

  const openSupportsEntries: Array<{ prelude: string; hasColorMixVar: boolean; hasOklchVar: boolean }> = []

  const flushDeclaration = (): void => {
    const raw = buffer.trim()
    const offset = bufferStart
    buffer = ''
    if (raw === '') return
    const match = CUSTOM_PROP_DECL_RE.exec(raw)
    if (match === null) return
    const prop = match[1] ?? ''
    const value = match[2] ?? ''
    const hasColorMix = /(?:^|[^a-z0-9_-])color-mix\s*\(/iu.test(value)
    const hasOklch = /(?:^|[^a-z0-9_-])oklch\s*\(/iu.test(value)
    if (!hasColorMix && !hasOklch) return
    if (supportsDepth > 0) {
      for (const entry of openSupportsEntries) {
        if (hasColorMix) entry.hasColorMixVar = true
        if (hasOklch) entry.hasOklchVar = true
      }
      return
    }
    const rel = lineColAt(css, offset)
    violations.push({
      file,
      line: fragment.line + rel.line - 1,
      column: rel.line === 1 ? fragment.column + rel.column - 1 : rel.column,
      property: prop,
      declaration: raw.slice(0, 160),
    })
  }

  while (i < css.length) {
    const ch = css[i]
    if (ch === '/' && css[i + 1] === '*') {
      i = skipBlockComment(css, i)
      continue
    }
    if (ch === "'" || ch === '"') {
      const quote = ch
      if (buffer === '') bufferStart = i
      buffer += ch
      i += 1
      while (i < css.length) {
        const inner = css[i] ?? ''
        buffer += inner
        i += 1
        if (inner === '\\') {
          if (i < css.length) {
            buffer += css[i] ?? ''
            i += 1
          }
          continue
        }
        if (inner === quote) break
      }
      continue
    }
    if (parenDepth === 0 && ch === '{') {
      const prelude = buffer.trim()
      buffer = ''
      const isSupports = /^@supports\b/iu.test(prelude)
      if (isSupports) {
        const entry = { prelude, hasColorMixVar: false, hasOklchVar: false }
        supportsBlocks.push(entry)
        openSupportsEntries.push(entry)
        supportsDepth += 1
        stack.push({ kind: 'supports', prelude })
      } else {
        stack.push({ kind: 'other', prelude })
      }
      i += 1
      continue
    }
    if (parenDepth === 0 && ch === '}') {
      flushDeclaration()
      const popped = stack.pop()
      if (popped?.kind === 'supports') {
        supportsDepth = Math.max(0, supportsDepth - 1)
        openSupportsEntries.pop()
      }
      i += 1
      continue
    }
    if (parenDepth === 0 && ch === ';') {
      flushDeclaration()
      i += 1
      continue
    }
    if (ch === '(') parenDepth += 1
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1
    if (buffer === '') bufferStart = i
    buffer += ch ?? ''
    i += 1
  }
  flushDeclaration()
  return { violations, supportsBlocks }
}

/** Extract the balanced body of `function nR() { ... }` from JS source. */
function extractFunctionBody(source: string, name: string): string | undefined {
  const signature = `function ${name}()`
  const start = source.indexOf(signature)
  if (start === -1) return undefined
  const openBrace = source.indexOf('{', start + signature.length)
  if (openBrace === -1) return undefined
  let depth = 0
  let i = openBrace
  let prevToken = ''

  const skipQuoted = (quote: string): void => {
    i += 1
    while (i < source.length) {
      if (source[i] === '\\') {
        i += 2
        continue
      }
      if (source[i] === quote) {
        i += 1
        break
      }
      i += 1
    }
    prevToken = 'STR'
  }

  while (i < source.length) {
    const ch = source[i]
    if (ch === '/' && source[i + 1] === '/') {
      i = skipLineComment(source, i)
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      i = skipBlockComment(source, i)
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      skipQuoted(ch)
      continue
    }
    if (ch === '/' && canStartRegex(prevToken)) {
      i += 1
      let inClass = false
      while (i < source.length) {
        if (source[i] === '\\') {
          i += 2
          continue
        }
        if (source[i] === '[') inClass = true
        else if (source[i] === ']') inClass = false
        else if (source[i] === '/' && !inClass) {
          i += 1
          break
        }
        i += 1
      }
      prevToken = ')'
      continue
    }
    if (ch === '{') {
      depth += 1
      prevToken = '{'
      i += 1
      continue
    }
    if (ch === '}') {
      depth -= 1
      if (depth === 0) return source.slice(openBrace, i + 1)
      prevToken = '}'
      i += 1
      continue
    }
    if (ch !== undefined && !/\s/u.test(ch)) prevToken = ch
    i += 1
  }
  return undefined
}

function formatViolation(v: CssViolation): string {
  return `${v.file}:${String(v.line)}:${String(v.column)}: ${v.property} outside @supports: ${v.declaration}`
}

function isModernCustomPropString(text: string): boolean {
  return text.includes('--') && MODERN_COLOR_FN_RE.test(text)
}

describe('enterprise-style Win7 CSS @supports static gate', () => {
  it('parser catches unwrapped declarations and accepts @supports-guarded ones', () => {
    const bad = scanCssFragment('fixture.css', {
      text: ':root { --a: color-mix(in srgb, red 50%, blue); --b: oklch(from #fff l c h); }',
      line: 1,
      column: 1,
    })
    expect(bad.violations.map(v => v.property)).toEqual(['--a', '--b'])

    const good = scanCssFragment('fixture.css', {
      text: [
        '/* --ignored: color-mix(in srgb, red, blue); */',
        '.x { content: "--ignored: oklch(from #fff l c h)"; }',
        '@supports (color: color-mix(in srgb, red, blue)) {',
        '  @media (prefers-color-scheme: dark) { :root { --ok1: color-mix(in srgb, red, blue); } }',
        '}',
        '@supports (color: oklch(from #fff l c h)) { :root { --ok2: oklch(from #fff l c h); } }',
      ].join('\n'),
      line: 1,
      column: 1,
    })
    expect(good.violations).toEqual([])
    expect(good.supportsBlocks.some(b => SUPPORTS_COLOR_MIX_RE.test(b.prelude) && b.hasColorMixVar)).toBe(true)
    expect(good.supportsBlocks.some(b => SUPPORTS_OKLCH_FROM_RE.test(b.prelude) && b.hasOklchVar)).toBe(true)

    const bgGoodSrc = [
      'const Bg={text:[',
      '"{--dsh-claude-canvas:#ffffff;}@supports (color: color-mix(in srgb, red, blue)){",',
      '"{--dsh-claude-canvas: color-mix(in srgb, var(--dsw-alias-bg-base) 50%, transparent)}}",',
      '],rules:[]};const extra=":root{--x:red}";',
    ].join('\n')
    const bgGoodFragments = extractJsStrings(bgGoodSrc)
    expect(bgGoodFragments).toHaveLength(2)
    const stitchedOk = scanCssFragment('fixture-bg.js', bgGoodFragments[0] ?? { text: '', line: 1, column: 1 })
    expect(stitchedOk.violations).toEqual([])
    expect(stitchedOk.supportsBlocks.some(b => SUPPORTS_COLOR_MIX_RE.test(b.prelude) && b.hasColorMixVar)).toBe(true)

    const bareCanvas = scanCssFragment('fixture-bg.css', {
      text: stitchBgTextParts([
        '{--dsh-claude-canvas:#ffffff;}',
        '{--dsh-claude-canvas: color-mix(in srgb, var(--dsw-alias-bg-base) 50%, transparent)}',
      ]),
      line: 1,
      column: 1,
    })
    expect(bareCanvas.violations.map(v => v.property)).toEqual(['--dsh-claude-canvas'])
  })

  it('keeps zero unwrapped --* color-mix()/oklch() declarations across vendor/enterprise-style/lib/*.js', () => {
    const files = collectJsFiles(VENDOR_LIB_DIR)
    expect(files.length).toBeGreaterThan(0)
    const violations: CssViolation[] = []
    for (const file of files) {
      const source = readFileSync(file, 'utf8')
      const rel = repoRelative(file)
      for (const fragment of getExtractedJsStrings(file, source)) {
        if (!isModernCustomPropString(fragment.text)) continue
        const scanned = scanCssFragment(rel, fragment)
        violations.push(...scanned.violations)
      }
    }
    expect(violations, violations.map(formatViolation).join('\n')).toEqual([])
  })

  it('positively retains @supports wrappers for color-mix() and oklch(from ...) in client.js', () => {
    const source = readFileSync(CLIENT_JS_PATH, 'utf8')
    const blocks: CssScanSummary['supportsBlocks'] = []
    for (const fragment of getExtractedJsStrings(CLIENT_JS_PATH, source)) {
      if (!fragment.text.includes('@supports')) continue
      blocks.push(...scanCssFragment('vendor/enterprise-style/lib/client.js', fragment).supportsBlocks)
    }
    expect(
      blocks.some(b => SUPPORTS_COLOR_MIX_RE.test(b.prelude) && b.hasColorMixVar),
      'client.js must retain an @supports (color: color-mix(...)) block wrapping custom properties',
    ).toBe(true)
    expect(
      blocks.some(b => SUPPORTS_OKLCH_FROM_RE.test(b.prelude) && b.hasOklchVar),
      'client.js must retain an @supports (color: oklch(from ...)) block wrapping custom properties',
    ).toBe(true)
  })

  it('keeps nR() fallback independent of u (no else clearing fK) and observes data-ds-dark-theme', () => {
    const source = readFileSync(CLIENT_JS_PATH, 'utf8')
    const body = extractFunctionBody(source, 'nR')
    expect(body, 'function nR() must exist in vendor/enterprise-style/lib/client.js').toBeDefined()
    if (body === undefined) return

    const syncBody = extractFunctionBody(body, 'o')
    expect(syncBody, 'function o() must exist inside nR() in vendor/enterprise-style/lib/client.js').toBeDefined()
    if (syncBody === undefined) return

    expect(syncBody).toContain('!fS')
    expect(
      /\belse\s*\{\s*for\s*\([^)]*\bof\s+fK\s*\)/u.test(syncBody),
      'nR() sync function o() must not clear fK in an else branch under !fS when u is false',
    ).toBe(false)
    expect(
      /for\s*\([^)]*\bof\s+fK\s*\)\s*[a-zA-Z_$][\w$]*\s*\([^,]+,\s*null\s*\)/u.test(syncBody),
      'nR() sync function o() must not clear fK tone variables back to null in the !fS fallback',
    ).toBe(false)
    const observesLiteral = /data-ds-dark-theme/u.test(body)
      && /attributeFilter\s*:\s*\[[^\]]*["']data-ds-dark-theme["'][^\]]*\]/u.test(body)
    const observesAlias = /\bHt\s*=\s*["']data-ds-dark-theme["']/u.test(source)
      && /attributeFilter\s*:\s*\[[^\]]*\bHt\b[^\]]*\]/u.test(body)
    expect(
      observesLiteral || observesAlias,
      'nR() must observe data-ds-dark-theme attribute changes so Win7 fallback tracks theme switches',
    ).toBe(true)
  })
})
