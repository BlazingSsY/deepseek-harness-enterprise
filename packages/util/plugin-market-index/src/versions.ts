/**
 * Shared plugin market version parsing and comparison with enterprise `-intranet.<N>` revision ordering.
 * Zero Node-specific dependencies so host and browser clients evaluate identical precedence rules.
 * @module @deepseek-ai/dsh-plugin-market-index
 */

import semver from 'semver'

/** Parsed representation of a market plugin version. */
export interface ParsedMarketVersion {
  /** Original version string as supplied by a manifest or market index. */
  readonly raw: string
  /** Validated base SemVer string (without `-intranet.<N>` or build metadata). */
  readonly base: string
  /** Positive enterprise intranet revision (`>= 1`), or `null` for standard SemVer versions. */
  readonly intranetRevision: number | null
}

const INTRANET_VERSION_RE = /^(\d+\.\d+\.\d+)-intranet\.([1-9]\d*)$/u

/**
 * Parse a market plugin version, recognizing enterprise `<X.Y.Z>-intranet.<N>` revisions (`N >= 1`).
 * @param version - raw version string to parse.
 * @returns parsed version details, or `null` when the string is not a valid SemVer or intranet revision.
 */
export function parseMarketVersion(version: string): ParsedMarketVersion | null {
  if (typeof version !== 'string' || version === '') return null
  const withoutBuild = version.split('+')[0] ?? ''
  const match = INTRANET_VERSION_RE.exec(withoutBuild)
  if (match !== null) {
    const base = match[1] as string
    const revisionText = match[2] as string
    if (semver.valid(base) !== base || semver.valid(version) === null) return null
    const intranetRevision = Number(revisionText)
    if (!Number.isSafeInteger(intranetRevision) || intranetRevision < 1) return null
    return { raw: version, base, intranetRevision }
  }
  const valid = semver.valid(version)
  if (valid === null) return null
  return { raw: version, base: valid, intranetRevision: null }
}

/**
 * Check whether a string is a valid market version (standard SemVer or `<X.Y.Z>-intranet.<N>`).
 * @param version - raw version string to validate.
 * @returns `true` when {@link parseMarketVersion} succeeds.
 */
export function isValidMarketVersion(version: string): boolean {
  return parseMarketVersion(version) !== null
}

/**
 * Check whether a market version is treated as a prerelease.
 * Enterprise `-intranet.<N>` revisions (`N >= 1`) are formal stable releases and always return `false`.
 * Pure string/regex implementation with no `semver` calls so browser bundles importing only this helper
 * can tree-shake `semver` away.
 * @param version - raw version string to inspect.
 * @returns `false` for `-intranet.<N>` revisions; otherwise whether the version core (without build metadata) contains `-`.
 */
export function isMarketPrerelease(version: string): boolean {
  const core = version.split('+')[0] ?? ''
  if (INTRANET_VERSION_RE.test(core)) return false
  return core.includes('-')
}

/**
 * Compare two market versions in ascending order: `-1` when `left < right`, `0` when equal, `1` when `left > right`.
 * Invalid versions sort before valid versions; when both are invalid, `left.localeCompare(right)` is used.
 * For equal bases, intranet revisions rank strictly above the base release:
 * `1.0.2-rc.1 < 1.0.2 < 1.0.2-intranet.1 < 1.0.2-intranet.2`.
 * @param left - first version string.
 * @param right - second version string.
 * @returns `-1`, `0`, or `1` (or `localeCompare` result when both are invalid).
 */
export function compareMarketVersions(left: string, right: string): number {
  const leftParsed = parseMarketVersion(left)
  const rightParsed = parseMarketVersion(right)
  if (leftParsed === null && rightParsed === null) return left.localeCompare(right)
  if (leftParsed === null) return -1
  if (rightParsed === null) return 1
  const baseDiff = semver.compare(leftParsed.base, rightParsed.base)
  if (baseDiff !== 0) return baseDiff < 0 ? -1 : 1
  const revisionDiff = (leftParsed.intranetRevision ?? 0) - (rightParsed.intranetRevision ?? 0)
  if (revisionDiff === 0) return 0
  return revisionDiff < 0 ? -1 : 1
}

/**
 * Compare two market versions in descending order (newest first).
 * @param left - first version string.
 * @param right - second version string.
 * @returns negative when `left` is newer than `right`, `0` when equal, positive otherwise.
 */
export function rcompareMarketVersions(left: string, right: string): number {
  return compareMarketVersions(right, left)
}

/**
 * Safely determine whether `candidate` is strictly newer than `current`.
 * Returns `false` without throwing when either version is invalid (such as `'dev'`).
 * @param candidate - prospective newer version string.
 * @param current - currently installed or baseline version string.
 * @returns `true` only when both versions are valid and `candidate > current`.
 */
export function isMarketVersionNewer(candidate: string, current: string): boolean {
  if (parseMarketVersion(candidate) === null || parseMarketVersion(current) === null) return false
  return compareMarketVersions(candidate, current) > 0
}

const COMPARATOR_OP_RE = /^(?:>=|<=|>|<|=|\^|~)$/u
const COMPARATOR_RE = /^(>=|<=|>|<|=|\^|~)?(.+)$/u

/** Split a whitespace-separated comparator clause, joining standalone operators like `>= 1.0.2-intranet.2`. */
function tokenizeClause(clause: string): string[] | null {
  const raw = clause.split(/\s+/u).filter(Boolean)
  if (raw.length === 0) return null
  const tokens: string[] = []
  for (let index = 0; index < raw.length; index += 1) {
    const part = raw[index] as string
    if (COMPARATOR_OP_RE.test(part)) {
      const next = raw[index + 1]
      if (next === undefined || COMPARATOR_OP_RE.test(next)) return null
      tokens.push(`${part}${next}`)
      index += 1
      continue
    }
    tokens.push(part)
  }
  return tokens
}

/** Compute the exclusive SemVer upper bound for `^target` or `~target` based on `base`. */
function upperBoundFor(op: '^' | '~', base: string): string | null {
  const core = base.split('-')[0] ?? ''
  const parts = core.split('.')
  if (parts.length !== 3) return null
  const major = Number(parts[0])
  const minor = Number(parts[1])
  const patch = Number(parts[2])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null
  if (op === '~') return `${String(major)}.${String(minor + 1)}.0`
  if (major > 0) return `${String(major + 1)}.0.0`
  if (minor > 0) return `0.${String(minor + 1)}.0`
  return `0.0.${String(patch + 1)}`
}

/** Evaluate a single standard SemVer range or token against a parsed market version. */
function satisfiesStandardSemver(parsed: ParsedMarketVersion, range: string): boolean {
  if (parsed.intranetRevision !== null) return semver.satisfies(parsed.base, range)
  return semver.prerelease(parsed.raw) !== null
    ? semver.satisfies(parsed.raw, range, { includePrerelease: true })
    : semver.satisfies(parsed.raw, range)
}

/** Evaluate a single comparator token inside a clause containing `-intranet.`. */
function satisfiesIntranetToken(parsed: ParsedMarketVersion, token: string): boolean {
  const match = COMPARATOR_RE.exec(token)
  if (match === null) return false
  const op = match[1] ?? '='
  const target = (match[2] ?? '').trim()
  if (target === '') return false
  const hasIntranetMarker = target.toLowerCase().includes('-intranet.')
  const parsedTarget = parseMarketVersion(target)
  if (parsedTarget === null) {
    if (hasIntranetMarker) return false
    return semver.validRange(token) !== '' && satisfiesStandardSemver(parsed, token)
  }
  if (hasIntranetMarker && parsedTarget.intranetRevision === null) return false
  const diff = compareMarketVersions(parsed.raw, target)
  switch (op) {
    case '=': return diff === 0
    case '>': return diff > 0
    case '>=': return diff >= 0
    case '<': return diff < 0
    case '<=': return diff <= 0
    case '^':
    case '~': {
      if (diff < 0) return false
      const upper = upperBoundFor(op, parsedTarget.base)
      if (upper === null) return false
      return compareMarketVersions(parsed.raw, upper) < 0
    }
    default: return false
  }
}

/**
 * Check whether a market version satisfies a SemVer range, including enterprise `-intranet.<N>` comparator clauses.
 * Standard clauses without `-intranet.` evaluate intranet revisions against their base `X.Y.Z` version and standard
 * prereleases with `{ includePrerelease: true }`. Clauses containing `-intranet.` evaluate exact, `=`, `>`, `>=`,
 * `<`, `<=`, `^`, and `~` comparators using {@link compareMarketVersions}.
 * @param version - raw version string to test.
 * @param range - SemVer range string.
 * @returns `true` when the version is valid and satisfies the range.
 */
export function satisfiesMarketVersion(version: string, range: string): boolean {
  const parsed = parseMarketVersion(version)
  if (parsed === null) return false
  const trimmedRange = range.trim()
  if (trimmedRange === '') return false
  const clauses = trimmedRange.split('||')
  for (const rawClause of clauses) {
    const clause = rawClause.trim()
    if (clause === '') continue
    if (!clause.toLowerCase().includes('-intranet.')) {
      if (satisfiesStandardSemver(parsed, clause)) return true
      continue
    }
    const tokens = tokenizeClause(clause)
    if (tokens === null) continue
    if (tokens.every(token => satisfiesIntranetToken(parsed, token))) return true
  }
  return false
}
