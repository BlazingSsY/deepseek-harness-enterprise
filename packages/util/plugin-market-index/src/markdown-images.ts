/**
 * Shared CommonMark 0.31.2 + GFM external image sanitizer backed by `mdast-util-from-markdown`.
 * Used by both enterprise-server archive inspection and plugin-market detail loading so parsing
 * never diverges from the client markdown renderer (`DetailDocument`).
 * Kept out of `./versions` and `./source` to preserve client bundle purity.
 * @module @deepseek-ai/dsh-plugin-market-index
 */

import type { Nodes, Root } from 'mdast'
import { fromMarkdown, type Extension as MdastExtension } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { gfm } from 'micromark-extension-gfm'

/** Options for {@link sanitizeExternalMarkdownImages}. */
export interface SanitizeExternalMarkdownImagesOptions {
  /** Optional same-origin URL (e.g. the enterprise market origin) allowed to remain. */
  readonly allowedOrigin?: string
}

interface TextEdit {
  readonly start: number
  readonly end: number
  readonly replacement: string
}

interface TextRange {
  readonly start: number
  readonly end: number
}

interface RawImageEdit {
  readonly start: number
  readonly end: number
  readonly altStart: number
  readonly altEnd: number
}

interface BlockContainer {
  readonly start: number
  readonly end: number
  readonly blockquoteDepth: number
  readonly opaqueRanges: TextRange[]
  readonly inlineCodeRanges: TextRange[]
}

interface TreeView {
  readonly definitions: Map<string, string>
  readonly externalDefIds: Set<string>
  readonly codeRanges: TextRange[]
  readonly opaqueRanges: TextRange[]
  readonly htmlRanges: Array<TextRange & { readonly blockquoteDepth: number }>
  readonly containers: Array<{ readonly start: number; readonly end: number; readonly blockquoteDepth: number }>
}

/** Sort and merge overlapping or adjacent ranges into strictly ascending disjoint intervals in O(n log n). */
function mergeSortedRanges(ranges: readonly TextRange[]): TextRange[] {
  if (ranges.length <= 1) return ranges.map(range => ({ start: range.start, end: range.end }))
  const sorted = [...ranges].sort((left, right) => left.start - right.start || right.end - left.end)
  const merged: TextRange[] = []
  let current = sorted[0] as TextRange
  for (let i = 1; i < sorted.length; i += 1) {
    const next = sorted[i] as TextRange
    if (next.start <= current.end) {
      if (next.end > current.end) current = { start: current.start, end: next.end }
    } else {
      merged.push(current)
      current = next
    }
  }
  merged.push(current)
  return merged
}

/** Intersect two ascending disjoint range arrays in strictly O(n) two-pointer time. */
function intersectRanges(a: readonly TextRange[], b: readonly TextRange[]): TextRange[] {
  if (a.length === 0 || b.length === 0) return []
  const result: TextRange[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    const ra = a[i] as TextRange
    const rb = b[j] as TextRange
    const start = ra.start > rb.start ? ra.start : rb.start
    const end = ra.end < rb.end ? ra.end : rb.end
    if (start < end) result.push({ start, end })
    if (ra.end < rb.end) i += 1
    else j += 1
  }
  return result
}

/** Slice ascending disjoint ranges overlapping `[start, end)` in O(log n + k). */
function sliceRanges(ranges: readonly TextRange[], start: number, end: number): TextRange[] {
  if (ranges.length === 0 || start >= end) return []
  let lo = 0
  let hi = ranges.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if ((ranges[mid] as TextRange).end <= start) lo = mid + 1
    else hi = mid
  }
  const result: TextRange[] = []
  for (let idx = lo; idx < ranges.length; idx += 1) {
    const range = ranges[idx] as TextRange
    if (range.start >= end) break
    const s = range.start > start ? range.start : start
    const e = range.end < end ? range.end : end
    if (s < e) result.push({ start: s, end: e })
  }
  return result
}

/** Subtract sorted disjoint `subtract` ranges from sorted disjoint `base` ranges in strictly O(n). */
function subtractRanges(base: readonly TextRange[], subtract: readonly TextRange[]): TextRange[] {
  if (base.length === 0 || subtract.length === 0) return [...base]
  const result: TextRange[] = []
  let j = 0
  for (const r of base) {
    let cursor = r.start
    while (j < subtract.length && (subtract[j] as TextRange).end <= cursor) j += 1
    let k = j
    while (k < subtract.length && (subtract[k] as TextRange).start < r.end) {
      const sub = subtract[k] as TextRange
      if (sub.start > cursor) result.push({ start: cursor, end: sub.start })
      if (sub.end > cursor) cursor = sub.end
      k += 1
    }
    if (cursor < r.end) result.push({ start: cursor, end: r.end })
  }
  return result
}

const MAX_PASSES = 3
const MAX_ALT_SANITIZE_DEPTH = 2
const EXTERNAL_IMAGE_PREFIX_RE = /^(?:https?:[\\/]|\/\/|\/\\|\\\/|\\\\)/iu
const HTML_IMG_TAG_START_RE = /^<img(?=[\s/>])/iu
const HTML_ENTITY_RE = /&(?:#0*(\d{1,7});?|#[xX]0*([0-9a-fA-F]{1,6});?|([a-zA-Z][a-zA-Z0-9]{1,15});)/gu
const MD_DEST_DECODE_RE = new RegExp(
  '\\\\([!"#$%&\'()*+,\\-./:;<=>?@[\\\\\\]^_`{|}~])|&(?:#0*(\\d{1,7});?|#[xX]0*([0-9a-fA-F]{1,6});?|([a-zA-Z][a-zA-Z0-9]{1,15});)',
  'gu',
)
const MD_BACKSLASH_UNESCAPE_RE = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/gu
const ESCAPE_PLAIN_ALT_RE = /([\\[\]()<>!`])/gu
const CONTROL_AND_SPACE_RE = /[\u0000-\u0020\u007f]+/gu
const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  colon: ':',
  comma: ',',
  sol: '/',
  bsol: '\\',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  tab: '\t',
  newline: '\n',
  num: '#',
  quest: '?',
  period: '.',
}

/**
 * Build a strictly O(n) micromark + mdast extension set derived from GFM:
 * - Keeps CommonMark 0.31.2 block parsing, definitions, code fences, inline code spans, HTML comments/tags,
 *   angle autolinks, plus GFM tables, footnote definitions, strikethrough, and task list checkboxes.
 * - Drops `gfmAutolinkLiteral` (upstream `previousUnbalanced` fails to memoize `result === true`, causing O(n²)
 *   rescans after any unclosed `[`/`![`), text-level `gfmFootnoteCall`/`gfmPotentialFootnoteCall` (same O(n²)
 *   backward scan), and core `labelStartImage`/`labelStartLink`/`labelEnd` (which are replaced by the strictly
 *   O(n) stack-based CommonMark label scanner below so nested/unclosed `![...]` inputs never stall).
 */
const RAW_GFM_EXTENSION = gfm()
const SAFE_GFM_TEXT: NonNullable<typeof RAW_GFM_EXTENSION.text> = {}
if (RAW_GFM_EXTENSION.text !== undefined) {
  for (const [code, value] of Object.entries(RAW_GFM_EXTENSION.text)) {
    const constructs = (Array.isArray(value) ? value : value === undefined ? [] : [value]).filter(
      construct => construct.name === 'strikethrough' || construct.name === 'tasklistCheck',
    )
    if (constructs.length > 0) SAFE_GFM_TEXT[Number(code)] = constructs
  }
}
/**
 * Work around upstream `micromark@4.0.2` keeping disabled constructs inside `parser.constructs.text`:
 * `atBreak` ignores `disable.null`, splitting runs at `!`, `[`, `]`, `*`, `_`, `~` into adjacent `data` tokens
 * that trigger O(n²) `events.splice()` calls inside `resolveAllText` when interleaved with escapes/entities.
 * Runs once on the fresh per-parse `this.parser.constructs.text` object without mutating shared defaults.
 */
const STRIP_DISABLED_TEXT_CONSTRUCTS: typeof RAW_GFM_EXTENSION = {
  document: {
    null: [
      {
        name: 'stripDisabledTextConstructs',
        tokenize(_effects, _ok, nok) {
          const textConstructs = this.parser.constructs.text
          if (33 in textConstructs) {
            delete textConstructs[33]
            delete textConstructs[93]
            delete textConstructs[42]
            delete textConstructs[95]
            delete textConstructs[126]
            const bracket = textConstructs[91]
            if (bracket !== undefined) {
              const list = Array.isArray(bracket) ? bracket : [bracket]
              const kept = list.filter(item => item.name === 'tasklistCheck')
              if (kept.length > 0) textConstructs[91] = kept
              else delete textConstructs[91]
            }
          }
          return nok
        },
      },
    ],
  },
}
const SAFE_GFM_EXTENSIONS: typeof RAW_GFM_EXTENSION[] = [
  {
    ...RAW_GFM_EXTENSION,
    text: SAFE_GFM_TEXT,
  },
  STRIP_DISABLED_TEXT_CONSTRUCTS,
  {
    disable: {
      null: ['labelStartImage', 'labelStartLink', 'labelEnd', 'attention', 'strikethrough'],
    },
  },
]
const SAFE_GFM_MDAST_EXTENSIONS: MdastExtension[] = gfmFromMarkdown().flatMap((ext) => {
  if (ext.transforms !== null && ext.transforms !== undefined && ext.transforms.length > 0) return []
  if (ext.enter !== null && ext.enter !== undefined && 'gfmFootnoteCall' in ext.enter) {
    const enter = { ...ext.enter }
    delete enter.gfmFootnoteCall
    delete enter.gfmFootnoteCallString
    const exit = ext.exit === undefined ? undefined : { ...ext.exit }
    if (exit !== undefined) {
      delete exit.gfmFootnoteCall
      delete exit.gfmFootnoteCallString
    }
    return [{ ...ext, enter, ...(exit === undefined ? {} : { exit }) }]
  }
  return [ext]
})

/** Check whether a UTF-16 code unit blocks single-dollar math delimiters (matches client `math.ts` `barsSingleDollar`). */
function barsSingleDollarCode(code: number | null): boolean {
  if (code === null || Number.isNaN(code)) return false
  return (code >= 0x30 && code <= 0x39)
    || (code >= 0x41 && code <= 0x5a)
    || (code >= 0x61 && code <= 0x7a)
    || code === 0x60
    || code === 0x5c
}

/** Check whether a UTF-16 code unit is Unicode/ASCII whitespace inside a TeX formula. */
function isMathWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d
    || code === 0x0c || code === 0x0b || code === 0xa0
    || (code >= 0x1680 && /\s/u.test(String.fromCharCode(code)))
}

/** Check whether only spaces and tabs remain before a line ending or EOF. */
function endsMathLineAfter(source: string, index: number): boolean {
  let end = index
  while (end < source.length) {
    const ch = source.charCodeAt(end)
    if (ch !== 0x20 && ch !== 0x09) break
    end += 1
  }
  if (end >= source.length) return true
  const ch = source.charCodeAt(end)
  return ch === 0x0a || ch === 0x0d
}

/** Count enclosing blockquote markers on the line containing the opening `$$`. */
function mathQuoteDepthAt(source: string, from: number): number {
  let depth = 0
  let at = from - 3
  while (at >= 0) {
    const ch = source.charCodeAt(at)
    if (ch === 0x0a || ch === 0x0d) break
    if (ch === 0x3e) depth += 1
    at -= 1
  }
  return depth
}

interface DollarRunInfo {
  readonly start: number
  readonly end: number
  readonly length: number
  readonly afterCode: number
}

interface MathScanGap {
  readonly ok: boolean
  readonly hasContent: boolean
}

/**
 * Inspect the gap between two dollar runs in a paragraph for non-whitespace content and hard line breaks
 * (two or more spaces or a lone backslash directly before a line ending), matching client `math.ts`.
 */
function inspectInlineMathGap(source: string, start: number, end: number): MathScanGap {
  let hasContent = false
  let trailingSpaces = 0
  let afterLoneBackslash = false
  for (let idx = start; idx < end; idx += 1) {
    const ch = source.charCodeAt(idx)
    if (ch === 0x0a || ch === 0x0d) {
      if (trailingSpaces > 1 || afterLoneBackslash) return { ok: false, hasContent }
      trailingSpaces = 0
      afterLoneBackslash = false
      continue
    }
    if (ch === 0x5c) {
      if (idx + 1 < end) {
        const next = source.charCodeAt(idx + 1)
        if (next === 0x0a || next === 0x0d) {
          afterLoneBackslash = true
          trailingSpaces = 0
          continue
        }
        afterLoneBackslash = false
        trailingSpaces = 0
        hasContent = true
        idx += 1
        continue
      }
      afterLoneBackslash = true
      trailingSpaces = 0
      continue
    }
    trailingSpaces = ch === 0x20 ? trailingSpaces + 1 : 0
    afterLoneBackslash = false
    if (!isMathWhitespace(ch)) hasContent = true
  }
  return { ok: true, hasContent }
}

/**
 * Build a strictly O(n) micromark extension mirroring the client `DetailDocument` `math()` grammar
 * for `$$...$$` / `\[...\]` display math and `$...$` / `$$...$$` / `\(...\)` inline math (without pulling KaTeX
 * into the index utility). Math nodes are tokenized solely to keep formula delimiters from opening fake fences,
 * code spans, or HTML comments; `collectEdits` still scans their content for external images.
 */
function createSafeMathExtension(source: string): typeof RAW_GFM_EXTENSION {
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source
  const dollarRuns: DollarRunInfo[] = []
  const parenOpens: number[] = []
  const parenCloses: number[] = []
  const inlineBadBreaks: number[] = []
  let hasBracketClose = false
  let scan = 0
  let trailingSpaces = 0
  let afterLoneBackslash = false
  while (scan < text.length) {
    const ch = text.charCodeAt(scan)
    if (ch === 0x0a || ch === 0x0d) {
      const eolStart = scan
      const eolLen = ch === 0x0d && scan + 1 < text.length && text.charCodeAt(scan + 1) === 0x0a ? 2 : 1
      if (trailingSpaces > 1 || afterLoneBackslash) {
        inlineBadBreaks.push(eolStart)
      } else {
        let probe = eolStart + eolLen
        while (probe < text.length && (text.charCodeAt(probe) === 0x20 || text.charCodeAt(probe) === 0x09)) probe += 1
        if (probe < text.length && (text.charCodeAt(probe) === 0x0a || text.charCodeAt(probe) === 0x0d)) {
          inlineBadBreaks.push(eolStart)
        }
      }
      trailingSpaces = 0
      afterLoneBackslash = false
      scan += eolLen
      continue
    }
    if (ch === 0x5c && scan + 1 < text.length) {
      const next = text.charCodeAt(scan + 1)
      if (next === 0x0a || next === 0x0d) {
        afterLoneBackslash = true
        trailingSpaces = 0
        scan += 1
        continue
      }
      if (next === 0x28) {
        parenOpens.push(scan)
      } else if (next === 0x29) {
        parenCloses.push(scan)
      } else if (next === 0x5d) {
        hasBracketClose = true
      }
      trailingSpaces = 0
      afterLoneBackslash = false
      scan += 2
      continue
    }
    if (ch === 0x24) {
      const start = scan
      while (scan < text.length && text.charCodeAt(scan) === 0x24) scan += 1
      dollarRuns.push({
        start,
        end: scan,
        length: scan - start,
        afterCode: scan < text.length ? text.charCodeAt(scan) : Number.NaN,
      })
      trailingSpaces = 0
      afterLoneBackslash = false
      continue
    }
    trailingSpaces = ch === 0x20 ? trailingSpaces + 1 : 0
    afterLoneBackslash = false
    scan += 1
  }

  const failedSingle = new Uint8Array(dollarRuns.length)
  const failedDouble = new Uint8Array(dollarRuns.length)
  const flowFailEnd = new Map<number, number>()
  const flowParaFailEnd = new Map<number, number>()
  const bracketFailEnd = new Map<number, number>()
  const bracketParaFailEnd = new Map<number, number>()
  let parenEmptyUntil = -1

  const lowerBound = (arr: readonly number[], target: number): number => {
    let lo = 0
    let hi = arr.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if ((arr[mid] as number) < target) lo = mid + 1
      else hi = mid
    }
    return lo
  }

  const findDollarRunIndex = (offset: number): number => {
    let lo = 0
    let hi = dollarRuns.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1
      const item = dollarRuns[mid] as DollarRunInfo
      if (offset < item.start) hi = mid - 1
      else if (offset > item.start) lo = mid + 1
      else return mid
    }
    return -1
  }

  const delimitersOwnLines = (from: number, closing: number): boolean => {
    let openIdx = from
    while (openIdx < closing) {
      const ch = text.charCodeAt(openIdx)
      if (ch === 0x0a || ch === 0x0d) break
      if (ch !== 0x20 && ch !== 0x09) return false
      openIdx += 1
    }
    if (openIdx >= closing) return false
    const limit = mathQuoteDepthAt(text, from)
    let at = Math.max(text.lastIndexOf('\n', closing - 1), text.lastIndexOf('\r', closing - 1)) + 1
    let depth = 0
    while (at < closing) {
      const ch = text.charCodeAt(at)
      if (ch === 0x20 || ch === 0x09) {
        at += 1
      } else if (ch === 0x3e && depth < limit) {
        depth += 1
        at += 1
      } else {
        return false
      }
    }
    return at === closing
  }

  const findDisplayClosing = (
    from: number,
    quoteDepth: number,
    withinParagraph: boolean,
    kind: 'dollar' | 'bracket',
  ): number => {
    const failMap = kind === 'dollar'
      ? (withinParagraph ? flowParaFailEnd : flowFailEnd)
      : (withinParagraph ? bracketParaFailEnd : bracketFailEnd)
    const cachedFailEnd = failMap.get(quoteDepth)
    if (cachedFailEnd !== undefined && from < cachedFailEnd) return -1

    let blankSoFar = false
    let markers = quoteDepth
    let hasContent = false
    for (let index = from; index < text.length; index += 1) {
      const ch = text.charCodeAt(index)
      if (ch === 0x0a || ch === 0x0d) {
        if (blankSoFar && withinParagraph) {
          failMap.set(quoteDepth, index)
          return -1
        }
        if (ch === 0x0d && index + 1 < text.length && text.charCodeAt(index + 1) === 0x0a) index += 1
        blankSoFar = true
        markers = 0
        continue
      }
      if (ch === 0x3e && markers < quoteDepth) {
        markers += 1
      } else if (ch !== 0x20 && ch !== 0x09) {
        blankSoFar = false
        if (!(kind === 'bracket' && ch === 0x5c) && !(kind === 'dollar' && ch === 0x24)) {
          hasContent = true
        }
      }
      if (ch === 0x5c) {
        const next = index + 1 < text.length ? text.charCodeAt(index + 1) : Number.NaN
        if (kind === 'bracket' && next === 0x5d) {
          if (hasContent && endsMathLineAfter(text, index + 2)) return index
          return -1
        }
        if (kind === 'bracket' && next === 0x5b) {
          return -1
        }
        hasContent = true
        if (next !== 0x0a && next !== 0x0d) {
          index += 1
        }
        continue
      }
      if (kind === 'dollar' && ch === 0x24) {
        let end = index + 1
        while (end < text.length && text.charCodeAt(end) === 0x24) end += 1
        const runLen = end - index
        if (runLen === 2) {
          if (hasContent && endsMathLineAfter(text, end)) return index
          return -1
        }
        if (runLen > 2) {
          failMap.set(quoteDepth, end)
          return -1
        }
        hasContent = true
        index = end - 1
      }
    }
    failMap.set(quoteDepth, text.length)
    return -1
  }

  const findParenthesisClosing = (openOffset: number): number => {
    const from = openOffset + 2
    if (from < parenEmptyUntil) return -1
    const closeIdx = lowerBound(parenCloses, from)
    if (closeIdx >= parenCloses.length) {
      parenEmptyUntil = text.length
      return -1
    }
    const closing = parenCloses[closeIdx] as number
    const nestedOpenIdx = lowerBound(parenOpens, from)
    if (nestedOpenIdx < parenOpens.length && (parenOpens[nestedOpenIdx] as number) < closing) {
      return -1
    }
    const badIdx = lowerBound(inlineBadBreaks, from)
    if (badIdx < inlineBadBreaks.length && (inlineBadBreaks[badIdx] as number) < closing) {
      return -1
    }
    let hasContent = false
    for (let pos = from; pos < closing; pos += 1) {
      if (!isMathWhitespace(text.charCodeAt(pos))) {
        hasContent = true
        break
      }
    }
    if (!hasContent) {
      parenEmptyUntil = Math.max(parenEmptyUntil, closing)
      return -1
    }
    return closing
  }

  const findInlineClosing = (offset: number, length: 1 | 2): number => {
    const runIdx = findDollarRunIndex(offset)
    if (runIdx === -1) return -1
    const run = dollarRuns[runIdx] as DollarRunInfo
    if (run.length !== length) return -1
    const failed = length === 1 ? failedSingle : failedDouble
    if (failed[runIdx] === 1) return -1

    let hasContent = false
    let prevEnd = run.end
    for (let j = runIdx + 1; j < dollarRuns.length; j += 1) {
      const nextRun = dollarRuns[j] as DollarRunInfo
      const gap = inspectInlineMathGap(text, prevEnd, nextRun.start)
      if (!gap.ok) {
        for (let k = runIdx; k < j; k += 1) failed[k] = 1
        return -1
      }
      if (gap.hasContent) hasContent = true
      if (nextRun.length > length) {
        for (let k = runIdx; k <= j; k += 1) failed[k] = 1
        return -1
      }
      if (nextRun.length === length) {
        if (!hasContent) return -1
        if (length === 1) {
          const after = nextRun.afterCode
          const atLineEndBackslash = after === 0x5c
            && (nextRun.end + 1 >= text.length
              || text.charCodeAt(nextRun.end + 1) === 0x0a
              || text.charCodeAt(nextRun.end + 1) === 0x0d)
          if (!atLineEndBackslash && barsSingleDollarCode(after)) return -1
        }
        return nextRun.start
      }
      hasContent = true
      prevEnd = nextRun.end
    }
    for (let k = runIdx; k < dollarRuns.length; k += 1) failed[k] = 1
    return -1
  }

  const isLineEndingCode = (code: number | null): boolean => code === -5 || code === -4 || code === -3
  type MicromarkState = (code: number | null) => MicromarkState | undefined
  type FlowConstruct = Extract<NonNullable<NonNullable<typeof RAW_GFM_EXTENSION.flow>[number]>, { tokenize: unknown }>
  type MicromarkEffects = Parameters<FlowConstruct['tokenize']>[0]

  const makeTextValueState = (
    effects: MicromarkEffects,
    currentOffset: () => number,
    closingOffset: () => number,
    onBoundary: MicromarkState,
  ): MicromarkState => {
    const consume: MicromarkState = (code) => {
      if (code === null || isLineEndingCode(code) || currentOffset() === closingOffset()) {
        effects.exit('mathValue' as 'codeTextData')
        return onBoundary(code)
      }
      effects.consume(code)
      return consume
    }
    return consume
  }

  const makeDisplayFlowConstruct = (
    name: string,
    openFirst: number,
    openSecond: number,
    closeFirst: number,
    closeSecond: number,
    kind: 'dollar' | 'bracket',
  ): FlowConstruct => ({
    name,
    concrete: true,
    tokenize(effects, ok, nok) {
      const endsParagraph = this.interrupt === true
      const openOffset = this.now().offset
      let closing = -1
      let ownLines = false
      const currentOffset = (): number => this.now().offset
      const enterFlow: MicromarkState = (code) => {
        if (code !== openFirst) return nok(code)
        effects.enter('mathFlow' as 'codeFenced')
        effects.enter('mathDelimiter' as 'codeFencedFenceSequence')
        effects.consume(code)
        return second
      }
      const second: MicromarkState = (code) => {
        if (code !== openSecond) return nok(code)
        effects.consume(code)
        effects.exit('mathDelimiter' as 'codeFencedFenceSequence')
        const from = openOffset + 2
        if (kind === 'dollar' && from < text.length && text.charCodeAt(from) === 0x24) return nok(code)
        const quoteDepth = mathQuoteDepthAt(text, from)
        const beforeBlank = findDisplayClosing(from, quoteDepth, true, kind)
        closing = beforeBlank !== -1
          ? beforeBlank
          : (endsParagraph ? -1 : findDisplayClosing(from, quoteDepth, false, kind))
        if (closing === -1) return nok(code)
        ownLines = beforeBlank !== -1 && delimitersOwnLines(from, beforeBlank)
        return next
      }
      const next: MicromarkState = (code) => {
        if (code === null) return nok(code)
        if (isLineEndingCode(code)) {
          effects.enter('lineEnding')
          effects.consume(code)
          effects.exit('lineEnding')
          return afterLineEnding
        }
        if (currentOffset() === closing && code === closeFirst) {
          effects.enter('mathDelimiter' as 'codeFencedFenceSequence')
          effects.consume(code)
          return closeEnd
        }
        effects.enter('mathValue' as 'codeFlowValue')
        return value(code)
      }
      const afterLineEnding: MicromarkState = (code) => {
        if (!ownLines && this.parser.lazy[this.now().line] === true) return nok(code)
        if (code === 0x20 || code === -2 || code === -1) {
          effects.enter('linePrefix')
          return consumePrefix(code)
        }
        return next(code)
      }
      const consumePrefix: MicromarkState = (code) => {
        if (code === 0x20 || code === -2 || code === -1) {
          effects.consume(code)
          return consumePrefix
        }
        effects.exit('linePrefix')
        return next(code)
      }
      const value: MicromarkState = (code) => {
        if (code === null || isLineEndingCode(code) || currentOffset() === closing) {
          effects.exit('mathValue' as 'codeFlowValue')
          return next(code)
        }
        effects.consume(code)
        return value
      }
      const closeEnd: MicromarkState = (code) => {
        if (code !== closeSecond) return nok(code)
        effects.consume(code)
        effects.exit('mathDelimiter' as 'codeFencedFenceSequence')
        effects.exit('mathFlow' as 'codeFenced')
        return trailingSpace
      }
      const trailingSpace: MicromarkState = (code) => {
        if (code === 0x20 || code === -2 || code === -1) {
          effects.enter('whitespace')
          return consumeTrailing(code)
        }
        return ok(code)
      }
      const consumeTrailing: MicromarkState = (code) => {
        if (code === 0x20 || code === -2 || code === -1) {
          effects.consume(code)
          return consumeTrailing
        }
        effects.exit('whitespace')
        return ok(code)
      }
      return enterFlow
    },
  })

  const flow: NonNullable<typeof RAW_GFM_EXTENSION.flow> = {}
  const textExt: NonNullable<typeof RAW_GFM_EXTENSION.text> = {}
  if (dollarRuns.length >= 2) {
    flow[36] = makeDisplayFlowConstruct('safeMathDollarFlow', 0x24, 0x24, 0x24, 0x24, 'dollar')
    textExt[36] = {
      name: 'safeMathDollarText',
      previous(code) {
        return code !== 0x24 || this.events.at(-1)?.[1].type === 'characterEscape'
      },
      tokenize(effects, ok, nok) {
        const before = this.previous
        const openOffset = this.now().offset
        let closing = -1
        let targetLength: 1 | 2 = 1
        const currentOffset = (): number => this.now().offset
        const start: MicromarkState = (code) => {
          if (code !== 0x24) return nok(code)
          effects.enter('mathText' as 'codeText')
          effects.enter('mathDelimiter' as 'codeTextSequence')
          effects.consume(code)
          return afterFirst
        }
        const afterFirst: MicromarkState = (code) => {
          if (code === 0x24) {
            targetLength = 2
            effects.consume(code)
            return afterSecond
          }
          effects.exit('mathDelimiter' as 'codeTextSequence')
          if (barsSingleDollarCode(before)) return nok(code)
          closing = findInlineClosing(openOffset, 1)
          if (closing === -1) return nok(code)
          return next(code)
        }
        const afterSecond: MicromarkState = (code) => {
          if (code === 0x24) return nok(code)
          effects.exit('mathDelimiter' as 'codeTextSequence')
          closing = findInlineClosing(openOffset, 2)
          if (closing === -1) return nok(code)
          return next(code)
        }
        const next: MicromarkState = (code) => {
          if (code === null) return nok(code)
          if (isLineEndingCode(code)) {
            effects.enter('lineEnding')
            effects.consume(code)
            effects.exit('lineEnding')
            return next
          }
          if (currentOffset() === closing) {
            effects.enter('mathDelimiter' as 'codeTextSequence')
            effects.consume(code)
            if (targetLength === 2) return closeSecond
            effects.exit('mathDelimiter' as 'codeTextSequence')
            effects.exit('mathText' as 'codeText')
            return ok
          }
          effects.enter('mathValue' as 'codeTextData')
          return value(code)
        }
        const value = makeTextValueState(effects, currentOffset, () => closing, next)
        const closeSecond: MicromarkState = (code) => {
          if (code !== 0x24) return nok(code)
          effects.consume(code)
          effects.exit('mathDelimiter' as 'codeTextSequence')
          effects.exit('mathText' as 'codeText')
          return ok
        }
        return start
      },
    }
  }
  if (hasBracketClose) {
    flow[92] = makeDisplayFlowConstruct('safeMathBracketFlow', 0x5c, 0x5b, 0x5c, 0x5d, 'bracket')
  }
  if (parenCloses.length > 0) {
    textExt[92] = {
      name: 'safeMathParenthesisText',
      previous(code) {
        return code !== 0x5c || this.events.at(-1)?.[1].type === 'characterEscape'
      },
      tokenize(effects, ok, nok) {
        const openOffset = this.now().offset
        let closing = -1
        const currentOffset = (): number => this.now().offset
        const start: MicromarkState = (code) => {
          if (code !== 0x5c || openOffset + 1 >= text.length || text.charCodeAt(openOffset + 1) !== 0x28) {
            return nok(code)
          }
          closing = findParenthesisClosing(openOffset)
          if (closing === -1) return nok(code)
          effects.enter('mathText' as 'codeText')
          effects.enter('mathDelimiter' as 'codeTextSequence')
          effects.consume(code)
          return afterSlash
        }
        const afterSlash: MicromarkState = (code) => {
          if (code !== 0x28) return nok(code)
          effects.consume(code)
          effects.exit('mathDelimiter' as 'codeTextSequence')
          return next
        }
        const next: MicromarkState = (code) => {
          if (code === null) return nok(code)
          if (isLineEndingCode(code)) {
            effects.enter('lineEnding')
            effects.consume(code)
            effects.exit('lineEnding')
            return next
          }
          if (currentOffset() === closing && code === 0x5c) {
            effects.enter('mathDelimiter' as 'codeTextSequence')
            effects.consume(code)
            return closeParen
          }
          effects.enter('mathValue' as 'codeTextData')
          return value(code)
        }
        const value = makeTextValueState(effects, currentOffset, () => closing, next)
        const closeParen: MicromarkState = (code) => {
          if (code !== 0x29) return nok(code)
          effects.consume(code)
          effects.exit('mathDelimiter' as 'codeTextSequence')
          effects.exit('mathText' as 'codeText')
          return ok
        }
        return start
      },
    }
  }
  return { flow, text: textExt }
}

/** Compile `mathFlow` and `mathText` tokens into opaque `math` / `inlineMath` mdast nodes. */
const SAFE_MATH_MDAST_EXTENSION: MdastExtension = {
  enter: {
    mathFlow(token) {
      this.enter({ type: 'math' as 'code', value: '' }, token)
    },
    mathText(token) {
      this.enter({ type: 'inlineMath' as 'inlineCode', value: '' }, token)
    },
  },
  exit: {
    mathFlow(token) {
      this.exit(token)
    },
    mathText(token) {
      this.exit(token)
    },
  },
}

/** Normalize a link reference identifier identically to `micromark-util-normalize-identifier`. */
function normalizeIdentifier(value: string): string {
  return value
    .replace(/[\t\n\r ]+/gu, ' ')
    .replace(/^ | $/gu, '')
    .toLowerCase()
    .toUpperCase()
}

/** Decode a single matched HTML entity group to its Unicode character, or return the raw match. */
function decodeEntityGroup(
  full: string,
  dec: string | undefined,
  hex: string | undefined,
  named: string | undefined,
): string {
  if (dec !== undefined) {
    const cp = Number.parseInt(dec, 10)
    return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '\ufffd'
  }
  if (hex !== undefined) {
    const cp = Number.parseInt(hex, 16)
    return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '\ufffd'
  }
  if (named !== undefined) {
    const mapped = NAMED_HTML_ENTITIES[named.toLowerCase()]
    if (mapped !== undefined) return mapped
  }
  return full
}

/** Decode HTML numeric (including leading zeros and missing semicolons) and named entities in one linear pass. */
function decodeHtmlEntities(input: string): string {
  return input.replace(HTML_ENTITY_RE, decodeEntityGroup)
}

/** Decode CommonMark Markdown destination backslash escapes and HTML entities in one linear pass. */
function decodeMarkdownDestination(input: string): string {
  return input.replace(
    MD_DEST_DECODE_RE,
    (full, escaped: string | undefined, dec: string | undefined, hex: string | undefined, named: string | undefined) => {
      if (escaped !== undefined) return escaped
      return decodeEntityGroup(full, dec, hex, named)
    },
  )
}

/** Normalize an already-mdast-decoded URL by stripping ASCII control characters and whitespace. */
function normalizeDecodedUrl(url: string): string {
  return url.trim().replace(CONTROL_AND_SPACE_RE, '')
}

/** Decode an HTML attribute URL value (entities + ASCII control/whitespace only; no Markdown backslash unescaping). */
function decodeHtmlAttributeUrl(raw: string): string {
  return decodeHtmlEntities(raw.trim()).replace(CONTROL_AND_SPACE_RE, '')
}

/** Unescape CommonMark 0.31.2 §2.4 ASCII punctuation backslash escapes (matching mdast `node.alt`). */
function unescapeMarkdownBackslashes(input: string): string {
  return input.replace(MD_BACKSLASH_UNESCAPE_RE, '$1')
}

/** Escape characters that could reopen Markdown links/images or raw HTML tags when emitting plain alt text. */
function escapePlainAltText(alt: string): string {
  return alt.replace(ESCAPE_PLAIN_ALT_RE, '\\$1')
}

/** Normalize an optional allowed origin URL to its serialized origin, ignoring opaque origins. */
function normalizeAllowedOrigin(allowedOrigin: string | undefined): string | undefined {
  if (allowedOrigin === undefined || !URL.canParse(allowedOrigin)) return undefined
  const origin = new URL(allowedOrigin).origin
  return origin === 'null' ? undefined : origin
}

/**
 * Determine whether a decoded image destination points to an external network origin.
 * Backslash protocol variants (WHATWG URL coercion) are always rejected even when `allowedOrigin` is provided.
 */
function isExternalDecodedImageUrl(decodedUrl: string, normalizedOrigin: string | undefined): boolean {
  const candidate = decodedUrl.trim()
  if (candidate === '' || !EXTERNAL_IMAGE_PREFIX_RE.test(candidate)) return false
  if (candidate.includes('\\')) return true
  if (normalizedOrigin !== undefined && URL.canParse(candidate, normalizedOrigin)) {
    const resolvedOrigin = new URL(candidate, normalizedOrigin).origin
    if (resolvedOrigin !== 'null' && resolvedOrigin === normalizedOrigin) return false
  }
  return true
}

/** Check whether any comma-separated candidate in an HTML `srcset` attribute targets an external origin. */
function hasExternalSrcsetCandidate(rawValue: string, normalizedOrigin: string | undefined): boolean {
  // HTML5 entities such as `&#44;`, `&#x2c;`, or `&comma;` must decode before splitting candidates on `,`.
  const decodedValue = decodeHtmlEntities(rawValue)
  for (const candidate of decodedValue.split(',')) {
    const trimmed = candidate.trimStart()
    if (trimmed === '') continue
    let urlEnd = 0
    while (urlEnd < trimmed.length && !/\s/u.test(trimmed[urlEnd] as string)) urlEnd += 1
    const urlToken = trimmed.slice(0, urlEnd).replace(CONTROL_AND_SPACE_RE, '')
    if (urlToken !== '' && isExternalDecodedImageUrl(urlToken, normalizedOrigin)) return true
  }
  return false
}

/** Inspect all `src`/`srcset` attributes and the first `alt` attribute on an HTML `<img ...>` tag in one linear pass. */
function parseHtmlImgTag(
  tag: string,
  normalizedOrigin: string | undefined,
): { readonly hasExternalSrc: boolean; readonly alt: string | undefined } {
  let idx = 4
  const limit = tag.endsWith('>') ? tag.length - 1 : tag.length
  let hasExternalSrc = false
  let alt: string | undefined
  while (idx < limit) {
    const iterStart = idx
    while (idx < limit && /[\s/]/u.test(tag[idx] as string)) idx += 1
    if (idx >= limit) break
    const nameStart = idx
    while (idx < limit && !/[\s=/>]/u.test(tag[idx] as string)) idx += 1
    if (idx === nameStart) {
      idx += 1
      continue
    }
    const name = tag.slice(nameStart, idx).toLowerCase()
    while (idx < limit && /\s/u.test(tag[idx] as string)) idx += 1
    let value = ''
    if (idx < limit && tag[idx] === '=') {
      idx += 1
      while (idx < limit && /\s/u.test(tag[idx] as string)) idx += 1
      if (idx < limit && (tag[idx] === '"' || tag[idx] === '\'')) {
        const quote = tag[idx] as string
        idx += 1
        const valStart = idx
        while (idx < limit && tag[idx] !== quote) idx += 1
        value = tag.slice(valStart, idx)
        if (idx < limit) idx += 1
      } else {
        const valStart = idx
        while (idx < limit && !/\s/u.test(tag[idx] as string)) idx += 1
        value = tag.slice(valStart, idx)
        if (value.endsWith('/') && idx === limit) value = value.slice(0, -1)
      }
    }
    if (name === 'src' && isExternalDecodedImageUrl(decodeHtmlAttributeUrl(value), normalizedOrigin)) {
      hasExternalSrc = true
    } else if (name === 'srcset' && hasExternalSrcsetCandidate(value, normalizedOrigin)) {
      hasExternalSrc = true
    } else if (name === 'alt' && alt === undefined) {
      alt = value
    }
    if (idx <= iterStart) idx = iterStart + 1
  }
  return { hasExternalSrc, alt }
}

/** Strip up to `blockquoteDepth` leading `[ \t]*>[ \t]?` continuation markers after each line ending (supports nested lists). */
function stripBlockquoteContinuation(slice: string, blockquoteDepth: number): string {
  if (blockquoteDepth <= 0 || !slice.includes('>')) return slice
  return slice.replace(new RegExp(`(\\r\\n|\\r|\\n)(?:[ \\t]*>[ \\t]?){1,${blockquoteDepth}}`, 'gu'), '$1')
}

/** Skip up to `blockquoteDepth` leading `[ \t]*>[ \t]?` continuation markers starting at `idx` (supports nested lists). */
function skipBlockquotePrefixAt(input: string, idx: number, blockquoteDepth: number): number {
  let cursor = idx
  let skipped = 0
  while (skipped < blockquoteDepth && cursor < input.length) {
    let probe = cursor
    while (probe < input.length && (input.charCodeAt(probe) === 0x20 || input.charCodeAt(probe) === 0x09)) probe += 1
    if (probe < input.length && input.charCodeAt(probe) === 0x3e) {
      probe += 1
      if (probe < input.length && (input.charCodeAt(probe) === 0x20 || input.charCodeAt(probe) === 0x09)) probe += 1
      cursor = probe
      skipped += 1
    } else {
      break
    }
  }
  return cursor
}

/** Check whether a line-leading `>` at `gtIdx` looks like a blockquote continuation before an HTML attribute or slash. */
function isProbableBlockquoteContinuationGt(input: string, lineStart: number, gtIdx: number): boolean {
  let probe = lineStart
  while (probe < gtIdx && (input.charCodeAt(probe) === 0x20 || input.charCodeAt(probe) === 0x09)) probe += 1
  if (probe !== gtIdx || gtIdx + 1 >= input.length) return false
  const next = input.charCodeAt(gtIdx + 1)
  if (next === 0x20 || next === 0x09) {
    let attr = gtIdx + 2
    while (attr < input.length && (input.charCodeAt(attr) === 0x20 || input.charCodeAt(attr) === 0x09)) attr += 1
    if (attr >= input.length) return false
    const attrCh = input.charCodeAt(attr)
    return attrCh === 0x2f
      || (attrCh >= 0x41 && attrCh <= 0x5a)
      || (attrCh >= 0x61 && attrCh <= 0x7a)
      || attrCh === 0x5f
      || attrCh === 0x3a
  }
  return false
}

/** Check whether the line starting at `lineStart` begins with a `[ \t]*>` blockquote marker (supports nested lists). */
function checkLineStartBlockquote(input: string, lineStart: number): boolean {
  let probe = lineStart
  while (probe < input.length && (input.charCodeAt(probe) === 0x20 || input.charCodeAt(probe) === 0x09)) probe += 1
  return probe < input.length && input.charCodeAt(probe) === 0x3e
}

/**
 * Collect atomic replacement edits for external HTML `<img>` tags inside an isolated slice in strictly O(n) time
 * with local-only failure memoization. Zero state is shared across calls, so sub-slice scanning can never poison
 * another slice or the outer document.
 */
function collectHtmlImageEdits(
  input: string,
  baseOffset: number,
  normalizedOrigin: string | undefined,
  respectMarkdownEscapes: boolean,
  depth: number,
  edits: TextEdit[],
  blockquoteDepth = 0,
): boolean {
  if (!/<img/iu.test(input)) return false
  const lastGt = input.lastIndexOf('>')
  if (lastGt < 4) return false

  let noGtWithoutQuoteFrom = input.length
  let failedImgStates: Uint8Array | undefined
  let changed = false
  let currentLineHasBq = checkLineStartBlockquote(input, 0)
  let i = 0

  const scanTagEnd = (
    start: number,
    lineHasBq: boolean,
  ): { readonly end: number; readonly strippedDepth: number; readonly endLineHasBq: boolean } => {
    if (start + 4 > lastGt || start >= noGtWithoutQuoteFrom) {
      return { end: -1, strippedDepth: 0, endLineHasBq: lineHasBq }
    }
    let idx = start + 4
    let quote: string | undefined
    let sawQuote = false
    const inProbableBq = blockquoteDepth > 0 || lineHasBq
    let strippedDepth = blockquoteDepth
    let curLineHasBq = lineHasBq
    if (failedImgStates !== undefined && ((failedImgStates[idx] as number) & 1) !== 0) {
      return { end: -1, strippedDepth: 0, endLineHasBq: lineHasBq }
    }

    while (idx < input.length) {
      const bit = quote === undefined ? 1 : quote === '"' ? 2 : 4
      if (failedImgStates !== undefined && ((failedImgStates[idx] as number) & bit) !== 0) break
      const ch = input[idx]
      if (quote !== undefined) {
        if (ch === quote) {
          quote = undefined
        } else if (ch === '\n' || ch === '\r') {
          idx += ch === '\r' && input[idx + 1] === '\n' ? 2 : 1
          curLineHasBq = checkLineStartBlockquote(input, idx)
          continue
        }
      } else if (ch === '\n' || ch === '\r') {
        idx += ch === '\r' && input[idx + 1] === '\n' ? 2 : 1
        curLineHasBq = checkLineStartBlockquote(input, idx)
        if (blockquoteDepth > 0) {
          idx = skipBlockquotePrefixAt(input, idx, blockquoteDepth)
        } else if (inProbableBq) {
          let probe = idx
          while (probe < input.length && (input.charCodeAt(probe) === 0x20 || input.charCodeAt(probe) === 0x09)) probe += 1
          if (probe < input.length && input.charCodeAt(probe) === 0x3e && isProbableBlockquoteContinuationGt(input, idx, probe)) {
            idx = skipBlockquotePrefixAt(input, idx, 1)
            if (strippedDepth === 0) strippedDepth = 1
          }
        }
        continue
      } else if (ch === '"' || ch === '\'') {
        sawQuote = true
        quote = ch
      } else if (ch === '<') {
        return { end: -1, strippedDepth: 0, endLineHasBq: curLineHasBq }
      } else if (ch === '>') {
        return { end: idx, strippedDepth, endLineHasBq: curLineHasBq }
      }
      idx += 1
    }

    if (!sawQuote && idx >= input.length) {
      noGtWithoutQuoteFrom = Math.min(noGtWithoutQuoteFrom, start)
      return { end: -1, strippedDepth: 0, endLineHasBq: curLineHasBq }
    }
    if (failedImgStates === undefined) failedImgStates = new Uint8Array(input.length)
    let markIdx = start + 4
    let markQuote: string | undefined
    while (markIdx < idx) {
      const bit = markQuote === undefined ? 1 : markQuote === '"' ? 2 : 4
      failedImgStates[markIdx] = (failedImgStates[markIdx] as number) | bit
      const ch = input[markIdx]
      if (markQuote !== undefined) {
        if (ch === markQuote) markQuote = undefined
      } else if (ch === '"' || ch === '\'') {
        markQuote = ch
      }
      markIdx += 1
    }
    return { end: -1, strippedDepth: 0, endLineHasBq: curLineHasBq }
  }

  while (i < input.length) {
    const ch = input[i]
    if (ch === '\n' || ch === '\r') {
      i += ch === '\r' && input[i + 1] === '\n' ? 2 : 1
      currentLineHasBq = checkLineStartBlockquote(input, i)
      continue
    }
    if (respectMarkdownEscapes && ch === '\\' && i + 1 < input.length) {
      const next = input[i + 1]
      if (next === '\n' || next === '\r') {
        i += 2
        if (next === '\r' && input[i] === '\n') i += 1
        currentLineHasBq = checkLineStartBlockquote(input, i)
      } else {
        i += 2
      }
      continue
    }
    if (ch === '<' && i <= lastGt - 4 && HTML_IMG_TAG_START_RE.test(input.slice(i, Math.min(input.length, i + 5)))) {
      const scanned = scanTagEnd(i, currentLineHasBq)
      const tagEnd = scanned.end
      if (tagEnd !== -1) {
        currentLineHasBq = scanned.endLineHasBq
        const rawTag = input.slice(i, tagEnd + 1)
        const tag = scanned.strippedDepth > 0 ? stripBlockquoteContinuation(rawTag, scanned.strippedDepth) : rawTag
        const parsedImg = parseHtmlImgTag(tag, normalizedOrigin)
        if (parsedImg.hasExternalSrc) {
          let replacement = ''
          if (parsedImg.alt !== undefined) {
            const decodedAlt = decodeHtmlEntities(parsedImg.alt).trim()
            const sanitizedAlt = depth < MAX_ALT_SANITIZE_DEPTH && /!\[|<img/iu.test(decodedAlt)
              ? sanitizeExternalMarkdownImagesInternal(decodedAlt, normalizedOrigin, depth + 1)
              : decodedAlt
            replacement = escapePlainAltText(sanitizedAlt)
          }
          edits.push({ start: baseOffset + i, end: baseOffset + tagEnd + 1, replacement })
          changed = true
        }
        i = tagEnd + 1
        continue
      }
    }
    i += 1
  }

  return changed
}

/** Push a node's children onto an explicit traversal stack in reverse order so pops execute in preorder. */
function pushChildren(stack: Nodes[], node: Nodes): void {
  if (!('children' in node) || !Array.isArray(node.children)) return
  for (let i = node.children.length - 1; i >= 0; i -= 1) {
    const child = node.children[i]
    if (child !== undefined) stack.push(child)
  }
}

/** Merge non-overlapping edits sorted by start offset and emit the updated text in a single O(n) pass. */
function applyEdits(source: string, edits: TextEdit[]): string {
  if (edits.length === 0) return source
  edits.sort((left, right) => left.start - right.start || right.end - left.end)
  const chunks: string[] = []
  let cursor = 0
  for (const edit of edits) {
    if (edit.start < cursor || edit.end < edit.start) continue
    if (edit.start > cursor) chunks.push(source.slice(cursor, edit.start))
    chunks.push(edit.replacement)
    cursor = edit.end
  }
  if (cursor < source.length) chunks.push(source.slice(cursor))
  return chunks.join('')
}

/** Check whether a UTF-16 code unit is an ASCII punctuation character (CommonMark 0.31.2 §2.4). */
function isAsciiPunctuationCode(code: number): boolean {
  return (code >= 0x21 && code <= 0x2f)
    || (code >= 0x3a && code <= 0x40)
    || (code >= 0x5b && code <= 0x60)
    || (code >= 0x7b && code <= 0x7e)
}

/** Advance past ASCII whitespace (and up to `blockquoteDepth` leading `>` markers after a line ending). */
function skipResourceWhitespace(source: string, start: number, limit: number, blockquoteDepth: number): number {
  let idx = start
  while (idx < limit) {
    const code = source.charCodeAt(idx)
    if (code === 0x20 || code === 0x09) {
      idx += 1
      continue
    }
    if (code === 0x0a || code === 0x0d) {
      idx += code === 0x0d && idx + 1 < limit && source.charCodeAt(idx + 1) === 0x0a ? 2 : 1
      if (blockquoteDepth > 0) {
        let skipped = 0
        while (skipped < blockquoteDepth && idx < limit) {
          let probe = idx
          while (probe < limit && (source.charCodeAt(probe) === 0x20 || source.charCodeAt(probe) === 0x09)) probe += 1
          if (probe < limit && source.charCodeAt(probe) === 0x3e) {
            probe += 1
            if (probe < limit && (source.charCodeAt(probe) === 0x20 || source.charCodeAt(probe) === 0x09)) probe += 1
            idx = probe
            skipped += 1
          } else {
            break
          }
        }
      }
      continue
    }
    break
  }
  return idx
}

/** Advance `pointer` to the first range whose `end > offset`, returning that range if it covers `offset`. */
function findCoveringRange(
  ranges: readonly TextRange[],
  offset: number,
  hint: number,
): { readonly range: TextRange | undefined; readonly nextHint: number } {
  let lo = hint
  while (lo < ranges.length && (ranges[lo] as TextRange).end <= offset) lo += 1
  const candidate = ranges[lo]
  if (candidate !== undefined && candidate.start <= offset && offset < candidate.end) {
    return { range: candidate, nextHint: lo }
  }
  return { range: undefined, nextHint: lo }
}

/** Fold raw image edits (potentially deeply nested) into disjoint top-level `TextEdit`s in strictly O(n) time with zero recursion. */
function foldRawImageEdits(source: string, rawEdits: RawImageEdit[], outEdits: TextEdit[], outOccupied: TextRange[]): void {
  if (rawEdits.length === 0) return
  rawEdits.sort((left, right) => left.start - right.start || right.end - left.end)
  let idx = 0
  while (idx < rawEdits.length) {
    const outer = rawEdits[idx] as RawImageEdit
    idx += 1
    const parts: string[] = []
    let cursor = outer.altStart
    const closeStack: Array<{ readonly altEnd: number; readonly end: number }> = [
      { altEnd: outer.altEnd, end: outer.end },
    ]
    while (closeStack.length > 0) {
      const top = closeStack[closeStack.length - 1] as { readonly altEnd: number; readonly end: number }
      const inner = rawEdits[idx]
      if (inner !== undefined && inner.start < top.altEnd) {
        if (inner.start < cursor) {
          idx += 1
          continue
        }
        if (inner.start > cursor) parts.push(unescapeMarkdownBackslashes(source.slice(cursor, inner.start)))
        cursor = inner.altStart
        closeStack.push({ altEnd: inner.altEnd, end: inner.end })
        idx += 1
        continue
      }
      if (top.altEnd > cursor) parts.push(unescapeMarkdownBackslashes(source.slice(cursor, top.altEnd)))
      cursor = top.end
      closeStack.pop()
    }
    outEdits.push({
      start: outer.start,
      end: outer.end,
      replacement: escapePlainAltText(parts.join('')),
    })
    outOccupied.push({ start: outer.start, end: outer.end })
  }
}

/**
 * Scan all CommonMark 0.31.2 inline/reference/collapsed/shortcut images inside one block container in strictly O(n) time.
 * Uses `micromark`-provided `opaqueRanges` (`inlineCode`, `html`, angle `autolink`) so constructs like
 * `![<!-- [ -->](https://...)` and ``\``a` ![leak](...) ` `` match the reference parser while bypassing
 * `micromark`'s O(n²) `labelEnd` / `resolveToLabelEnd` / `gfmPotentialFootnoteCall` loops.
 */
/** Matches `micromark-core-commonmark` `constants.linkResourceDestinationBalanceMax`. */
const LINK_RESOURCE_DESTINATION_BALANCE_MAX = 32

function collectMarkdownImageEdits(
  source: string,
  block: BlockContainer,
  definitions: ReadonlyMap<string, string>,
  externalDefIds: ReadonlySet<string>,
  normalizedOrigin: string | undefined,
  edits: TextEdit[],
  occupied: TextRange[],
  invalidatedOpaqueKeys: Set<string>,
  consumedStringSpans?: TextRange[],
): void {
  const limit = block.end
  const firstImg = source.indexOf('![', block.start)
  const hasPlainImg = firstImg !== -1 && firstImg < limit
  if (!hasPlainImg) {
    if (block.opaqueRanges.length === 0 || !/<img/iu.test(source.slice(block.start, limit))) return
  }

  const lastCloseBracket = source.lastIndexOf(']', limit - 1)
  if (lastCloseBracket < block.start + 1) return

  const lastCloseParen = source.lastIndexOf(')', limit - 1)
  const lastGt = source.lastIndexOf('>', limit - 1)
  const hasDefinitions = definitions.size > 0
  const opaque = block.opaqueRanges

  // Local monotonic failure memoization and lazy O(n) next-closer tables per block container (zero cross-block state sharing).
  let noAngleDestCloseFrom = limit
  let noRefCloseFrom = limit
  const blockLen = limit - block.start
  const doubleQuoteTitle: { noCloseFrom: number; steps: number; nextCloser: Int32Array | undefined } = {
    noCloseFrom: limit,
    steps: 0,
    nextCloser: undefined,
  }
  const singleQuoteTitle: { noCloseFrom: number; steps: number; nextCloser: Int32Array | undefined } = {
    noCloseFrom: limit,
    steps: 0,
    nextCloser: undefined,
  }
  const parenTitle: { noCloseFrom: number; steps: number; nextCloser: Int32Array | undefined } = {
    noCloseFrom: limit,
    steps: 0,
    nextCloser: undefined,
  }
  let rawDestSegments: Array<{
    readonly start: number
    readonly end: number
    readonly nextEnd: Int32Array
  }> | undefined

  const buildRawDestSegment = (segStart: number): { readonly start: number; readonly end: number; readonly nextEnd: Int32Array } => {
    let segEnd = segStart
    while (segEnd < limit) {
      const code = source.charCodeAt(segEnd)
      if (code <= 0x20 || code === 0x7f) break
      segEnd += 1
    }
    const len = segEnd - segStart
    const result = new Int32Array(len)
    result.fill(-1)
    const depth = new Int32Array(len + 1)
    const validPos = new Uint8Array(len)
    let curDepth = 0
    let pos = segStart
    while (pos < segEnd) {
      const rel = pos - segStart
      depth[rel] = curDepth
      validPos[rel] = 1
      const code = source.charCodeAt(pos)
      if (code === 0x5c && pos + 1 < segEnd && isAsciiPunctuationCode(source.charCodeAt(pos + 1))) {
        if (rel + 1 < len) depth[rel + 1] = curDepth
        pos += 2
        continue
      }
      if (code === 0x28) curDepth += 1
      else if (code === 0x29) curDepth -= 1
      pos += 1
    }
    depth[len] = curDepth
    // Standard O(n) next-smaller-element monotonic deque over valid positions:
    // finds the first position `j > i` with `depth[j] < depth[i]` (closing `)`) while
    // failing any start whose relative nesting balance exceeds `LINK_RESOURCE_DESTINATION_BALANCE_MAX` (32).
    const monoStack: number[] = []
    let lowPtr = 0
    for (let rel = 0; rel <= len; rel += 1) {
      if (rel < len && validPos[rel] === 0) continue
      const d = depth[rel] as number
      while (monoStack.length > lowPtr && d < (depth[monoStack[monoStack.length - 1] as number] as number)) {
        const idx = monoStack.pop() as number
        // `rel` is right after the unescaped `)` that dropped depth by 1.
        result[idx] = segStart + rel - 1
      }
      while (monoStack.length > lowPtr && d - (depth[monoStack[lowPtr] as number] as number) > LINK_RESOURCE_DESTINATION_BALANCE_MAX) {
        lowPtr += 1
      }
      if (rel < len) monoStack.push(rel)
    }
    while (monoStack.length > lowPtr) {
      const idx = monoStack.pop() as number
      if (curDepth === (depth[idx] as number)) result[idx] = segEnd
    }
    const seg = { start: segStart, end: segEnd, nextEnd: result }
    if (rawDestSegments === undefined) rawDestSegments = []
    rawDestSegments.push(seg)
    return seg
  }

  const findRawDestSegment = (
    offset: number,
  ): { readonly start: number; readonly end: number; readonly nextEnd: Int32Array } | undefined => {
    if (rawDestSegments === undefined) return undefined
    let lo = 0
    let hi = rawDestSegments.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1
      const seg = rawDestSegments[mid] as { readonly start: number; readonly end: number; readonly nextEnd: Int32Array }
      if (offset < seg.start) hi = mid - 1
      else if (offset >= seg.end) lo = mid + 1
      else return seg
    }
    return undefined
  }

  const buildTitleCloserTable = (closer: number): Int32Array => {
    const table = new Int32Array(blockLen)
    const base = block.start
    for (let pos = limit - 1; pos >= base; pos -= 1) {
      const rel = pos - base
      const next1 = pos + 1 < limit ? (table[rel + 1] as number) : -1
      const code = source.charCodeAt(pos)
      if (code === 0x5c && pos + 1 < limit) {
        const nextCode = source.charCodeAt(pos + 1)
        if (nextCode === closer || nextCode === 0x5c) {
          table[rel] = pos + 2 < limit ? (table[rel + 2] as number) : -1
          continue
        }
      }
      table[rel] = code === closer ? pos + 1 : next1
    }
    return table
  }

  const scanTitle = (start: number): number => {
    const opener = source.charCodeAt(start)
    const closer = opener === 0x28 ? 0x29 : opener
    if (closer === 0x29 && start >= lastCloseParen) return -1
    const state = opener === 0x22 ? doubleQuoteTitle : opener === 0x27 ? singleQuoteTitle : parenTitle
    if (start >= state.noCloseFrom || start + 1 >= limit) return -1
    if (state.nextCloser !== undefined) {
      return state.nextCloser[start + 1 - block.start] as number
    }

    // Match `micromark-factory-title@2.0.1`: titles parse as `contentType: "string"` (no inline code abort),
    // unescaped `(` inside `(...)` titles does not abort, and only `\` followed by the closing marker or `\` escapes.
    let idx = start + 1
    while (idx < limit) {
      if (state.steps >= blockLen) {
        state.nextCloser = buildTitleCloserTable(closer)
        return state.nextCloser[start + 1 - block.start] as number
      }
      const code = source.charCodeAt(idx)
      if (code === 0x5c && idx + 1 < limit) {
        const next = source.charCodeAt(idx + 1)
        if (next === closer || next === 0x5c) {
          idx += 2
          state.steps += 2
          continue
        }
      }
      if (code === closer) return idx + 1
      idx += 1
      state.steps += 1
    }

    state.noCloseFrom = Math.min(state.noCloseFrom, start)
    return -1
  }

  const scanInlineResource = (openParenIdx: number): { readonly end: number; readonly rawUrl: string } | undefined => {
    if (openParenIdx >= lastCloseParen) return undefined
    let idx = skipResourceWhitespace(source, openParenIdx + 1, limit, block.blockquoteDepth)
    if (idx >= limit) return undefined
    if (source.charCodeAt(idx) === 0x29) return { end: idx + 1, rawUrl: '' }

    let rawUrl = ''
    if (source.charCodeAt(idx) === 0x3c) {
      if (idx >= lastGt || idx >= noAngleDestCloseFrom) return undefined
      const destStart = idx + 1
      idx = destStart
      let closed = false
      while (idx < limit) {
        const code = source.charCodeAt(idx)
        if (code === 0x5c && idx + 1 < limit && isAsciiPunctuationCode(source.charCodeAt(idx + 1))) {
          idx += 2
          continue
        }
        if (code === 0x0a || code === 0x0d || code === 0x3c) return undefined
        if (code === 0x3e) {
          rawUrl = source.slice(destStart, idx)
          idx += 1
          closed = true
          break
        }
        idx += 1
      }
      if (!closed) {
        noAngleDestCloseFrom = Math.min(noAngleDestCloseFrom, destStart - 1)
        return undefined
      }
    } else {
      const destStart = idx
      const cachedSeg = findRawDestSegment(destStart)
      if (cachedSeg !== undefined) {
        const cachedEnd = cachedSeg.nextEnd[destStart - cachedSeg.start] as number
        if (cachedEnd === -1 || cachedEnd === destStart) return undefined
        idx = cachedEnd
        rawUrl = source.slice(destStart, idx)
      } else {
        let parenDepth = 0
        let steps = 0
        while (idx < limit) {
          const code = source.charCodeAt(idx)
          if (code === 0x5c && idx + 1 < limit && isAsciiPunctuationCode(source.charCodeAt(idx + 1))) {
            idx += 2
            steps += 2
            continue
          }
          if (code === 0x28) {
            parenDepth += 1
            if (parenDepth > LINK_RESOURCE_DESTINATION_BALANCE_MAX) return undefined
            idx += 1
            steps += 1
            continue
          }
          if (code === 0x29) {
            if (parenDepth === 0) break
            parenDepth -= 1
            idx += 1
            steps += 1
            continue
          }
          if (code <= 0x20 || code === 0x7f) break
          idx += 1
          steps += 1
          if (steps >= 64) {
            // Switch to O(n) monotonic-stack segment cache so repeated unclosed destinations stay linear.
            const seg = buildRawDestSegment(destStart)
            const computedEnd = seg.nextEnd[0] as number
            if (computedEnd === -1 || computedEnd === destStart) return undefined
            idx = computedEnd
            rawUrl = source.slice(destStart, idx)
            break
          }
        }
        if (rawUrl === '') {
          if (parenDepth !== 0 || idx === destStart) return undefined
          rawUrl = source.slice(destStart, idx)
        }
      }
    }

    const afterDest = skipResourceWhitespace(source, idx, limit, block.blockquoteDepth)
    if (afterDest >= limit) return undefined
    const afterCode = source.charCodeAt(afterDest)
    if (afterCode === 0x29) {
      return { end: afterDest + 1, rawUrl }
    }
    // CommonMark 6.3: destination and title must be separated by at least one whitespace character.
    if (afterDest === idx || (afterCode !== 0x22 && afterCode !== 0x27 && afterCode !== 0x28)) {
      return undefined
    }
    const afterTitle = scanTitle(afterDest)
    if (afterTitle === -1) return undefined
    const beforeClose = skipResourceWhitespace(source, afterTitle, limit, block.blockquoteDepth)
    if (beforeClose < limit && source.charCodeAt(beforeClose) === 0x29) {
      return { end: beforeClose + 1, rawUrl }
    }
    return undefined
  }

  const scanReferenceLabel = (openBracketIdx: number): { readonly end: number; readonly label: string } | undefined => {
    if (openBracketIdx >= lastCloseBracket || openBracketIdx >= noRefCloseFrom) return undefined
    const start = openBracketIdx + 1
    const maxEnd = Math.min(limit, start + 1000)
    let idx = start
    while (idx < maxEnd) {
      const code = source.charCodeAt(idx)
      if (code === 0x5c && idx + 1 < limit && isAsciiPunctuationCode(source.charCodeAt(idx + 1))) {
        idx += 2
        continue
      }
      if (code === 0x5b) return undefined
      if (code === 0x5d) {
        if (idx - start > 999) return undefined
        return { end: idx + 1, label: stripBlockquoteContinuation(source.slice(start, idx), block.blockquoteDepth) }
      }
      idx += 1
    }
    if (maxEnd === limit) noRefCloseFrom = Math.min(noRefCloseFrom, openBracketIdx)
    return undefined
  }

  const isExternalRef = (rawLabel: string): boolean => {
    const id = normalizeIdentifier(rawLabel)
    const targetUrl = definitions.get(id)
    if (targetUrl !== undefined && isExternalDecodedImageUrl(normalizeDecodedUrl(targetUrl), normalizedOrigin)) {
      return true
    }
    return externalDefIds.has(id)
  }

  const openStack: Array<{ readonly start: number; readonly isImage: boolean; readonly id: number; hasNestedBracket: boolean }> = []
  const rawImageEdits: RawImageEdit[] = []
  let nextLinkId = 1
  let minActiveLinkId = 0
  let opaqueHint = 0
  let i = block.start

  while (i < limit) {
    if (opaque.length > 0) {
      const check = findCoveringRange(opaque, i, opaqueHint)
      opaqueHint = check.nextHint
      if (check.range !== undefined) {
        i = check.range.end
        continue
      }
    }

    const code = source.charCodeAt(i)
    if (code === 0x5c && i + 1 < limit && isAsciiPunctuationCode(source.charCodeAt(i + 1))) {
      i += 2
      continue
    }

    if (code === 0x21 && i + 1 < limit && source.charCodeAt(i + 1) === 0x5b) {
      if (openStack.length > 0) (openStack[openStack.length - 1] as { hasNestedBracket: boolean }).hasNestedBracket = true
      openStack.push({ start: i, isImage: true, id: 0, hasNestedBracket: false })
      i += 2
      continue
    }

    if (code === 0x5b) {
      if (openStack.length > 0) (openStack[openStack.length - 1] as { hasNestedBracket: boolean }).hasNestedBracket = true
      openStack.push({ start: i, isImage: false, id: nextLinkId, hasNestedBracket: false })
      nextLinkId += 1
      i += 1
      continue
    }

    if (code === 0x5d && openStack.length > 0) {
      const open = openStack.pop() as { readonly start: number; readonly isImage: boolean; readonly id: number; hasNestedBracket: boolean }
      if (!open.isImage && open.id < minActiveLinkId) {
        i += 1
        continue
      }

      const altStart = open.isImage ? open.start + 2 : open.start + 1
      const altEnd = i
      const canLookupAltAsRef = hasDefinitions && !open.hasNestedBracket && altEnd - altStart <= 999
      let matched = false
      let matchEnd = i + 1
      let isExternal = false

      const nextCode = i + 1 < limit ? source.charCodeAt(i + 1) : -1
      if (nextCode === 0x28) {
        const resource = scanInlineResource(i + 1)
        if (resource !== undefined) {
          matched = true
          matchEnd = resource.end
          if (open.isImage) {
            isExternal = isExternalDecodedImageUrl(
              normalizeDecodedUrl(decodeMarkdownDestination(resource.rawUrl)),
              normalizedOrigin,
            )
          }
        } else if (canLookupAltAsRef) {
          const altRaw = stripBlockquoteContinuation(source.slice(altStart, altEnd), block.blockquoteDepth)
          const altId = normalizeIdentifier(altRaw)
          if (definitions.has(altId)) {
            matched = true
            matchEnd = i + 1
            isExternal = open.isImage ? isExternalRef(altRaw) : false
          }
        }
      } else if (nextCode === 0x5b && hasDefinitions) {
        const ref = scanReferenceLabel(i + 1)
        if (ref !== undefined) {
          if (ref.label.trim() === '') {
            if (canLookupAltAsRef) {
              const altRaw = stripBlockquoteContinuation(source.slice(altStart, altEnd), block.blockquoteDepth)
              const altId = normalizeIdentifier(altRaw)
              if (definitions.has(altId)) {
                matched = true
                matchEnd = ref.end
                isExternal = open.isImage ? isExternalRef(altRaw) : false
              }
            }
          } else {
            const refId = normalizeIdentifier(ref.label)
            if (definitions.has(refId)) {
              matched = true
              matchEnd = ref.end
              isExternal = open.isImage ? isExternalRef(ref.label) : false
            }
          }
        }
        if (!matched && canLookupAltAsRef) {
          const altRaw = stripBlockquoteContinuation(source.slice(altStart, altEnd), block.blockquoteDepth)
          const altId = normalizeIdentifier(altRaw)
          if (definitions.has(altId)) {
            matched = true
            matchEnd = i + 1
            isExternal = open.isImage ? isExternalRef(altRaw) : false
          }
        }
      } else if (canLookupAltAsRef) {
        const altRaw = stripBlockquoteContinuation(source.slice(altStart, altEnd), block.blockquoteDepth)
        const altId = normalizeIdentifier(altRaw)
        if (definitions.has(altId)) {
          matched = true
          matchEnd = i + 1
          isExternal = open.isImage ? isExternalRef(altRaw) : false
        }
      }

      if (matched) {
        if (consumedStringSpans !== undefined && matchEnd > i + 1) {
          const spanStart = i + 1
          const btIdx = source.indexOf('`', spanStart)
          const ltIdx = source.indexOf('<', spanStart)
          if ((btIdx !== -1 && btIdx < matchEnd) || (ltIdx !== -1 && ltIdx < matchEnd)) {
            consumedStringSpans.push({ start: spanStart, end: matchEnd })
          }
        }
        // Void fake `opaqueRanges` (e.g. unclosed backticks or `<!--` inside a consumed URL/title/label)
        // whose start falls within `[open.start, matchEnd)` so following images and HTML `<img>` tags are never swallowed.
        while (opaqueHint < opaque.length && (opaque[opaqueHint] as TextRange).start < matchEnd) {
          const voided = opaque[opaqueHint] as TextRange
          invalidatedOpaqueKeys.add(`${voided.start}:${voided.end}`)
          opaqueHint += 1
        }
        if (!open.isImage) {
          minActiveLinkId = nextLinkId
        } else if (isExternal) {
          rawImageEdits.push({ start: open.start, end: matchEnd, altStart, altEnd })
        }
        i = matchEnd
        continue
      }
    }

    i += 1
  }

  foldRawImageEdits(source, rawImageEdits, edits, occupied)
}

/** Quick check for whether Markdown text might contain math delimiters needing dual-view parsing. */
function mayContainMathSyntax(source: string): boolean {
  return source.includes('$') || source.includes('\\(') || source.includes('\\[')
}

/** Parse one Markdown string either with or without the safe KaTeX math syntax extension. */
function parseMarkdownTree(source: string, withMath: boolean): Root {
  return withMath
    ? fromMarkdown(source, {
      extensions: [...SAFE_GFM_EXTENSIONS, createSafeMathExtension(source)],
      mdastExtensions: [...SAFE_GFM_MDAST_EXTENSIONS, SAFE_MATH_MDAST_EXTENSION],
    })
    : fromMarkdown(source, {
      extensions: SAFE_GFM_EXTENSIONS,
      mdastExtensions: SAFE_GFM_MDAST_EXTENSIONS,
    })
}

/** Extract definitions, protected code/opaque/HTML ranges, and scannable containers from one parsed tree. */
function extractTreeView(tree: Root, normalizedOrigin: string | undefined): TreeView {
  // Pass A: collect link reference definitions (CommonMark 4.7: first definition wins).
  const definitions = new Map<string, string>()
  const externalDefIds = new Set<string>()
  const defStack: Nodes[] = [tree]
  while (defStack.length > 0) {
    const node = defStack.pop() as Nodes
    if (node.type === 'definition') {
      const id = normalizeIdentifier(node.identifier)
      if (!definitions.has(id)) {
        definitions.set(id, node.url)
        if (isExternalDecodedImageUrl(normalizeDecodedUrl(node.url), normalizedOrigin)) {
          externalDefIds.add(id)
        }
      }
      continue
    }
    if (node.type === 'code' || node.type === 'inlineCode') continue
    pushChildren(defStack, node)
  }

  // Pass B: preorder traversal collecting protected code/opaque ranges and text block containers.
  // `math` and `inlineMath` are intentionally NOT exempted so external images hidden inside formulas are still stripped.
  const codeRanges: TextRange[] = []
  const opaqueRanges: TextRange[] = []
  const htmlRanges: Array<TextRange & { readonly blockquoteDepth: number }> = []
  const containers: Array<{ readonly start: number; readonly end: number; readonly blockquoteDepth: number }> = []
  const stack: Array<{ readonly node: Nodes; readonly blockquoteDepth: number; readonly hasContainer: boolean }> = [
    { node: tree, blockquoteDepth: 0, hasContainer: false },
  ]
  while (stack.length > 0) {
    const frame = stack.pop() as { readonly node: Nodes; readonly blockquoteDepth: number; readonly hasContainer: boolean }
    const { node, blockquoteDepth } = frame
    let { hasContainer } = frame
    const nodeType = node.type as string
    const start = node.position?.start.offset
    const end = node.position?.end.offset

    if (node.type === 'code') {
      if (start !== undefined && end !== undefined) {
        codeRanges.push({ start, end })
        opaqueRanges.push({ start, end })
      }
      continue
    }

    if (nodeType === 'math' || nodeType === 'inlineMath') {
      if (start !== undefined && end !== undefined && (nodeType === 'math' || !hasContainer)) {
        containers.push({ start, end, blockquoteDepth })
      }
      continue
    }

    if (node.type === 'inlineCode') {
      if (start !== undefined && end !== undefined) {
        codeRanges.push({ start, end })
        opaqueRanges.push({ start, end })
      }
      continue
    }

    if (node.type === 'html' && start !== undefined && end !== undefined) {
      opaqueRanges.push({ start, end })
      htmlRanges.push({ start, end, blockquoteDepth })
      continue
    }

    if (node.type === 'link') {
      // With `labelStartLink`/`labelEnd` disabled, the only `link` nodes emitted are angle autolinks (`<...>`).
      if (start !== undefined && end !== undefined) {
        opaqueRanges.push({ start, end })
      }
      continue
    }

    const nextBlockquoteDepth = node.type === 'blockquote' ? blockquoteDepth + 1 : blockquoteDepth
    if (
      !hasContainer
      && start !== undefined && end !== undefined
      && (node.type === 'paragraph' || node.type === 'heading' || node.type === 'tableCell')
    ) {
      hasContainer = true
      containers.push({ start, end, blockquoteDepth: nextBlockquoteDepth })
    }

    if ('children' in node && Array.isArray(node.children)) {
      for (let i = node.children.length - 1; i >= 0; i -= 1) {
        const child = node.children[i]
        if (child !== undefined) stack.push({ node: child, blockquoteDepth: nextBlockquoteDepth, hasContainer })
      }
    }
  }

  return {
    definitions,
    externalDefIds,
    codeRanges: mergeSortedRanges(codeRanges),
    opaqueRanges: mergeSortedRanges(opaqueRanges),
    htmlRanges,
    containers,
  }
}

/** Merge two container lists into sorted non-overlapping cover spans. */
function mergeContainers(
  lists: ReadonlyArray<Array<{ readonly start: number; readonly end: number; readonly blockquoteDepth: number }>>,
): Array<{ start: number; end: number; blockquoteDepth: number }> {
  const all: Array<{ readonly start: number; readonly end: number; readonly blockquoteDepth: number }> = []
  for (const list of lists) {
    for (const item of list) all.push(item)
  }
  if (all.length <= 1) return all.map(item => ({ ...item }))
  all.sort((left, right) => left.start - right.start || right.end - left.end)
  const merged: Array<{ start: number; end: number; blockquoteDepth: number }> = []
  let current = { ...all[0] as { start: number; end: number; blockquoteDepth: number } }
  for (let i = 1; i < all.length; i += 1) {
    const next = all[i] as { readonly start: number; readonly end: number; readonly blockquoteDepth: number }
    if (next.start < current.end) {
      if (next.end > current.end) current.end = next.end
      if (next.blockquoteDepth > current.blockquoteDepth) current.blockquoteDepth = next.blockquoteDepth
    } else {
      merged.push(current)
      current = { ...next }
    }
  }
  merged.push(current)
  return merged
}

/** Build a same-length slice masking consumed link resource/label characters while preserving line breaks and blockquote markers. */
function buildMaskedBlockSlice(source: string, blockStart: number, blockEnd: number, spans: readonly TextRange[]): string {
  const chars = source.slice(blockStart, blockEnd).split('')
  const lineStartMask = new Uint8Array(chars.length)
  let atLineStart = true
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i] as string
    if (ch === '\n' || ch === '\r') {
      atLineStart = true
    } else if (atLineStart && (ch === ' ' || ch === '\t' || ch === '>')) {
      lineStartMask[i] = 1
    } else {
      atLineStart = false
    }
  }
  for (const span of spans) {
    const s = Math.max(0, span.start - blockStart)
    const e = Math.min(chars.length, span.end - blockStart)
    for (let i = s; i < e; i += 1) {
      const ch = chars[i] as string
      if (ch !== '\n' && ch !== '\r' && lineStartMask[i] !== 1) {
        chars[i] = ' '
      }
    }
  }
  return chars.join('')
}

type HtmlRangeWithDepth = TextRange & { readonly blockquoteDepth: number }

/** Recompute real opaque/code/HTML ranges for a single block after masking consumed link resources or reference labels. */
function recomputeBlockRanges(
  maskedSlice: string,
  offset: number,
  normalizedOrigin: string | undefined,
): { readonly codeRanges: TextRange[]; readonly opaqueRanges: TextRange[]; readonly htmlRanges: HtmlRangeWithDepth[] } {
  const shift = (ranges: readonly TextRange[]): TextRange[] => ranges.map(r => ({ start: r.start + offset, end: r.end + offset }))
  const shiftHtml = (ranges: readonly HtmlRangeWithDepth[]): HtmlRangeWithDepth[] =>
    ranges.map(r => ({ start: r.start + offset, end: r.end + offset, blockquoteDepth: r.blockquoteDepth }))
  const viewB = extractTreeView(parseMarkdownTree(maskedSlice, false), normalizedOrigin)
  if (!mayContainMathSyntax(maskedSlice)) {
    return {
      codeRanges: shift(viewB.codeRanges),
      opaqueRanges: shift(viewB.opaqueRanges),
      htmlRanges: shiftHtml(viewB.htmlRanges),
    }
  }
  const viewA = extractTreeView(parseMarkdownTree(maskedSlice, true), normalizedOrigin)
  const codeRanges = intersectRanges(viewA.codeRanges, viewB.codeRanges)
  const opaqueRanges = intersectRanges(viewA.opaqueRanges, viewB.opaqueRanges)
  const htmlA = mergeSortedRanges(viewA.htmlRanges)
  const htmlB = mergeSortedRanges(viewB.htmlRanges)
  const htmlInter = intersectRanges(htmlA, htmlB)
  const htmlRanges = htmlInter.map(r => ({ start: r.start, end: r.end, blockquoteDepth: 0 }))
  return {
    codeRanges: shift(codeRanges),
    opaqueRanges: shift(opaqueRanges),
    htmlRanges: shiftHtml(htmlRanges),
  }
}

/** Collect all replacement edits using fail-closed dual-view (with-math / without-math) range intersection and definition union. */
function collectEdits(source: string, normalizedOrigin: string | undefined, depth: number): TextEdit[] {
  const viewB = extractTreeView(parseMarkdownTree(source, false), normalizedOrigin)
  const useDualView = mayContainMathSyntax(source)
  const viewA = useDualView ? extractTreeView(parseMarkdownTree(source, true), normalizedOrigin) : undefined

  // Code and opaque protection require agreement in both views so math-induced parity flips never exempt external images.
  const codeProtected = viewA === undefined ? viewB.codeRanges : intersectRanges(viewA.codeRanges, viewB.codeRanges)
  const opaqueProtected = viewA === undefined ? viewB.opaqueRanges : intersectRanges(viewA.opaqueRanges, viewB.opaqueRanges)

  // Definitions union: keep View B (non-math CommonMark 4.7 first-definition-wins) when both define `id`;
  // adopt View A for any `id` that View B missed (or vice versa when View A swallowed a definition into math).
  const definitions = new Map<string, string>(viewB.definitions)
  const externalDefIds = new Set<string>(viewB.externalDefIds)
  if (viewA !== undefined) {
    for (const [id, url] of viewA.definitions) {
      if (!definitions.has(id)) {
        definitions.set(id, url)
        if (viewA.externalDefIds.has(id)) externalDefIds.add(id)
      }
    }
  }

  // Intersected HTML ranges are trusted as HTML nodes (preserving valid HTML comments agreed upon by both views).
  const htmlMeta = viewA === undefined
    ? viewB.htmlRanges
    : (() => {
      const inter = intersectRanges(mergeSortedRanges(viewA.htmlRanges), mergeSortedRanges(viewB.htmlRanges))
      const depths = [...viewB.htmlRanges, ...viewA.htmlRanges].sort((l, r) => l.start - r.start || r.end - l.end)
      let p = 0
      return inter.map((r) => {
        while (p < depths.length && (depths[p] as TextRange).end <= r.start) p += 1
        let bq = 0
        for (let q = p; q < depths.length && (depths[q] as TextRange).start < r.end; q += 1) {
          const item = depths[q] as TextRange & { readonly blockquoteDepth: number }
          if (item.blockquoteDepth > bq) bq = item.blockquoteDepth
        }
        return { start: r.start, end: r.end, blockquoteDepth: bq }
      })
    })()

  const edits: TextEdit[] = []
  const occupied: TextRange[] = [...codeProtected]
  const handledHtmlRanges: TextRange[] = []
  const replacedBlockRanges: TextRange[] = []

  // Pass B2: scan merged block containers with the strictly O(n) CommonMark label/image scanner.
  const mergedContainers = viewA === undefined
    ? mergeContainers([viewB.containers])
    : mergeContainers([viewB.containers, viewA.containers])

  const rerunCodeProtected: TextRange[] = []
  const rerunHtmlRanges: Array<TextRange & { readonly blockquoteDepth: number }> = []

  for (const rawContainer of mergedContainers) {
    const initialOpaque = sliceRanges(opaqueProtected, rawContainer.start, rawContainer.end)
    const initialCode = sliceRanges(codeProtected, rawContainer.start, rawContainer.end)
    const container: BlockContainer = {
      start: rawContainer.start,
      end: rawContainer.end,
      blockquoteDepth: rawContainer.blockquoteDepth,
      opaqueRanges: initialOpaque,
      inlineCodeRanges: initialCode,
    }
    const blockEdits: TextEdit[] = []
    const blockOccupied: TextRange[] = []
    const blockInvalidated = new Set<string>()
    const consumedStringSpans: TextRange[] = []
    collectMarkdownImageEdits(
      source,
      container,
      definitions,
      externalDefIds,
      normalizedOrigin,
      blockEdits,
      blockOccupied,
      blockInvalidated,
      consumedStringSpans,
    )

    if (consumedStringSpans.length > 0) {
      // Mask consumed resource/label spans containing backticks or `<` and re-derive exact block-level code/HTML ranges once.
      const maskedSlice = buildMaskedBlockSlice(source, rawContainer.start, rawContainer.end, consumedStringSpans)
      const recomputed = recomputeBlockRanges(maskedSlice, rawContainer.start, normalizedOrigin)
      const rerunContainer: BlockContainer = {
        start: rawContainer.start,
        end: rawContainer.end,
        blockquoteDepth: rawContainer.blockquoteDepth,
        opaqueRanges: recomputed.opaqueRanges,
        inlineCodeRanges: recomputed.codeRanges,
      }
      const rerunEdits: TextEdit[] = []
      const rerunOccupied: TextRange[] = []
      const rerunInvalidated = new Set<string>()
      collectMarkdownImageEdits(
        source,
        rerunContainer,
        definitions,
        externalDefIds,
        normalizedOrigin,
        rerunEdits,
        rerunOccupied,
        rerunInvalidated,
      )
      replacedBlockRanges.push({ start: rawContainer.start, end: rawContainer.end })
      for (const r of recomputed.codeRanges) rerunCodeProtected.push(r)
      for (const h of recomputed.htmlRanges) {
        rerunHtmlRanges.push({ start: h.start, end: h.end, blockquoteDepth: rawContainer.blockquoteDepth })
      }
      for (const e of rerunEdits) edits.push(e)
      for (const o of rerunOccupied) occupied.push(o)
      continue
    }

    for (const e of blockEdits) edits.push(e)
    for (const o of blockOccupied) occupied.push(o)
  }

  // Handle HTML nodes agreed upon by both views (skipping those covered by code or invalidated by block re-runs).
  const mergedReplaced = mergeSortedRanges(replacedBlockRanges)
  const effectiveCode = mergeSortedRanges([
    ...subtractRanges(codeProtected, mergedReplaced),
    ...rerunCodeProtected,
  ])
  const allTrustedHtml = [
    ...htmlMeta.filter(h => subtractRanges([{ start: h.start, end: h.end }], mergedReplaced).length > 0),
    ...rerunHtmlRanges,
  ]
  for (const h of allTrustedHtml) {
    const uncovered = subtractRanges([{ start: h.start, end: h.end }], effectiveCode)
    for (const seg of uncovered) {
      handledHtmlRanges.push(seg)
      const rawSlice = source.slice(seg.start, seg.end)
      if (/<img/iu.test(rawSlice)) {
        const before = edits.length
        if (collectHtmlImageEdits(rawSlice, seg.start, normalizedOrigin, false, depth, edits, h.blockquoteDepth)) {
          for (let idx = before; idx < edits.length; idx += 1) {
            const edit = edits[idx] as TextEdit
            occupied.push({ start: edit.start, end: edit.end })
          }
        }
      }
    }
  }

  // Pass C: scan every gap not covered by agreed code ranges, edits, or trusted HTML nodes so exposed <img> tags are always caught.
  const activeOccupied = mergeSortedRanges([
    ...subtractRanges(occupied, mergedReplaced),
    ...rerunCodeProtected,
    ...edits.map(e => ({ start: e.start, end: e.end })),
    ...handledHtmlRanges,
  ])
  let cursor = 0
  for (const range of activeOccupied) {
    if (range.start > cursor) {
      const gapSlice = source.slice(cursor, range.start)
      collectHtmlImageEdits(gapSlice, cursor, normalizedOrigin, true, depth, edits)
    }
    if (range.end > cursor) cursor = range.end
  }
  if (cursor < source.length) {
    const gapSlice = source.slice(cursor, source.length)
    collectHtmlImageEdits(gapSlice, cursor, normalizedOrigin, true, depth, edits)
  }

  return edits
}

/** Internal multi-pass sanitizer with bounded depth for recursive cleaning of stripped HTML `<img>` alt text. */
function sanitizeExternalMarkdownImagesInternal(
  markdown: string,
  normalizedOrigin: string | undefined,
  depth: number,
): string {
  if (markdown === '') return ''
  let current = markdown

  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const edits = collectEdits(current, normalizedOrigin, depth)
    if (edits.length === 0) return current
    const next = applyEdits(current, edits)
    if (next === current) return current
    current = next
  }

  // Fail-closed final sweep in case multi-pass rewriting still exposed an external image node.
  const finalEdits = collectEdits(current, normalizedOrigin, depth)
  if (finalEdits.length === 0) return current
  const finalText = applyEdits(current, finalEdits.map(edit => ({
    start: edit.start,
    end: edit.end,
    replacement: '',
  })))
  return finalText
}

/**
 * Strip external `http(s)://`, protocol-relative `//`, and WHATWG backslash-protocol image references
 * (inline images, reference images, nested badges, and HTML `<img>` tags) from Markdown text while keeping
 * relative package paths, inline `data:image/` URLs, optional same-origin URLs, normal links, inline code spans,
 * and fenced code blocks intact.
 * Uses `mdast-util-from-markdown` + `gfm` so parsing matches the client `DetailDocument` renderer byte-for-byte,
 * with explicit-stack AST traversal and strictly O(n) local HTML tag scanning.
 * @param markdown - Raw Markdown content to sanitize.
 * @param options - Optional sanitization configuration such as an allowed same-origin URL.
 * @returns Sanitized Markdown text with external images replaced by their escaped alt text (or removed).
 */
export function sanitizeExternalMarkdownImages(
  markdown: string,
  options?: SanitizeExternalMarkdownImagesOptions,
): string {
  if (markdown === '') return ''
  // Fast path: every Markdown image contains `![` and every HTML `<img>` tag matches `/<img/iu`.
  if (!markdown.includes('![') && !/<img/iu.test(markdown)) return markdown
  const normalizedOrigin = normalizeAllowedOrigin(options?.allowedOrigin)
  return sanitizeExternalMarkdownImagesInternal(markdown, normalizedOrigin, 0)
}
