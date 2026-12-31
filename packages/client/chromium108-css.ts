/**
 * Build-time CSS fallback injector for Chromium 108 (Electron 22 on Windows 7 SP1).
 *
 * Covers:
 * - `color-mix()` (Chrome 111+) and `light-dark()` (Chrome 123+) fallbacks;
 *   custom properties and `var()` fallbacks are guarded with `@supports` so
 *   IACVT and lightningcss deduplication cannot strip them.
 * - CSS Anchor Positioning (`anchor-name`, `position-anchor`, `position-area`,
 *   `anchor()`, `anchor-size()`, `@position-try`): mirrors anchor declarations
 *   into `--c108-*` custom properties preserved by Chromium 108, wraps modern
 *   anchor rules in `@supports (anchor-name: --a)`, and resets conflicting
 *   insets with viewport caps under `@supports not (anchor-name: --a)`.
 * - `safe` alignment keywords (`align-self`, `justify-self`, `align-items`, etc.)
 *   with preceding non-`safe` declarations (and `@supports` when `var()` is used).
 * - `grid-template-columns/rows: subgrid` with preceding compatible track
 *   fallbacks and `@supports (grid-template-columns/rows: subgrid)`.
 * - `:nth-child(... of ...)` / `:nth-last-child(... of ...)` selectors guarded
 *   with `@supports selector(:nth-child(1 of *))`.
 */

/** lightningcss browser target for Chromium 108 (major << 16). */
export const CHROMIUM_108_LIGHTNINGCSS_TARGETS = { chrome: 108 << 16 } as const

/** Feature query guarding custom-property `color-mix()` declarations for Chromium 111+. */
export const COLOR_MIX_SUPPORTS_QUERY = '(color: color-mix(in srgb, red 50%, blue))'

/** Feature query guarding `light-dark()` declarations for Chromium 123+. */
export const LIGHT_DARK_SUPPORTS_QUERY = '(color: light-dark(white, black))'

/** Feature query guarding CSS Anchor Positioning declarations. */
export const ANCHOR_SUPPORTS_QUERY = '(anchor-name: --a)'

/** Feature query guarding `subgrid` declarations. */
export const SUBGRID_COLUMNS_SUPPORTS_QUERY = '(grid-template-columns: subgrid)'
export const SUBGRID_ROWS_SUPPORTS_QUERY = '(grid-template-rows: subgrid)'

/** Feature query guarding `:nth-child(... of ...)` / `:nth-last-child(... of ...)` selectors. */
export const NTH_OF_SUPPORTS_QUERY = 'selector(:nth-child(1 of *))'

/** Feature query guarding `safe` alignment declarations that include `var()`. */
const SAFE_ALIGN_PROPS = new Set([
  'align-self',
  'justify-self',
  'align-items',
  'justify-items',
  'align-content',
  'justify-content',
  'place-self',
  'place-items',
  'place-content',
])

const ANCHOR_MIRROR_PROPS: Readonly<Record<string, string>> = {
  'anchor-name': '--c108-anchor-name',
  'position-anchor': '--c108-position-anchor',
  'position-area': '--c108-position-area',
}

interface RgbColor {
  readonly r: number
  readonly g: number
  readonly b: number
  readonly a: number
}

/**
 * Known design-platform token RGB values (from `packages/client/ui-theme/src/styles/design-platform.css`)
 * used to compute accurate `rgba()` fallbacks for `color-mix()` expressions.
 */
const KNOWN_TOKEN_COLORS: Readonly<Record<string, RgbColor>> = {
  '--dsw-static-amber-400': { r: 247, g: 173, b: 49, a: 1 },
  '--dsw-static-amber-500': { r: 245, g: 158, b: 11, a: 1 },
  '--dsw-static-amber-600': { r: 221, g: 134, b: 41, a: 1 },
  '--dsw-static-blue-300': { r: 147, g: 197, b: 253, a: 1 },
  '--dsw-static-blue-400': { r: 96, g: 165, b: 250, a: 1 },
  '--dsw-static-blue-500': { r: 59, g: 130, b: 246, a: 1 },
  '--dsw-static-blue-600': { r: 37, g: 99, b: 235, a: 1 },
  '--dsw-static-blue-950': { r: 23, g: 37, b: 84, a: 1 },
  '--dsw-static-deepseek-400': { r: 56, g: 163, b: 232, a: 1 },
  '--dsw-static-deepseek-450': { r: 26, g: 148, b: 219, a: 1 },
  '--dsw-static-deepseek-500': { r: 0, g: 129, b: 204, a: 1 },
  '--dsw-static-green-400': { r: 78, g: 209, b: 126, a: 1 },
  '--dsw-static-green-500': { r: 34, g: 197, b: 94, a: 1 },
  '--dsw-static-neutral-00': { r: 255, g: 255, b: 255, a: 1 },
  '--dsw-static-neutral-1000': { r: 0, g: 0, b: 0, a: 1 },
  '--dsw-static-neutral-bluish-00': { r: 255, g: 255, b: 255, a: 1 },
  '--dsw-static-neutral-bluish-400': { r: 173, g: 178, b: 184, a: 1 },
  '--dsw-static-neutral-bluish-750': { r: 67, g: 69, b: 74, a: 1 },
  '--dsw-static-neutral-bluish-850': { r: 44, g: 44, b: 46, a: 1 },
  '--dsw-static-neutral-bluish-1000': { r: 15, g: 17, b: 21, a: 1 },
  '--dsw-static-red-400': { r: 242, g: 90, b: 90, a: 1 },
  '--dsw-static-red-500': { r: 239, g: 68, b: 68, a: 1 },
  '--dsw-static-red-600': { r: 236, g: 19, b: 19, a: 1 },
  '--dsw-static-violet-400': { r: 167, g: 139, b: 250, a: 1 },
  '--dsw-static-violet-600': { r: 124, g: 58, b: 237, a: 1 },
  '--dsw-alias-bg-base': { r: 249, g: 251, b: 253, a: 1 },
  '--dsw-alias-bg-layer-1': { r: 255, g: 255, b: 255, a: 1 },
  '--dsw-alias-bg-layer-2': { r: 255, g: 255, b: 255, a: 1 },
  '--dsw-alias-brand-primary-new-colorprimary-new-color': { r: 0, g: 129, b: 204, a: 1 },
  '--dsw-alias-state-business-primary': { r: 0, g: 129, b: 204, a: 1 },
  '--dsw-alias-state-done-primary': { r: 124, g: 58, b: 237, a: 1 },
  '--dsw-alias-state-error-primary': { r: 236, g: 19, b: 19, a: 1 },
  '--dsw-alias-state-success-primary': { r: 34, g: 197, b: 94, a: 1 },
  '--dsw-alias-state-warn-label': { r: 221, g: 134, b: 41, a: 1 },
  '--dsw-alias-state-warn-primary': { r: 245, g: 158, b: 11, a: 1 },
  '--dsw-alias-onboarding-accent': { r: 0, g: 129, b: 204, a: 1 },
  '--dsw-alias-tooltip-bg': { r: 44, g: 44, b: 46, a: 1 },
}

const MODERN_COLOR_FN_PATTERN = /(?:color-mix|light-dark)\(/i
const MODERN_CSS_FEATURE_PATTERN = new RegExp(
  '(?:color-mix|light-dark|anchor|anchor-size)\\('
  + '|(?:^|[\\s;{])(?:anchor-name|position-anchor|position-area)\\s*:'
  + '|@position-try\\b|:\\s*safe\\s+|\\bsubgrid\\b|:nth-(?:last-)?child\\([^)]*\\bof\\b',
  'i',
)
const ANCHOR_FN_PATTERN = /\banchor(?:-size)?\(/i
const SAFE_VALUE_PATTERN = /\bsafe\s+/i
const NTH_OF_SELECTOR_PATTERN = /:nth-(?:last-)?child\([^)]*\bof\b/i
const POSITION_RESET_PROPS = new Set([
  'inset',
  'inset-block',
  'inset-inline',
  'top',
  'right',
  'bottom',
  'left',
])

function roundAlpha(alpha: number): string {
  const clamped = Math.max(0, Math.min(1, alpha))
  return String(Math.round(clamped * 1000) / 1000)
}

function formatRgba(color: RgbColor): string {
  const r = Math.round(Math.max(0, Math.min(255, color.r)))
  const g = Math.round(Math.max(0, Math.min(255, color.g)))
  const b = Math.round(Math.max(0, Math.min(255, color.b)))
  if (color.a >= 0.999) return `rgb(${r}, ${g}, ${b})`
  if (color.a <= 0.001) return 'transparent'
  return `rgba(${r}, ${g}, ${b}, ${roundAlpha(color.a)})`
}

function parseColor(raw: string): RgbColor | undefined {
  const value = raw.trim()
  const lower = value.toLowerCase()
  if (lower === 'transparent') return { r: 0, g: 0, b: 0, a: 0 }
  if (lower === 'white') return { r: 255, g: 255, b: 255, a: 1 }
  if (lower === 'black') return { r: 0, g: 0, b: 0, a: 1 }

  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(value)
  if (hex !== null && hex[1] !== undefined) {
    const digits = hex[1]
    if (digits.length === 3 || digits.length === 4) {
      const d0 = digits.charAt(0)
      const d1 = digits.charAt(1)
      const d2 = digits.charAt(2)
      const d3 = digits.charAt(3)
      const r = parseInt(d0 + d0, 16)
      const g = parseInt(d1 + d1, 16)
      const b = parseInt(d2 + d2, 16)
      const a = digits.length === 4 ? parseInt(d3 + d3, 16) / 255 : 1
      return { r, g, b, a }
    }
    const r = parseInt(digits.slice(0, 2), 16)
    const g = parseInt(digits.slice(2, 4), 16)
    const b = parseInt(digits.slice(4, 6), 16)
    const a = digits.length === 8 ? parseInt(digits.slice(6, 8), 16) / 255 : 1
    return { r, g, b, a }
  }

  const rgbComma = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+%?))?\s*\)$/i.exec(value)
  if (rgbComma !== null) {
    const alphaRaw = rgbComma[4]
    const a = alphaRaw === undefined
      ? 1
      : alphaRaw.endsWith('%') ? parseFloat(alphaRaw) / 100 : parseFloat(alphaRaw)
    return { r: Number(rgbComma[1]), g: Number(rgbComma[2]), b: Number(rgbComma[3]), a }
  }

  const rgbSpace = /^rgba?\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/i.exec(value)
  if (rgbSpace !== null) {
    const alphaRaw = rgbSpace[4]
    const a = alphaRaw === undefined
      ? 1
      : alphaRaw.endsWith('%') ? parseFloat(alphaRaw) / 100 : parseFloat(alphaRaw)
    return { r: Number(rgbSpace[1]), g: Number(rgbSpace[2]), b: Number(rgbSpace[3]), a }
  }

  const varMatch = /^var\(\s*(--[a-zA-Z0-9_-]+)(?:\s*,\s*([\s\S]+))?\s*\)$/.exec(value)
  if (varMatch !== null && varMatch[1] !== undefined) {
    const direct = KNOWN_TOKEN_COLORS[varMatch[1]]
    if (direct !== undefined) return direct
    if (varMatch[2] !== undefined) return parseColor(varMatch[2])
  }

  return undefined
}

function splitTopLevelCommas(input: string): string[] {
  const parts: string[] = []
  let depth = 0
  let quote: string | undefined
  let start = 0
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (quote !== undefined) {
      if (ch === '\\') { i++; continue }
      if (ch === quote) quote = undefined
      continue
    }
    if (ch === '"' || ch === '\'') { quote = ch; continue }
    if (ch === '(') { depth++; continue }
    if (ch === ')') { depth = Math.max(0, depth - 1); continue }
    if (ch === ',' && depth === 0) {
      parts.push(input.slice(start, i).trim())
      start = i + 1
    }
  }
  parts.push(input.slice(start).trim())
  return parts
}

interface MixComponent {
  readonly colorExpr: string
  readonly percent?: number
}

function parseMixComponent(raw: string): MixComponent {
  const trimmed = raw.trim()
  const trailing = /^([\s\S]+?)\s+([\d.]+)%$/.exec(trimmed)
  if (trailing !== null && trailing[1] !== undefined && trailing[2] !== undefined) {
    return { colorExpr: trailing[1].trim(), percent: Number(trailing[2]) }
  }
  const leading = /^([\d.]+)%\s+([\s\S]+)$/.exec(trimmed)
  if (leading !== null && leading[1] !== undefined && leading[2] !== undefined) {
    return { colorExpr: leading[2].trim(), percent: Number(leading[1]) }
  }
  return { colorExpr: trimmed }
}

function resolveMixWeights(p1?: number, p2?: number): [number, number] {
  if (p1 === undefined && p2 === undefined) return [50, 50]
  if (p1 !== undefined && p2 === undefined) return [p1, Math.max(0, 100 - p1)]
  if (p1 === undefined && p2 !== undefined) return [Math.max(0, 100 - p2), p2]
  return [p1 as number, p2 as number]
}

function mixRgbColors(c1: RgbColor, w1: number, c2: RgbColor, w2: number): RgbColor {
  const sum = w1 + w2
  if (sum <= 0) return { r: 0, g: 0, b: 0, a: 0 }
  const alphaMultiplier = sum < 100 ? sum / 100 : 1
  const n1 = w1 / sum
  const n2 = w2 / sum
  const outAlpha = (c1.a * n1 + c2.a * n2) * alphaMultiplier
  if (outAlpha <= 0.001) return { r: 0, g: 0, b: 0, a: 0 }
  const denom = c1.a * n1 + c2.a * n2
  const r = (c1.r * c1.a * n1 + c2.r * c2.a * n2) / denom
  const g = (c1.g * c1.a * n1 + c2.g * c2.a * n2) / denom
  const b = (c1.b * c1.a * n1 + c2.b * c2.a * n2) / denom
  return { r, g, b, a: outAlpha }
}

function fallbackForColorMix(argsText: string): string {
  const parts = splitTopLevelCommas(argsText)
  const rawFirst = parts[1]
  const rawSecond = parts[2]
  if (rawFirst === undefined || rawSecond === undefined) return 'transparent'
  const first = parseMixComponent(rawFirst)
  const second = parseMixComponent(rawSecond)
  const [w1, w2] = resolveMixWeights(first.percent, second.percent)

  const firstTransparent = first.colorExpr.toLowerCase() === 'transparent'
  const secondTransparent = second.colorExpr.toLowerCase() === 'transparent'
  if (firstTransparent || secondTransparent) {
    const active = firstTransparent ? second : first
    if (/^var\(\s*--dsw-alias-bg-base\b/i.test(active.colorExpr)) {
      return 'var(--dsw-alias-bg-mask-drop)'
    }
  }

  const parsed1 = parseColor(first.colorExpr)
  const parsed2 = parseColor(second.colorExpr)
  if (parsed1 !== undefined && parsed2 !== undefined) {
    return formatRgba(mixRgbColors(parsed1, w1, parsed2, w2))
  }

  if (firstTransparent || secondTransparent) {
    const active = firstTransparent ? second : first
    const weight = firstTransparent ? w2 : w1
    if (weight <= 0) return 'transparent'
    if (weight >= 65) return active.colorExpr
    if (active.colorExpr.includes('--dsw-alias-interactive-bg-hover')) {
      return active.colorExpr
    }
    return `rgba(128, 128, 128, ${roundAlpha(weight / 100)})`
  }

  return w1 >= w2 ? first.colorExpr : second.colorExpr
}

function fallbackForLightDark(argsText: string): string {
  const parts = splitTopLevelCommas(argsText)
  return parts[0] ?? 'transparent'
}

/** Find the closing `)` matching the `(` at `openIndex`. */
function findMatchingParen(input: string, openIndex: number): number {
  let depth = 0
  let quote: string | undefined
  for (let i = openIndex; i < input.length; i++) {
    const ch = input[i]
    if (quote !== undefined) {
      if (ch === '\\') { i++; continue }
      if (ch === quote) quote = undefined
      continue
    }
    if (ch === '"' || ch === '\'') { quote = ch; continue }
    if (ch === '(') { depth++; continue }
    if (ch === ')') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * Compute a Chromium 108 compatible CSS value by resolving nested `color-mix()`
 * and `light-dark()` function calls from the innermost call outward.
 * @param value - CSS property value string.
 * @returns Fallback CSS value with no `color-mix()` or `light-dark()` calls.
 */
export function computeChromium108FallbackValue(value: string): string {
  let current = value
  let guard = 0
  while (MODERN_COLOR_FN_PATTERN.test(current) && guard < 32) {
    guard++
    const regex = /(color-mix|light-dark)\(/gi
    let deepest: { readonly name: string; readonly start: number; readonly open: number; readonly close: number } | undefined
    let match: RegExpExecArray | null
    while ((match = regex.exec(current)) !== null) {
      const fnName = match[1]
      if (fnName === undefined) continue
      const open = match.index + fnName.length
      const close = findMatchingParen(current, open)
      if (close === -1) continue
      const inner = current.slice(open + 1, close)
      if (!MODERN_COLOR_FN_PATTERN.test(inner)) {
        deepest = { name: fnName.toLowerCase(), start: match.index, open, close }
        break
      }
    }
    if (deepest === undefined) break
    const argsText = current.slice(deepest.open + 1, deepest.close)
    const replacement = deepest.name === 'color-mix'
      ? fallbackForColorMix(argsText)
      : fallbackForLightDark(argsText)
    current = current.slice(0, deepest.start) + replacement + current.slice(deepest.close + 1)
  }
  return current
}

const CONTAINER_AT_RULE = /^@(?:media|supports|layer|container|document|scope)\b/i

interface RuleDeclaration {
  readonly prop: string
  readonly value: string
  readonly raw: string
}

interface SupportsGuardState {
  readonly colorMix: boolean
  readonly lightDark: boolean
  readonly anchor: boolean
  readonly subgridColumns: boolean
  readonly subgridRows: boolean
  readonly nthOf: boolean
}

function supportsQueryForValue(value: string): string {
  const hasColorMix = /color-mix\(/i.test(value)
  const hasLightDark = /light-dark\(/i.test(value)
  if (hasColorMix && hasLightDark) {
    return `${COLOR_MIX_SUPPORTS_QUERY} and ${LIGHT_DARK_SUPPORTS_QUERY}`
  }
  return hasLightDark ? LIGHT_DARK_SUPPORTS_QUERY : COLOR_MIX_SUPPORTS_QUERY
}

function valueNeedsFallback(value: string, guard: SupportsGuardState): boolean {
  if (/color-mix\(/i.test(value) && !guard.colorMix) return true
  if (/light-dark\(/i.test(value) && !guard.lightDark) return true
  return false
}

function blockNeedsTransform(text: string, guard: SupportsGuardState): boolean {
  if (valueNeedsFallback(text, guard)) return true
  if (SAFE_VALUE_PATTERN.test(text)) return true
  if (!guard.subgridColumns && /grid-template-columns\s*:\s*subgrid\b/i.test(text)) return true
  if (!guard.subgridRows && /grid-template-rows\s*:\s*subgrid\b/i.test(text)) return true
  if (!guard.anchor && (
    /(?:^|[\s;{])(?:anchor-name|position-anchor|position-area)\s*:/i.test(text)
    || ANCHOR_FN_PATTERN.test(text)
  )) return true
  return false
}

function splitDeclarations(body: string, guard: SupportsGuardState): {
  readonly output: string
  readonly guardedOverrides: ReadonlyMap<string, RuleDeclaration[]>
  readonly needsAnchorReset: boolean
  readonly changed: boolean
} {
  const guardedOverrides = new Map<string, RuleDeclaration[]>()
  const chunks: string[] = []
  let changed = false
  let needsAnchorReset = false
  let i = 0

  const addGuarded = (query: string, prop: string, value: string): void => {
    const bucket = guardedOverrides.get(query)
    const entry: RuleDeclaration = { prop, value, raw: `${prop}: ${value};` }
    if (bucket === undefined) guardedOverrides.set(query, [entry])
    else bucket.push(entry)
  }

  while (i < body.length) {
    // Preserve leading whitespace and comments verbatim.
    const wsStart = i
    while (i < body.length) {
      if (body[i] === '/' && body[i + 1] === '*') {
        const end = body.indexOf('*/', i + 2)
        i = end === -1 ? body.length : end + 2
      } else if (/\s/.test(body.charAt(i))) {
        i++
      } else {
        break
      }
    }
    if (i > wsStart) chunks.push(body.slice(wsStart, i))
    if (i >= body.length) break

    // Scan one declaration up to top-level `;`, or detect a nested CSS rule block `{ ... }`.
    const declStart = i
    let parenDepth = 0
    let quote: string | undefined
    let colonIndex = -1
    let hitNestedBlock = false
    while (i < body.length) {
      const ch = body[i]
      if (quote !== undefined) {
        if (ch === '\\') { i += 2; continue }
        if (ch === quote) quote = undefined
        i++
        continue
      }
      if (ch === '/' && body[i + 1] === '*') {
        const end = body.indexOf('*/', i + 2)
        i = end === -1 ? body.length : end + 2
        continue
      }
      if (ch === '"' || ch === '\'') { quote = ch; i++; continue }
      if (ch === '(') { parenDepth++; i++; continue }
      if (ch === ')') { parenDepth = Math.max(0, parenDepth - 1); i++; continue }
      if (ch === '{' && parenDepth === 0) {
        hitNestedBlock = true
        break
      }
      if (ch === ':' && parenDepth === 0 && colonIndex === -1) {
        colonIndex = i
        i++
        continue
      }
      if (ch === ';' && parenDepth === 0) {
        i++
        break
      }
      i++
    }

    if (hitNestedBlock) {
      // Preserve CSS Nesting child rule blocks with balanced braces and transform them recursively.
      let braceDepth = 1
      i++
      quote = undefined
      while (i < body.length && braceDepth > 0) {
        const ch = body[i]
        if (quote !== undefined) {
          if (ch === '\\') { i += 2; continue }
          if (ch === quote) quote = undefined
          i++
          continue
        }
        if (ch === '/' && body[i + 1] === '*') {
          const end = body.indexOf('*/', i + 2)
          i = end === -1 ? body.length : end + 2
          continue
        }
        if (ch === '"' || ch === '\'') { quote = ch; i++; continue }
        if (ch === '{') braceDepth++
        else if (ch === '}') braceDepth--
        i++
      }
      const nestedRaw = body.slice(declStart, i)
      const nestedTransformed = transformCssBlock(nestedRaw, guard)
      if (nestedTransformed !== nestedRaw) changed = true
      chunks.push(nestedTransformed)
      continue
    }

    const rawDecl = body.slice(declStart, i)
    const hasSemi = rawDecl.endsWith(';')
    const declNoSemi = hasSemi ? rawDecl.slice(0, -1) : rawDecl
    if (colonIndex === -1) {
      chunks.push(rawDecl)
      continue
    }

    const prop = body.slice(declStart, colonIndex).trim()
    const lowerProp = prop.toLowerCase()
    const value = declNoSemi.slice(colonIndex - declStart + 1).trim()

    // 1. Anchor Positioning declarations: mirror to `--c108-*` custom properties and guard modern-only rules.
    if (!guard.anchor) {
      const mirrorProp = ANCHOR_MIRROR_PROPS[lowerProp]
      if (mirrorProp !== undefined) {
        changed = true
        if (lowerProp === 'position-area') {
          needsAnchorReset = true
          chunks.push(`${mirrorProp}: ${value};`)
          addGuarded(ANCHOR_SUPPORTS_QUERY, prop, value)
        } else {
          if (lowerProp === 'position-anchor') needsAnchorReset = true
          chunks.push(`${prop}: ${value}; ${mirrorProp}: ${value}${hasSemi ? ';' : ''}`)
        }
        continue
      }
      if (ANCHOR_FN_PATTERN.test(value)) {
        changed = true
        if (POSITION_RESET_PROPS.has(lowerProp)) needsAnchorReset = true
        addGuarded(ANCHOR_SUPPORTS_QUERY, prop, value)
        continue
      }
    }

    // 2. `subgrid` fallback + `@supports` guard.
    if (lowerProp === 'grid-template-columns' && /^subgrid\b/i.test(value) && !guard.subgridColumns) {
      changed = true
      chunks.push('grid-template-columns: var(--c108-subgrid-columns, max-content minmax(0, 1fr));')
      addGuarded(SUBGRID_COLUMNS_SUPPORTS_QUERY, prop, value)
      continue
    }
    if (lowerProp === 'grid-template-rows' && /^subgrid\b/i.test(value) && !guard.subgridRows) {
      changed = true
      chunks.push('grid-template-rows: var(--c108-subgrid-rows, auto);')
      addGuarded(SUBGRID_ROWS_SUPPORTS_QUERY, prop, value)
      continue
    }

    // 3. `safe` alignment keywords (e.g. `align-self: safe end`, `justify-self: safe var(--align, end)`).
    if (SAFE_ALIGN_PROPS.has(lowerProp) && SAFE_VALUE_PATTERN.test(value)) {
      const fallback = value.replace(/\bsafe\s+/gi, '').trim()
      if (fallback !== value) {
        changed = true
        if (fallback.includes('var(')) {
          chunks.push(`${prop}: ${fallback};`)
          addGuarded(`(${lowerProp}: safe end)`, prop, value)
        } else {
          chunks.push(`${prop}: ${fallback}; ${prop}: ${value}${hasSemi ? ';' : ''}`)
        }
        continue
      }
    }

    // 4. `color-mix()` / `light-dark()` fallbacks.
    if (!valueNeedsFallback(declNoSemi, guard)) {
      chunks.push(rawDecl)
      continue
    }

    const fallback = computeChromium108FallbackValue(value)
    if (fallback === value) {
      chunks.push(rawDecl)
      continue
    }

    changed = true
    // Custom properties fail at computed-value time (IACVT), lightningcss
    // deduplicates consecutive `var(...)` declarations even with a Chrome 108
    // target, and lightningcss rewrites unguarded `light-dark(...)` into
    // `var(--lightningcss-light,...) var(--lightningcss-dark,...)` which fails
    // IACVT wherever `--lightningcss-*` variables are not declared. Guard all
    // three with `@supports` so both the fallback and modern value survive.
    if (prop.startsWith('--') || fallback.includes('var(') || /light-dark\(/i.test(value)) {
      chunks.push(`${prop}: ${fallback};`)
      addGuarded(supportsQueryForValue(value), prop, value)
    } else {
      chunks.push(`${prop}: ${fallback}; ${prop}: ${value}${hasSemi ? ';' : ''}`)
    }
  }

  return { output: chunks.join(''), guardedOverrides, needsAnchorReset, changed }
}

function transformCssBlock(css: string, guard: SupportsGuardState): string {
  const out: string[] = []
  let i = 0

  while (i < css.length) {
    // Copy whitespace and comments.
    if (css[i] === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2)
      const next = end === -1 ? css.length : end + 2
      out.push(css.slice(i, next))
      i = next
      continue
    }
    if (/\s/.test(css.charAt(i))) {
      out.push(css.charAt(i))
      i++
      continue
    }

    // Read prelude until top-level `{` or `;`.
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
      const next = i < css.length ? i + 1 : i
      out.push(css.slice(start, next))
      i = next
      continue
    }

    // Matched `{`: find matching `}`.
    const prelude = css.slice(start, i)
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
    const trimmedPrelude = prelude.trim()

    if (/^@position-try\b/i.test(trimmedPrelude)) {
      if (guard.anchor) {
        out.push(`${prelude}{${body}}`)
      } else {
        out.push(`@supports ${ANCHOR_SUPPORTS_QUERY} { ${trimmedPrelude} {${body}} }`)
      }
      continue
    }

    if (CONTAINER_AT_RULE.test(trimmedPrelude) || /^@starting-style\b/i.test(trimmedPrelude)) {
      const isSupports = /^@supports\b/i.test(trimmedPrelude)
      const isNegatedSupports = isSupports && /^@supports\s+not\b/i.test(trimmedPrelude)
      const nextGuard: SupportsGuardState = {
        colorMix: guard.colorMix || (isSupports && /color-mix\(/i.test(trimmedPrelude)),
        lightDark: guard.lightDark || (isSupports && /light-dark\(/i.test(trimmedPrelude)),
        anchor: guard.anchor || (isSupports && /anchor-name\s*:/i.test(trimmedPrelude)),
        subgridColumns: guard.subgridColumns
          || (isSupports && !isNegatedSupports && /grid-template-columns\s*:\s*subgrid\b/i.test(trimmedPrelude)),
        subgridRows: guard.subgridRows || (isSupports && !isNegatedSupports && /grid-template-rows\s*:\s*subgrid\b/i.test(trimmedPrelude)),
        nthOf: guard.nthOf || (isSupports && /selector\(:nth-(?:last-)?child\(.*?\bof\b/i.test(trimmedPrelude)),
      }
      const inner = transformCssBlock(body, nextGuard)
      out.push(`${prelude}{${inner}}`)
      continue
    }

    if (/^@(?:-webkit-)?keyframes\b/i.test(trimmedPrelude)) {
      const inner = transformCssBlock(body, guard)
      out.push(`${prelude}{${inner}}`)
      continue
    }

    const needsNthOfGuard = !guard.nthOf && NTH_OF_SELECTOR_PATTERN.test(trimmedPrelude)
    if (!blockNeedsTransform(body, guard) && !needsNthOfGuard) {
      out.push(`${prelude}{${body}}`)
      continue
    }

    const { output, guardedOverrides, needsAnchorReset } = splitDeclarations(body, guard)
    const ruleText = `${prelude}{${output}}`
    if (needsNthOfGuard) {
      out.push(`@supports ${NTH_OF_SUPPORTS_QUERY} { ${trimmedPrelude} {${output}} }`)
    } else {
      out.push(ruleText)
    }
    if (needsAnchorReset && !guard.anchor) {
      out.push(`\n@supports not ${ANCHOR_SUPPORTS_QUERY} { ${trimmedPrelude} { inset: auto; inset-block: auto; inset-inline: auto; top: auto; right: auto; bottom: auto; left: auto; max-width: calc(100vw - 24px); max-height: calc(100vh - 24px); } }`)
    }
    for (const [query, overrides] of guardedOverrides) {
      const overrideBody = overrides.map(decl => decl.raw).join(' ')
      const wrappedSelector = needsNthOfGuard
        ? `@supports ${NTH_OF_SUPPORTS_QUERY} { ${trimmedPrelude} { ${overrideBody} } }`
        : `${trimmedPrelude} { ${overrideBody} }`
      out.push(`\n@supports ${query} { ${wrappedSelector} }`)
    }
  }

  return out.join('')
}

/**
 * Add Chromium 108 fallback declarations and `@supports` guards for modern CSS features.
 * @param css - Raw stylesheet text.
 * @returns Transformed stylesheet text with Chromium 108 fallbacks.
 */
export function addChromium108CssFallbacks(css: string): string {
  if (!MODERN_CSS_FEATURE_PATTERN.test(css)) return css
  return transformCssBlock(css, {
    colorMix: false,
    lightDark: false,
    anchor: false,
    subgridColumns: false,
    subgridRows: false,
    nthOf: false,
  })
}
