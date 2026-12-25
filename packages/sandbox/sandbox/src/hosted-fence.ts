/**
 * Hosted-workspace containment helpers shared by the sandbox policy, filesystem
 * backends, filesystem tools, and search tools. When `DSH_WORKSPACE_ROOT` is
 * present, it is a hard physical ceiling regardless of the selected sandbox
 * mode; canonicalization resolves existing ancestors and dangling symlink
 * targets so containment comparisons use physical paths.
 * @module @deepseek-ai/dsh-sandbox/hosted-fence
 */

import { lstat, readlink, realpath, stat } from 'node:fs/promises'
import type { BigIntStats } from 'node:fs'
import { dirname, isAbsolute, join, parse, sep } from 'node:path'

const MAX_SYMLINK_DEPTH = 40
const MISSING_CODES: ReadonlySet<NodeJS.ErrnoException['code']> = new Set(['ENOENT', 'ENOTDIR'])

function isMissing(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && typeof (error as { code?: unknown }).code === 'string'
    && MISSING_CODES.has((error as NodeJS.ErrnoException).code)
}

function comparablePath(path: string, caseSensitive: boolean): string {
  return caseSensitive ? path : path.toLowerCase()
}

function isLexicallyUnder(path: string, root: string, caseSensitive: boolean): boolean {
  const comparableTarget = comparablePath(path, caseSensitive)
  const comparableRoot = comparablePath(root, caseSensitive)
  if (comparableTarget === comparableRoot) return true
  const prefix = comparableRoot.endsWith(sep) ? comparableRoot : comparableRoot + sep
  return comparableTarget.startsWith(prefix)
}

async function statIfPresent(path: string): Promise<BigIntStats | undefined> {
  try {
    return await stat(path, { bigint: true })
  } catch (error: unknown) {
    /* v8 ignore else -- a non-missing stat failure requires a host permission or I/O fault after resolve reached this ancestor. */
    if (isMissing(error)) return undefined
    /* v8 ignore next -- requires a host permission or I/O fault after resolve already reached this ancestor. */
    throw error
  }
}

function sameIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino
}

/** Split a path spelling into raw segments while preserving `..`. */
function rawSegments(path: string): string[] {
  return path.split(/[\\/]+/u).filter(segment => segment !== '' && segment !== '.')
}

async function realRoot(root: string): Promise<string> {
  try {
    return await realpath(root)
  } catch {
    return root
  }
}

/**
 * Canonicalize without lexically folding `..` across unresolved segments:
 * each component is resolved against the physical path reached so far. A
 * symlink (including a dangling one) is expanded when its component is read,
 * so `<root>/link/../x` follows `link` before `..` is applied.
 */
async function canonicalizeEntry(candidate: string): Promise<string> {
  const absolute = isAbsolute(candidate)
  let currentReal: string
  let segments: string[]
  if (absolute) {
    const root = parse(candidate).root
    currentReal = await realRoot(root)
    segments = rawSegments(candidate.slice(root.length))
  } else {
    currentReal = await realpath(process.cwd())
    segments = rawSegments(candidate)
  }
  const virtualTail: string[] = []
  let symlinkDepth = 0
  let index = 0
  while (index < segments.length) {
    const segment = segments[index]
    index += 1
    if (segment === undefined) continue
    if (virtualTail.length > 0) {
      if (segment === '..') virtualTail.pop()
      else virtualTail.push(segment)
      continue
    }
    if (segment === '..') {
      currentReal = dirname(currentReal)
      continue
    }
    const next = join(currentReal, segment)
    let info
    try {
      info = await lstat(next)
    } catch (error: unknown) {
      if (isMissing(error)) {
        virtualTail.push(segment)
        continue
      }
      throw error
    }
    try {
      currentReal = await realpath(next)
      continue
    } catch {
      // Missing targets fall through; a symlink itself is still observable by lstat.
    }
    if (info.isSymbolicLink()) {
      symlinkDepth += 1
      if (symlinkDepth > MAX_SYMLINK_DEPTH) {
        throw new Error(`hosted fence: symlink depth exceeded while resolving "${candidate}"`)
      }
      const linkTarget = await readlink(next)
      const remaining = segments.slice(index)
      if (isAbsolute(linkTarget)) {
        const root = parse(linkTarget).root
        currentReal = await realRoot(root)
        segments = [...rawSegments(linkTarget.slice(root.length)), ...remaining]
      } else {
        segments = [...rawSegments(linkTarget), ...remaining]
      }
      index = 0
      continue
    }
    // lstat succeeded for a non-symlink whose realpath failed (for example a
    // permission fault); keep the physical parent join so callers fail closed.
    currentReal = next
  }
  return virtualTail.length > 0 ? join(currentReal, ...virtualTail) : currentReal
}

/**
 * Read the hosted workspace root environment override.
 * @returns the trimmed non-empty `DSH_WORKSPACE_ROOT` path when set, or `undefined` outside hosted mode.
 */
export function hostedWorkspaceRoot(): string | undefined {
  const raw = process.env['DSH_WORKSPACE_ROOT']?.trim()
  return raw === undefined || raw === '' ? undefined : raw
}

/**
 * Resolve a target path component-by-component without lexically folding `..`
 * across unresolved path segments, following symlink chains whose target does
 * not exist yet so a dangling link inside a workspace cannot alias a path
 * outside it.
 * @param candidate - absolute or relative path to canonicalize.
 * @returns the physical path spelling used for containment checks.
 */
export async function canonicalizePathForFence(candidate: string): Promise<string> {
  return canonicalizeEntry(candidate)
}

/**
 * Determine whether a canonical target is a writable root or lies beneath it.
 * The lexical fast path handles normal canonical spellings. When spellings
 * differ, walk the target's existing ancestors and compare filesystem identity
 * with the root; this recognizes Windows long-name/8.3 aliases and casing
 * without weakening containment to a textual approximation.
 * @param path - canonical target key, which may end in a missing suffix.
 * @param root - canonical writable root.
 * @param caseSensitive - whether lexical comparison preserves case; defaults
 *   to the host filesystem convention used by supported platforms.
 * @returns whether the target is the root or a descendant of it.
 */
export async function isPathUnder(
  path: string,
  root: string,
  caseSensitive = process.platform !== 'win32',
): Promise<boolean> {
  if (isLexicallyUnder(path, root, caseSensitive)) return true

  const rootInfo = await statIfPresent(root)
  if (!rootInfo) return false

  let ancestor = path
  while (true) {
    const ancestorInfo = await statIfPresent(ancestor)
    if (ancestorInfo && sameIdentity(ancestorInfo, rootInfo)) return true
    const parent = dirname(ancestor)
    if (parent === ancestor) return false
    ancestor = parent
  }
}
