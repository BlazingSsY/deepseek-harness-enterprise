/**
 * Which registries one package operation asks, in order, and what a failed
 * attempt could not reach. A registry is asked with pnpm's `--registry`;
 * `null` is the one pnpm's own configuration names. This module runs in the
 * browser too, through the package's `./registry` entry, so the dialog and
 * the Host follow one rule.
 * @module @deepseek-ai/dsh-plugin-manager/registry
 */

import type { ParsedInstallSpec } from './install-spec.ts'
import type { PluginInstallFailureKind, PluginRegistries, Registry } from './types.ts'

/** npm's own registry: what pnpm names without any configuration, and the one public registry a plan trusts as such. */
export const OFFICIAL_NPM_REGISTRY = 'https://registry.npmjs.org/'

/** Public npmmirror URL shared by the fallback configuration and public-registry comparison. */
export const NPMMIRROR_REGISTRY = 'https://registry.npmmirror.com/'

/** An http(s) URL, as pnpm's `--registry` takes it. */
export const REGISTRY_URL = /^https?:\/\/\S+$/

/**
 * Parse a registry URL into the form pnpm compares registries in: lower-case host, trailing slash.
 * @param url - the registry as configured or requested.
 * @returns the normalized URL.
 * @throws {Error} for anything but an http(s) URL.
 */
export function normalizeRegistry(url: string): string {
  let parsed: URL | undefined
  try { parsed = new URL(url) }
  catch (_invalidUrl) { /* `parsed` stays undefined and the check below throws the registry error */ }
  if (parsed === undefined || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    throw new Error(`a registry must be an http(s) URL: ${url}`)
  }
  if (!parsed.pathname.endsWith('/')) parsed.pathname += '/'
  return parsed.href
}

/**
 * Derive the default enterprise npm registry URL from `enterpriseConfig.authBase`.
 * @param authBase - configured enterprise auth service base URL.
 * @returns the normalized `<origin>/npm/` URL, or undefined when absent or invalid.
 */
export function defaultEnterpriseNpmRegistry(authBase?: string): string | undefined {
  if (authBase === undefined || authBase.trim() === '') return undefined
  try {
    return normalizeRegistry(new URL('/npm/', authBase).href)
  } catch {
    return undefined
  }
}

/** Known public npm registry hosts blocked in enterprise isolation mode. */
const PUBLIC_REGISTRY_HOSTS: ReadonlySet<string> = new Set([
  'registry.npmjs.org',
  'registry.npmmirror.com',
  'registry.yarnpkg.com',
])

/**
 * Return the canonical `origin + pathname` (with trailing slash) used for enterprise registry allowlist checks.
 * Invalid or non-http(s) URLs return `undefined`.
 * @param url - candidate registry URL.
 * @returns normalized `<origin><pathname>/` key, or `undefined` when invalid.
 */
export function registryAllowlistKey(url: string): string | undefined {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    const pathname = parsed.pathname.endsWith('/') ? parsed.pathname : `${parsed.pathname}/`
    return `${parsed.origin}${pathname}`
  } catch {
    return undefined
  }
}

/**
 * Check whether a URL resolves to one of the known public npm registries (official npm, npmmirror, or yarnpkg),
 * ignoring scheme (`http:`/`https:`), query string, hash fragment, and host case. Invalid URLs return `false`.
 * @param url - candidate registry URL.
 * @returns `true` for known public npm registry hosts.
 */
export function isPublicRegistryUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return PUBLIC_REGISTRY_HOSTS.has(parsed.hostname.toLowerCase())
  } catch {
    return false
  }
}

/** Options controlling {@link registryPlan} isolation behavior. */
export interface RegistryPlanOptions {
  /** When `true`, reject pnpm's default `null` registry and strip public npm registries from the plan. */
  readonly enterprise?: boolean
  /** Optional strict allowlist of permitted enterprise registry URLs (matched by normalized origin + pathname). */
  readonly allowedRegistries?: readonly string[]
}

/**
 * The registries one operation asks, first to last.
 *
 * The configured set is the configured first registry and the fallbacks; a
 * requested registry is asked first when it is one of them, alone otherwise,
 * so a private registry never falls through to a public one. pnpm's own
 * registry (`null`) belongs to the set only when what it names is known to
 * be public: npm's own registry or one of the configured fallbacks. While it
 * names anything else, or is unknown, it is asked alone, and a public
 * registry asked instead never falls back into it. A registry pnpm's own
 * configuration already names is asked once.
 * @param requested - the caller's registry; undefined defers to the configured first one.
 * @param configured - the configured first registry, the fallbacks after it, and what pnpm's own configuration names.
 * @param options - optional enterprise isolation mode and allowlist.
 * @returns the registries to ask, in order; never empty.
 */
export function registryPlan(requested: Registry | undefined, configured: PluginRegistries, options?: RegistryPlanOptions): Registry[] {
  const enterprise = options?.enterprise === true
  const allowlist = enterprise && options.allowedRegistries !== undefined
    ? new Set(
      options.allowedRegistries
        .map(registryAllowlistKey)
        .filter((key): key is string => key !== undefined && !isPublicRegistryUrl(key)),
    )
    : undefined
  const isEnterpriseAllowed = (registry: Registry): boolean => {
    if (registry === null || isPublicRegistryUrl(registry)) return false
    if (allowlist === undefined) return true
    const key = registryAllowlistKey(registry)
    return key !== undefined && allowlist.has(key)
  }
  const own = configured.resolved === null ? null : normalizeRegistry(configured.resolved)
  const fallbacks = configured.fallbackRegistries
    .map(normalizeRegistry)
    .filter(url => !enterprise || isEnterpriseAllowed(url))
  const ownIsPublic = own !== null && (own === OFFICIAL_NPM_REGISTRY || fallbacks.includes(own))
  // What a registry is compared as: pnpm's own registry stands for the URL it names, once that is known.
  const keyOf = (registry: Registry): string | null => registry === null ? own : normalizeRegistry(registry)
  const known: Registry[] = []
  const keys: (string | null)[] = []
  for (const registry of [configured.registry, ...fallbacks]) {
    if (enterprise && !isEnterpriseAllowed(registry)) continue
    if (registry === null && !ownIsPublic) continue
    const key = keyOf(registry)
    if (keys.includes(key)) continue
    known.push(registry === null ? null : normalizeRegistry(registry))
    keys.push(key)
  }
  const first = requested === undefined ? configured.registry : requested
  if (enterprise && (first === null || isPublicRegistryUrl(first))) {
    throw new Error('Public npm registries are disabled in enterprise mode')
  }
  if (enterprise && !isEnterpriseAllowed(first)) {
    throw new Error(`Registry is not allowed in enterprise mode: ${first}`)
  }
  const firstKey = keyOf(first)
  const normalizedFirst = first === null ? null : normalizeRegistry(first)
  // A private or unknown registry of pnpm's own, whichever way it was asked for, is asked alone.
  if ((first === null || firstKey === own) && !ownIsPublic) return [normalizedFirst]
  if (!keys.includes(firstKey)) return [normalizedFirst]
  return [normalizedFirst, ...known.filter((_registry, index) => keys[index] !== firstKey)]
}

/** The failures after which another registry can answer differently: this one was unreachable, or its copy may be stale. */
const NEXT_REGISTRY_KINDS: ReadonlySet<PluginInstallFailureKind> = new Set(['network', 'timeout', 'not-found', 'no-matching-version'])

/** A line of pnpm or git output that reports a failure, as opposed to a warning or progress line. */
const ERROR_LINE = /ERR_|ERROR|\berror\b|fatal:|Could not resolve|unable to access|ssh:|\bE[A-Z]{4,}\b/

/**
 * What a failed attempt could not reach or get an answer from.
 * @param kind - how the attempt failed.
 * @param log - what the attempt printed.
 * @param spec - the spec the attempt installed.
 * @returns `registry` for a failure another registry can change; `spec-host` when an error line names the host a git
 * or tarball spec is fetched from, which no registry stands in for; `other` for a failure neither explains.
 */
export function attributeFailure(kind: PluginInstallFailureKind, log: string, spec: ParsedInstallSpec): 'registry' | 'spec-host' | 'other' {
  if (!NEXT_REGISTRY_KINDS.has(kind)) return 'other'
  const host = spec.kind === 'git' || spec.kind === 'tarball' ? spec.host?.toLowerCase() : undefined
  if (host === undefined) return 'registry'
  const named = log.split('\n').some(line => ERROR_LINE.test(line) && line.toLowerCase().includes(host))
  return named ? 'spec-host' : 'registry'
}
