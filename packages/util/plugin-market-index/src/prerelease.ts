/**
 * Pure prerelease detection for plugin market versions with zero external dependencies.
 * Separated from `versions.ts` so browser bundles can classify `-intranet.<N>` revisions without pulling in `semver`.
 * @module @deepseek-ai/dsh-plugin-market-index/prerelease
 */

/** Matches enterprise `<X.Y.Z>-intranet.<N>` revisions (`N >= 1`). */
export const INTRANET_VERSION_RE = /^(\d+\.\d+\.\d+)-intranet\.([1-9]\d*)$/u

/**
 * Check whether a market version is treated as a prerelease.
 * Enterprise `-intranet.<N>` revisions (`N >= 1`) are formal stable releases and always return `false`.
 * Pure string/regex implementation with no `semver` calls so browser bundles importing only this helper
 * never pull in `semver`.
 * @param version - raw version string to inspect.
 * @returns `false` for `-intranet.<N>` revisions; otherwise whether the version core (without build metadata) contains `-`.
 */
export function isMarketPrerelease(version: string): boolean {
  const core = version.split('+')[0] ?? ''
  if (INTRANET_VERSION_RE.test(core)) return false
  return core.includes('-')
}
