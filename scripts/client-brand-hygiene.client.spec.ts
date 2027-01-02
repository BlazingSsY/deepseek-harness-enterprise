/**
 * Five-layer brand-hygiene gate for the client surface.
 *
 * Layer 1 — user-visible locale/HTML string values carry no banned brand names.
 * Layer 2 — styles and assets carry no legacy brand colors, icon packages, or
 *           legacy whale assets/markup.
 * Layer 3 — the narrow technical compatibility allowlist stays explicit and
 *           limited to package identities, legacy internal CSS variables,
 *           protocol enum values, and historical event/URL checks.
 * Layer 4 — the required neutral product identity and protected brand slots
 *           stay in place.
 * Layer 5 — real on-disk `vendor/enterprise-style/lib/*.js` and
 *           `vendor/enterprise-style/locale/*.json` files (never stubbed) carry
 *           no blacklisted copy, links, or legacy colors while positively
 *           preserving third-party model mini-icons, host contract defaults, and
 *           external media blocking in the composer Markdown preview. The default
 *           Claude/DeepSeek wordmarks stay removed without leaving a solid box.
 *
 * Every failure names `path:line` plus the offending fragment.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('..', import.meta.url))

const BRAND_RE = /\b(?:claude|anthropic|deepseek|sodium|github)\b|深度求索/iu
const PRODUCT_TITLE = '机载Harness办公助手'
const LOADING_HINT = '正在加载智能工作台组件…'
const FAILURE_TITLE = '工作台组件加载异常'

interface StringValue {
  value: string
  line: number
}

function repoPath(rootDir: string, file: string): string {
  return relative(rootDir, file).split(sep).join('/')
}

function lineOf(source: string, index: number): number {
  return source.slice(0, index).split('\n').length
}

function snippetOf(source: string, index: number): string {
  const start = source.lastIndexOf('\n', index - 1) + 1
  const end = source.indexOf('\n', index)
  return source.slice(start, end === -1 ? source.length : end).trim().slice(0, 200)
}

function readIfExists(file: string): string | undefined {
  try {
    return statSync(file).isFile() ? readFileSync(file, 'utf8') : undefined
  } catch {
    return undefined
  }
}

function children(dir: string): string[] {
  try {
    return readdirSync(dir).sort()
  } catch {
    return []
  }
}

function walk(dir: string, filter: (file: string) => boolean): string[] {
  const out: string[] = []
  const visit = (current: string): void => {
    for (const name of children(current)) {
      if (name === 'node_modules') continue
      const full = join(current, name)
      let info
      try {
        info = statSync(full)
      } catch {
        continue
      }
      if (info.isDirectory()) visit(full)
      else if (filter(full)) out.push(full)
    }
  }
  visit(dir)
  return out
}

/** Whether the string begins inside an import/export-from/module declaration line. */
function isModuleSpecifierPosition(source: string, index: number): boolean {
  const start = source.lastIndexOf('\n', index - 1) + 1
  const before = source.slice(start, index)
  return /^\s*(?:import\b|export\b[^\n]*\bfrom\b|declare\s+module\b)/u.test(before)
}

/**
 * Extract string literal values from a TypeScript locale module, skipping
 * comments, module specifiers, and object keys. This deliberately does not
 * parse code: it only needs the visible string values.
 */
function tsStringValues(source: string): StringValue[] {
  const values: StringValue[] = []
  let index = 0
  let line = 1
  while (index < source.length) {
    const char = source[index]
    if (char === '\n') {
      line += 1
      index += 1
      continue
    }
    if (char === '/' && source[index + 1] === '/') {
      while (index < source.length && source[index] !== '\n') index += 1
      continue
    }
    if (char === '/' && source[index + 1] === '*') {
      index += 2
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) {
        if (source[index] === '\n') line += 1
        index += 1
      }
      index += 2
      continue
    }
    if (char === "'" || char === '"' || char === '`') {
      const start = index
      const startLine = line
      const quote = char
      index += 1
      let value = ''
      while (index < source.length) {
        const current = source[index]
        if (current === '\\') {
          if (source[index + 1] === '\n') line += 1
          value += source[index + 1] ?? ''
          index += 2
          continue
        }
        if (current === quote) {
          index += 1
          break
        }
        if (current === '\n') line += 1
        value += current ?? ''
        index += 1
      }
      let lookahead = index
      while (lookahead < source.length && /\s/u.test(source[lookahead] ?? '')) lookahead += 1
      const isObjectKey = source[lookahead] === ':'
      if (!isObjectKey && !isModuleSpecifierPosition(source, start) && BRAND_RE.test(value)) {
        values.push({ value, line: startLine })
      }
      continue
    }
    index += 1
  }
  return values
}

/** Extract every JSON string value (never keys) with its source line. */
function jsonStringValues(source: string): StringValue[] {
  const values: StringValue[] = []
  let index = 0
  let line = 1

  const skipWhitespace = (): void => {
    while (index < source.length && /\s/u.test(source[index] ?? '')) {
      if (source[index] === '\n') line += 1
      index += 1
    }
  }

  const parseString = (): StringValue => {
    const startLine = line
    index += 1
    let out = ''
    while (index < source.length) {
      const char = source[index]
      index += 1
      if (char === '"') break
      if (char === '\\') {
        const escaped = source[index]
        index += 1
        if (escaped === 'n') out += '\n'
        else if (escaped === 'r') out += '\r'
        else if (escaped === 't') out += '\t'
        else if (escaped === 'b') out += '\b'
        else if (escaped === 'f') out += '\f'
        else if (escaped === 'u') {
          const hex = source.slice(index, index + 4)
          index += 4
          out += String.fromCharCode(Number.parseInt(hex, 16))
        } else out += escaped ?? ''
      } else {
        if (char === '\n') line += 1
        out += char ?? ''
      }
    }
    return { value: out, line: startLine }
  }

  const parseValue = (recordStrings: boolean): void => {
    skipWhitespace()
    const char = source[index]
    if (char === '"') {
      const parsed = parseString()
      if (recordStrings) values.push(parsed)
      return
    }
    if (char === '{') {
      index += 1
      skipWhitespace()
      if (source[index] === '}') {
        index += 1
        return
      }
      while (index < source.length) {
        skipWhitespace()
        if (source[index] === '"') parseString()
        skipWhitespace()
        if (source[index] === ':') index += 1
        parseValue(true)
        skipWhitespace()
        if (source[index] === ',') {
          index += 1
          continue
        }
        if (source[index] === '}') {
          index += 1
          break
        }
        break
      }
      return
    }
    if (char === '[') {
      index += 1
      skipWhitespace()
      if (source[index] === ']') {
        index += 1
        return
      }
      while (index < source.length) {
        parseValue(true)
        skipWhitespace()
        if (source[index] === ',') {
          index += 1
          continue
        }
        if (source[index] === ']') {
          index += 1
          break
        }
        break
      }
      return
    }
    while (index < source.length && !/[\s,}\]]/u.test(source[index] ?? '')) index += 1
  }

  parseValue(false)
  return values
}

/** Extract `<title>` and visible text nodes from HTML. */
function htmlTextValues(source: string): StringValue[] {
  const cleaned = source
    .replace(/<!--[\s\S]*?-->/g, match => match.replace(/[^\n]/g, ' '))
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/giu, match => match.replace(/[^\n]/g, ' '))
  const values: StringValue[] = []
  const textRe = />([^<]+)</gu
  for (let match = textRe.exec(cleaned); match !== null; match = textRe.exec(cleaned)) {
    const text = match[1]?.trim() ?? ''
    if (text !== '') {
      values.push({ value: text, line: lineOf(cleaned, match.index + 1) })
    }
  }
  return values
}

function reportValue(
  problems: string[],
  rootDir: string,
  file: string,
  source: string,
  value: StringValue,
  reason: string,
): void {
  const lineStart = source.split('\n').slice(0, Math.max(value.line - 1, 0)).join('\n').length
  const index = source.indexOf(value.value, lineStart)
  problems.push(`${repoPath(rootDir, file)}:${String(value.line)}: ${reason}: ${JSON.stringify(value.value.slice(0, 120))}${index < 0 ? '' : ` (${snippetOf(source, index)})`}`)
}

function reportMatches(
  problems: string[],
  rootDir: string,
  file: string,
  source: string,
  pattern: RegExp,
  reason: string,
): void {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
  const matcher = new RegExp(pattern.source, flags)
  for (let match = matcher.exec(source); match !== null; match = matcher.exec(source)) {
    problems.push(`${repoPath(rootDir, file)}:${String(lineOf(source, match.index))}: ${reason}: ${JSON.stringify(match[0])} (${snippetOf(source, match.index)})`)
    if (match[0].length === 0) matcher.lastIndex += 1
  }
}

/** Layer 1: user-visible locale dictionaries, JSON metadata, installer copy, HTML. */
function layer1Problems(rootDir: string): string[] {
  const problems: string[] = []
  const clientRoot = join(rootDir, 'packages/client')
  const localeTsFiles: string[] = []
  const localeJsonFiles: string[] = []
  for (const pkg of children(clientRoot)) {
    const pkgDir = join(clientRoot, pkg)
    const clientDir = join(pkgDir, 'src/client')
    for (const name of children(clientDir)) {
      if (/^locale.*\.tsx?$/u.test(name)) localeTsFiles.push(join(clientDir, name))
    }
    const localeDir = join(pkgDir, 'locale')
    for (const name of children(localeDir)) {
      if (name.endsWith('.json')) localeJsonFiles.push(join(localeDir, name))
    }
  }
  const desktopLocale = join(rootDir, 'apps/desktop/src/locale.ts')
  const installerLocales = walk(join(rootDir, 'apps/desktop/installer/locales'), file => file.endsWith('.json'))
  const webIndex = join(rootDir, 'apps/web/index.html')

  const tsFiles = [...localeTsFiles, desktopLocale].sort()
  for (const file of tsFiles) {
    const source = readIfExists(file)
    if (source === undefined) continue
    for (const value of tsStringValues(source)) {
      if (BRAND_RE.test(value.value)) {
        reportValue(problems, rootDir, file, source, value, 'Layer 1 banned brand in locale string value')
      }
    }
  }

  const jsonFiles = [...localeJsonFiles, ...installerLocales].sort()
  for (const file of jsonFiles) {
    const source = readIfExists(file)
    if (source === undefined) continue
    for (const value of jsonStringValues(source)) {
      if (BRAND_RE.test(value.value)) {
        reportValue(problems, rootDir, file, source, value, 'Layer 1 banned brand in locale JSON value')
      }
    }
  }

  const html = readIfExists(webIndex)
  if (html !== undefined) {
    for (const value of htmlTextValues(html)) {
      if (BRAND_RE.test(value.value)) {
        reportValue(problems, rootDir, webIndex, html, value, 'Layer 1 banned brand in HTML title/text')
      }
    }
  }
  return problems
}

/** Layer 2: legacy brand colors, icon package imports, and whale assets/markup. */
function layer2Problems(rootDir: string): string[] {
  const problems: string[] = []
  const clientRoot = join(rootDir, 'packages/client')
  const sourceFiles: string[] = []
  for (const pkg of children(clientRoot)) {
    const pkgDir = join(clientRoot, pkg)
    const srcDir = join(pkgDir, 'src')
    sourceFiles.push(...walk(srcDir, file => /\.(?:css|ts|tsx)$/u.test(file)))
    for (const name of children(pkgDir)) {
      if (name.endsWith('-css.ts')) sourceFiles.push(join(pkgDir, name))
    }
  }
  const rendererFiles = walk(join(rootDir, 'apps/desktop/renderer'), () => true)
  const allFiles = [...sourceFiles, ...rendererFiles].sort()
  const colorPatterns = [
    /#(?:d97757|c46343|4d6bfe)\b/giu,
    /rgb\(\s*65\s*,\s*118\s*,\s*230\s*\)/giu,
    /rgb\(\s*86\s*,\s*134\s*,\s*254\s*\)/giu,
  ]
  for (const file of allFiles) {
    const source = readIfExists(file)
    if (source === undefined) continue
    for (const pattern of colorPatterns) {
      reportMatches(problems, rootDir, file, source, pattern, 'Layer 2 legacy brand color')
    }
    reportMatches(problems, rootDir, file, source, /simple-icons/giu, 'Layer 2 simple-icons dependency/import')
    reportMatches(problems, rootDir, file, source, /running-whale@2x\.png/giu, 'Layer 2 legacy whale asset reference')
    reportMatches(problems, rootDir, file, source, /breach-atlas\.webp/giu, 'Layer 2 legacy home whale atlas reference')
    reportMatches(problems, rootDir, file, source, /dsh-wordmark-whale-clip/giu, 'Layer 2 legacy whale wordmark clip')
  }

  const primitivesPackage = join(rootDir, 'packages/client/ui-primitives/package.json')
  const primitives = readIfExists(primitivesPackage)
  if (primitives !== undefined) {
    reportMatches(problems, rootDir, primitivesPackage, primitives, /simple-icons/giu, 'Layer 2 simple-icons dependency')
  }

  const whaleAssets = [
    ...walk(clientRoot, file => basename(file) === 'running-whale@2x.png' || basename(file) === 'breach-atlas.webp'),
    ...walk(join(rootDir, 'apps/desktop/renderer'), file => basename(file) === 'running-whale@2x.png' || basename(file) === 'breach-atlas.webp'),
  ].sort()
  for (const file of whaleAssets) {
    problems.push(`${repoPath(rootDir, file)}:1: Layer 2 legacy whale asset file still exists`)
  }
  return problems
}

/**
 * Layer 3 allowlist — these are the only technical brand-adjacent compatibility
 * forms permitted to remain in client source:
 * - `@deepseek-ai/*` npm package specifiers (dependency identities, never copy);
 * - `--dsw-static-deepseek-*` existing internal theme CSS variable names;
 * - `'anthropic-messages'` internal protocol enum value, stored and mapped to a
 *   neutral display label;
 * - historical event/URL compatibility checks in exactly these places:
 *   `ui-chat/src/client/chat/turn-trigger.ts` webhook provider detection,
 *   `ui-plugin-manager/src/client/sanitize-install-input.ts` git scheme guard,
 *   and `ui-plugin-manager/src/client/manager-store.ts` historical GitHub mirror
 *   recognition.
 * Do not widen these exceptions for new copy, styles, or assets.
 */
const HISTORICAL_COMPAT_FILES = [
  {
    file: 'packages/client/ui-chat/src/client/chat/turn-trigger.ts',
    allowedLine: (lineNo: number, text: string): boolean =>
      ((lineNo === 6 && /TurnTriggerIcon/u.test(text)) || (lineNo >= 66 && lineNo <= 68))
      && /github/iu.test(text),
  },
  {
    file: 'packages/client/ui-plugin-manager/src/client/sanitize-install-input.ts',
    allowedLine: (lineNo: number, text: string): boolean => lineNo === 10 && /github:/iu.test(text),
  },
  {
    file: 'packages/client/ui-plugin-manager/src/client/manager-store.ts',
    allowedLine: (_lineNo: number, text: string): boolean => (
      /github(?:RecoveryRegistry|\.com|Mirror)/iu.test(text)
    ),
  },
] as const

/** Layer 3: only the documented technical compatibility forms remain. */
function layer3Problems(rootDir: string): string[] {
  const problems: string[] = []
  for (const entry of HISTORICAL_COMPAT_FILES) {
    const file = join(rootDir, entry.file)
    const source = readIfExists(file)
    if (source === undefined) {
      problems.push(`${entry.file}:1: Layer 3 technical compatibility file is missing`)
      continue
    }
    const lines = source.split('\n')
    const matcher = /claude|anthropic|deepseek|sodium|github/giu
    for (let index = 0; index < lines.length; index += 1) {
      const text = lines[index] ?? ''
      for (let match = matcher.exec(text); match !== null; match = matcher.exec(text)) {
        const token = match[0]
        const before = text.slice(0, match.index)
        const after = text.slice(match.index + token.length)
        // Package identity allowlist: only `@deepseek-ai/*` npm specifiers.
        if (token.toLowerCase() === 'deepseek' && before.endsWith('@') && after.startsWith('-ai/')) continue
        if (entry.allowedLine(index + 1, text)) continue
        problems.push(`${entry.file}:${String(index + 1)}: Layer 3 brand token outside technical compatibility allowlist: ${JSON.stringify(token)} (${text.trim().slice(0, 200)})`)
      }
    }
  }
  return problems
}

/** Layer 4: positive identity and protected-brand-boundary assertions. */
function layer4Problems(rootDir: string): string[] {
  const problems: string[] = []
  const theme = join(rootDir, 'packages/client/ui-theme/src/styles/design-platform.css')
  const themeSource = readIfExists(theme)
  if (themeSource === undefined) {
    problems.push('packages/client/ui-theme/src/styles/design-platform.css:1: Layer 4 required theme file is missing')
  } else {
    const brandPrimary = themeSource.match(/--dsw-alias-brand-primary:\s*#0081cc\s*;/giu) ?? []
    const buttonPrimary = themeSource.match(/--dsw-alias-button-primary-fill:\s*#0081cc\s*;/giu) ?? []
    if (brandPrimary.length < 2) {
      problems.push(`${repoPath(rootDir, theme)}:1: Layer 4 requires #0081cc for --dsw-alias-brand-primary in both light and dark themes (found ${String(brandPrimary.length)})`)
    }
    if (buttonPrimary.length < 2) {
      problems.push(`${repoPath(rootDir, theme)}:1: Layer 4 requires #0081cc for --dsw-alias-button-primary-fill in both light and dark themes (found ${String(buttonPrimary.length)})`)
    }
  }

  const bootPage = join(rootDir, 'packages/client/web/src/boot-page.ts')
  const bootSource = readIfExists(bootPage)
  if (bootSource === undefined) {
    problems.push('packages/client/web/src/boot-page.ts:1: Layer 4 required boot page file is missing')
  } else {
    for (const token of [PRODUCT_TITLE, LOADING_HINT, FAILURE_TITLE]) {
      if (!bootSource.includes(token)) {
        problems.push(`${repoPath(rootDir, bootPage)}:1: Layer 4 boot page is missing required text ${JSON.stringify(token)}`)
      }
    }
    for (const [pattern, label] of [[/HARNESS/u, 'legacy HARNESS title'], [/Loading plugins/iu, 'legacy Loading plugins copy']] as const) {
      const match = pattern.exec(bootSource)
      if (match !== null) {
        problems.push(`${repoPath(rootDir, bootPage)}:${String(lineOf(bootSource, match.index))}: Layer 4 boot page contains forbidden ${label}: ${JSON.stringify(match[0])}`)
      }
    }
  }

  const sidebar = join(rootDir, 'packages/client/ui-sidebar/src/client/SidebarRoot.tsx')
  const sidebarSource = readIfExists(sidebar)
  if (sidebarSource === undefined) {
    problems.push('packages/client/ui-sidebar/src/client/SidebarRoot.tsx:1: Layer 4 protected sidebar file is missing')
  } else if (!/renderSlot\(\s*'sidebar\.brand\.(?:mark|name)'/u.test(sidebarSource)) {
    problems.push(`${repoPath(rootDir, sidebar)}:1: Layer 4 protected sidebar.brand slot mount is missing`)
  }

  const brand = join(rootDir, 'packages/client/ui-brand-official/src/client/Brand.tsx')
  const brandSource = readIfExists(brand)
  if (brandSource === undefined) {
    problems.push('packages/client/ui-brand-official/src/client/Brand.tsx:1: Layer 4 protected official brand file is missing')
  } else {
    for (const token of ['./assets/avic-logo.png', 'export function OfficialBrandMark', 'export function OfficialBrandName']) {
      if (!brandSource.includes(token)) {
        problems.push(`${repoPath(rootDir, brand)}:1: Layer 4 protected official brand component is missing ${JSON.stringify(token)}`)
      }
    }
    if (/simple-icons|https?:\/\//iu.test(brandSource)) {
      problems.push(`${repoPath(rootDir, brand)}:1: Layer 4 protected official brand must not introduce an external brand preset`)
    }
  }
  return problems
}

/** Replace `/*! ... *\/` license comment blocks with spaces, keeping line numbers intact. */
function maskLicenseComments(source: string): string {
  return source.replace(/\/\*![\s\S]*?\*\//gu, match => match.replace(/[^\n]/g, ' '))
}

/**
 * Layer 5 allowlist — minimal third-party compatibility & model-icon slots:
 * - CSS hidden variable `--dsh-claude-image-anthropic-mark` (never user copy).
 * - Third-party minified library `/*! ... *\/` license comments containing `github.com`
 *   (for example DOMPurify / Babel helper license headers).
 * - `client.js` `js` SVG icon map (43 third-party model mini-icons including
 *   `claude`, `deepseek`, `qwen`, `zai`, `openai`, etc.) and `Cc` model-name word map.
 * - `vendor/enterprise-style/lib/model-descriptions.json` `brands.models` rules.
 */
const PROTECTED_MODEL_BRANDS = ['deepseek', 'qwen', 'zai', 'openai', 'claude'] as const

const VENDOR_BLACKLIST_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /Coffee and Claude/giu, reason: 'Layer 5 forbidden English brand greeting' },
  { pattern: /What's up next,/giu, reason: 'Layer 5 forbidden English studio greeting' },
  { pattern: /Good morning, \{name\}/giu, reason: 'Layer 5 forbidden hardcoded English greeting' },
  { pattern: /Claude Code/giu, reason: 'Layer 5 forbidden third-party product name' },
  { pattern: /#(?:d97757|c46343|4d6bfe)\b/giu, reason: 'Layer 5 legacy brand color' },
  { pattern: /rgb\(\s*65\s*,\s*118\s*,\s*230\s*\)/giu, reason: 'Layer 5 legacy brand color' },
  { pattern: /rgb\(\s*86\s*,\s*134\s*,\s*254\s*\)/giu, reason: 'Layer 5 legacy brand color' },
  { pattern: /data:image\/[^"'\s;,]+(?:;[^"'\s;,]+)*;base64,/giu, reason: 'Layer 5 forbidden embedded base64 image' },
]

/** Composer Markdown image renderer that outputs the escaped source text instead of an `<img>`. */
const COMPOSER_IMAGE_RENDERER = 'image({raw:r}){return Ze(r,!0)}'

/** The only permitted composer Markdown sanitize call, with its complete options. */
const COMPOSER_SANITIZE_CALL = 'Qi.sanitize(i,{USE_PROFILES:{html:!0},FORBID_TAGS:["style","img","picture","source","video","audio","iframe","object","embed"],FORBID_ATTR:["style","src","srcset","poster","background"],RETURN_DOM_FRAGMENT:!0})'

/** Wordmark variables in `client.js` that must stay neutralized. */
const REMOVED_WORDMARK_DECLARATIONS = [
  '--dsh-claude-image-claude-word: none',
  '--dsh-claude-image-deepseek-word: none',
  '--dsh-claude-mask-claude-word: none',
] as const

/** Layer 5: scan real on-disk vendor lib JS & locale JSON plus positive contract checks. */
function layer5Problems(rootDir: string): string[] {
  const problems: string[] = []
  const vendorLibDir = join(rootDir, 'vendor/enterprise-style/lib')
  const vendorLocaleDir = join(rootDir, 'vendor/enterprise-style/locale')
  const jsFiles = walk(vendorLibDir, file => file.endsWith('.js')).sort()
  const localeFiles = walk(vendorLocaleDir, file => file.endsWith('.json')).sort()

  if (jsFiles.length === 0) {
    problems.push('vendor/enterprise-style/lib:1: Layer 5 found no .js files to scan')
    return problems
  }

  for (const file of [...jsFiles, ...localeFiles]) {
    const source = readIfExists(file)
    if (source === undefined) continue
    for (const { pattern, reason } of VENDOR_BLACKLIST_PATTERNS) {
      reportMatches(problems, rootDir, file, source, pattern, reason)
    }
    const anthropicMasked = source.replace(
      /--dsh-claude-image-anthropic-mark/gu,
      match => ' '.repeat(match.length),
    )
    reportMatches(problems, rootDir, file, anthropicMasked, /anthropic/giu, 'Layer 5 disallowed Anthropic reference')

    const githubMasked = file.endsWith('.js') ? maskLicenseComments(source) : source
    reportMatches(problems, rootDir, file, githubMasked, /github\.com/giu, 'Layer 5 non-license github.com reference')
  }

  // Positive protection: third-party model mini-icons (`js`) and word map (`Cc`).
  const clientPath = join(vendorLibDir, 'client.js')
  const clientSource = readIfExists(clientPath)
  if (clientSource === undefined) {
    problems.push('vendor/enterprise-style/lib/client.js:1: Layer 5 required vendor client bundle is missing')
  } else {
    const jsMapStart = clientSource.indexOf(',js={')
    const ccMapStart = clientSource.indexOf(',Cc={')
    if (jsMapStart === -1 || ccMapStart === -1 || ccMapStart <= jsMapStart) {
      problems.push('vendor/enterprise-style/lib/client.js:1: Layer 5 missing js SVG icon map or Cc model word map')
    } else {
      const jsMapSlice = clientSource.slice(jsMapStart, ccMapStart)
      const ccMapSlice = clientSource.slice(ccMapStart, ccMapStart + 1500)
      for (const brand of PROTECTED_MODEL_BRANDS) {
        if (!new RegExp(`(?:^|[,{])${brand}:['"]<svg`, 'u').test(jsMapSlice)) {
          problems.push(`vendor/enterprise-style/lib/client.js:1: Layer 5 missing protected SVG icon for "${brand}"`)
        }
        if (!new RegExp(`(?:^|[,{])${brand}:['"]`, 'u').test(ccMapSlice)) {
          problems.push(`vendor/enterprise-style/lib/client.js:1: Layer 5 missing protected Cc word entry for "${brand}"`)
        }
      }
    }

    // F1 regression: the embedded Claude/DeepSeek wordmarks stay removed.
    for (const declaration of REMOVED_WORDMARK_DECLARATIONS) {
      if (!clientSource.includes(declaration)) {
        problems.push(`vendor/enterprise-style/lib/client.js:1: Layer 5 missing removed-wordmark declaration ${JSON.stringify(declaration)}`)
      }
    }
    reportMatches(problems, rootDir, clientPath, clientSource, /--dsh-claude-(?:image-(?:claude|deepseek)|mask-claude)-word\s*:(?!\s*none\s*[;}])/gu, 'Layer 5 wordmark variable must be none')
    reportMatches(problems, rootDir, clientPath, clientSource, /177\.76%2014\.09%20512\.22%20121\.54|26%200%2096%2024/gu, 'Layer 5 forbidden embedded wordmark SVG')

    // `mask: none` alone would paint the element's background as a solid box.
    const maskedWordRules = [...clientSource.matchAll(/\.dsh-claude-masked-word\s*\{([^{}]*)\}/gu)]
    if (maskedWordRules.length === 0) {
      problems.push('vendor/enterprise-style/lib/client.js:1: Layer 5 missing .dsh-claude-masked-word rule')
    }
    for (const rule of maskedWordRules) {
      const declarations = (rule[1] ?? '').split(';').map(declaration => declaration.replace(/\s+/gu, ''))
      for (const required of ['display:none', 'background-color:transparent']) {
        if (!declarations.includes(required)) {
          problems.push(`vendor/enterprise-style/lib/client.js:${String(lineOf(clientSource, rule.index))}: Layer 5 .dsh-claude-masked-word rule is missing ${JSON.stringify(required)}`)
        }
      }
    }
  }

  // F1 regression: brand previews never fall back to the removed default marks.
  const clientSettingsPath = join(vendorLibDir, 'client.settings.js')
  const clientSettingsSource = readIfExists(clientSettingsPath)
  if (clientSettingsSource === undefined) {
    problems.push('vendor/enterprise-style/lib/client.settings.js:1: Layer 5 required client settings bundle is missing')
  } else {
    reportMatches(problems, rootDir, clientSettingsPath, clientSettingsSource, /--dsh-claude-image-(?:claude|deepseek)-(?:mark|word)|dsh-claude-masked-word/gu, 'Layer 5 forbidden default brand mark fallback')
  }

  // Positive protection: the composer Markdown preview never loads external media.
  const composerPath = join(vendorLibDir, 'client.composerMarkdown.js')
  const composerSource = readIfExists(composerPath)
  if (composerSource === undefined) {
    problems.push('vendor/enterprise-style/lib/client.composerMarkdown.js:1: Layer 5 required composer Markdown bundle is missing')
  } else {
    const composerFile = repoPath(rootDir, composerPath)
    // The first `image({` is the HTML renderer; a later one belongs to the plain-text renderer.
    const imageIndex = composerSource.indexOf('image({')
    if (imageIndex === -1 || !composerSource.startsWith(COMPOSER_IMAGE_RENDERER, imageIndex)) {
      problems.push(`${composerFile}:${String(imageIndex === -1 ? 1 : lineOf(composerSource, imageIndex))}: Layer 5 missing escaped raw-text image renderer: ${JSON.stringify(COMPOSER_IMAGE_RENDERER)}`)
    }

    // Exactly one sanitize call may exist, and every call found must match the permitted call in full.
    const sanitizeCalls = [...composerSource.matchAll(/Qi\.sanitize\(/gu)].map(match => match.index)
    if (sanitizeCalls.length !== 1) {
      const lines = sanitizeCalls.map(index => lineOf(composerSource, index))
      problems.push(`${composerFile}:${String(lines[1] ?? 1)}: Layer 5 requires exactly one Qi.sanitize( call (found ${String(lines.length)}${lines.length === 0 ? '' : ` on lines ${lines.join(', ')}`})`)
    }
    for (const index of sanitizeCalls) {
      if (!composerSource.startsWith(COMPOSER_SANITIZE_CALL, index)) {
        problems.push(`${composerFile}:${String(lineOf(composerSource, index))}: Layer 5 Qi.sanitize call does not match the required options: ${JSON.stringify(COMPOSER_SANITIZE_CALL)}`)
      }
    }
  }

  // Positive protection: model-descriptions.json `brands.models`.
  const descriptionsPath = join(vendorLibDir, 'model-descriptions.json')
  const descriptionsSource = readIfExists(descriptionsPath)
  if (descriptionsSource === undefined) {
    problems.push('vendor/enterprise-style/lib/model-descriptions.json:1: Layer 5 required model descriptions file is missing')
  } else {
    try {
      const parsed = JSON.parse(descriptionsSource) as { brands?: { models?: Array<{ brand?: string }> } }
      const brands = new Set((parsed.brands?.models ?? []).map(entry => entry.brand ?? ''))
      for (const brand of PROTECTED_MODEL_BRANDS) {
        if (!brands.has(brand)) {
          problems.push(`vendor/enterprise-style/lib/model-descriptions.json:1: Layer 5 brands.models missing "${brand}"`)
        }
      }
    } catch {
      problems.push('vendor/enterprise-style/lib/model-descriptions.json:1: Layer 5 invalid JSON')
    }
  }

  // Positive protection: host/settings.js keeps `modelPicker` defaulting to `true`.
  const settingsPath = join(vendorLibDir, 'host/settings.js')
  const settingsSource = readIfExists(settingsPath)
  if (settingsSource === undefined) {
    problems.push('vendor/enterprise-style/lib/host/settings.js:1: Layer 5 required host settings file is missing')
  } else if (!/modelPicker:\s*\{\s*type:\s*["']boolean["'],\s*default:\s*true\s*\}/u.test(settingsSource)) {
    problems.push('vendor/enterprise-style/lib/host/settings.js:1: Layer 5 requires modelPicker default true')
  }

  // Positive protection: host/routes.js must not expose `userInfo`.
  const routesPath = join(vendorLibDir, 'host/routes.js')
  const routesSource = readIfExists(routesPath)
  if (routesSource === undefined) {
    problems.push('vendor/enterprise-style/lib/host/routes.js:1: Layer 5 required host routes file is missing')
  } else {
    reportMatches(problems, rootDir, routesPath, routesSource, /\buserInfo\b/gu, 'Layer 5 forbidden userInfo in host routes')
  }

  return problems
}

/** Return every five-layer brand-hygiene violation with `path:line` detail. */
export function clientBrandHygieneProblems(rootDir: string = root): string[] {
  return [
    ...layer1Problems(rootDir),
    ...layer2Problems(rootDir),
    ...layer3Problems(rootDir),
    ...layer4Problems(rootDir),
    ...layer5Problems(rootDir),
  ]
}

describe('client brand hygiene', () => {
  it('enforces the five-layer brand-hygiene gate', () => {
    const problems = clientBrandHygieneProblems(root)
    expect(problems, problems.join('\n')).toEqual([])
  })
})
