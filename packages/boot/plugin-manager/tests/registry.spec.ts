/** Which registries an operation asks, in order, and what a failed attempt could not reach: pure, table-driven. */

import { describe, expect, it } from 'vitest'
import { parseInstallSpec } from '../src/install-spec.ts'
import {
  attributeFailure, defaultEnterpriseNpmRegistry, isPublicRegistryUrl, normalizeRegistry, NPMMIRROR_REGISTRY,
  OFFICIAL_NPM_REGISTRY, registryAllowlistKey, registryPlan, REGISTRY_URL,
} from '../src/registry.ts'

const MIRROR = 'https://registry.npmmirror.com/'
const CORP = 'https://npm.corp.example/'

describe('normalizeRegistry', () => {
  it('parses an http(s) URL into pnpm\'s comparison form: lower-case host, trailing slash', () => {
    expect(normalizeRegistry('https://REGISTRY.npmmirror.com')).toBe(MIRROR)
    expect(normalizeRegistry('http://npm.corp.example:4873/prefix')).toBe('http://npm.corp.example:4873/prefix/')
    expect(normalizeRegistry(MIRROR)).toBe(MIRROR)
  })

  it('refuses anything but an http(s) URL, as REGISTRY_URL does', () => {
    for (const url of ['registry.npmmirror.com', 'ftp://x/', 'file:///tmp', '', 'https://']) {
      expect(() => normalizeRegistry(url), url).toThrow(/http\(s\) URL/)
      expect(REGISTRY_URL.test(url), url).toBe(false)
    }
    expect(REGISTRY_URL.test(MIRROR)).toBe(true)
  })
})

describe('defaultEnterpriseNpmRegistry', () => {
  it('derives normalized <origin>/npm/ for http(s) authBase URLs and returns undefined otherwise', () => {
    expect(defaultEnterpriseNpmRegistry('https://portal.intra.test/auth')).toBe('https://portal.intra.test/npm/')
    expect(defaultEnterpriseNpmRegistry('http://PORTAL.intra.test:8080/api/v1')).toBe('http://portal.intra.test:8080/npm/')
    expect(defaultEnterpriseNpmRegistry(undefined)).toBeUndefined()
    expect(defaultEnterpriseNpmRegistry('')).toBeUndefined()
    expect(defaultEnterpriseNpmRegistry('   ')).toBeUndefined()
    expect(defaultEnterpriseNpmRegistry('ftp://portal.intra.test/auth')).toBeUndefined()
    expect(defaultEnterpriseNpmRegistry('not a url')).toBeUndefined()
  })
})

describe('registryPlan', () => {
  /** The shipped configuration on a machine whose pnpm names npm's own registry. */
  const shipped = { registry: null, fallbackRegistries: [MIRROR], resolved: OFFICIAL_NPM_REGISTRY }

  it('asks pnpm\'s own registry first, then the fallbacks, when pnpm\'s own is the public one', () => {
    expect(registryPlan(undefined, shipped)).toEqual([null, MIRROR])
    expect(registryPlan(null, shipped)).toEqual([null, MIRROR])
  })

  it('moves a requested registry to the front when it is one of the configured set', () => {
    expect(registryPlan(MIRROR, shipped)).toEqual([MIRROR, null])
    expect(registryPlan('https://REGISTRY.npmmirror.com', shipped)).toEqual([MIRROR, null])
    expect(registryPlan(null, { registry: MIRROR, fallbackRegistries: [], resolved: OFFICIAL_NPM_REGISTRY })).toEqual([null])
  })

  it('asks a registry outside the configured set alone, never followed by a public one', () => {
    expect(registryPlan(CORP, shipped)).toEqual([CORP])
    expect(registryPlan(undefined, { registry: CORP, fallbackRegistries: [], resolved: OFFICIAL_NPM_REGISTRY })).toEqual([CORP])
    expect(registryPlan(undefined, { registry: CORP, fallbackRegistries: [MIRROR], resolved: OFFICIAL_NPM_REGISTRY }))
      .toEqual([CORP, MIRROR])
  })

  it('keeps pnpm\'s own registry alone when it names a private one, and never falls back into it', () => {
    const corporate = { ...shipped, resolved: CORP }
    expect(registryPlan(undefined, corporate)).toEqual([null])
    expect(registryPlan(null, corporate)).toEqual([null])
    // The same registry typed by URL is the private one too.
    expect(registryPlan(CORP, corporate)).toEqual([CORP])
    // A public mirror picked over a private default is asked alone: the private registry is not a fallback for it.
    expect(registryPlan(MIRROR, corporate)).toEqual([MIRROR])
  })

  it('keeps pnpm\'s own registry alone while what it names is unknown', () => {
    const unknown = { ...shipped, resolved: null }
    expect(registryPlan(undefined, unknown)).toEqual([null])
    expect(registryPlan(MIRROR, unknown)).toEqual([MIRROR])
  })

  it('asks a registry once when pnpm\'s own configuration already names a fallback', () => {
    const mirrored = { ...shipped, resolved: MIRROR }
    expect(registryPlan(undefined, mirrored)).toEqual([null])
    expect(registryPlan(MIRROR, mirrored)).toEqual([MIRROR])
    expect(registryPlan(undefined, { registry: null, fallbackRegistries: [MIRROR, CORP], resolved: MIRROR })).toEqual([null, CORP])
  })

  it('keeps an enterprise registry completely isolated even when pnpm resolves the public npm registry', () => {
    const enterprise = 'https://portal.intra.test/npm/'
    const configured = { registry: enterprise, fallbackRegistries: [], resolved: OFFICIAL_NPM_REGISTRY }
    expect(registryPlan(undefined, configured)).toEqual([enterprise])
    expect(registryPlan(enterprise, configured)).toEqual([enterprise])
  })

  it('lists each registry once', () => {
    expect(registryPlan(undefined, { registry: MIRROR, fallbackRegistries: [MIRROR, CORP], resolved: OFFICIAL_NPM_REGISTRY }))
      .toEqual([MIRROR, CORP])
  })

  it('rejects null and public npm registries and strips public fallbacks in enterprise mode', () => {
    const enterprise = 'https://portal.intra.test/npm/'
    const configured = { registry: enterprise, fallbackRegistries: [MIRROR, OFFICIAL_NPM_REGISTRY, CORP], resolved: OFFICIAL_NPM_REGISTRY }
    expect(isPublicRegistryUrl(OFFICIAL_NPM_REGISTRY)).toBe(true)
    expect(isPublicRegistryUrl(NPMMIRROR_REGISTRY)).toBe(true)
    expect(isPublicRegistryUrl('http://registry.npmjs.org/')).toBe(true)
    expect(isPublicRegistryUrl('https://registry.npmjs.org/?a=1')).toBe(true)
    expect(isPublicRegistryUrl('https://registry.yarnpkg.com/')).toBe(true)
    expect(isPublicRegistryUrl('https://REGISTRY.YARNPKG.COM/#frag')).toBe(true)
    expect(isPublicRegistryUrl(enterprise)).toBe(false)
    expect(isPublicRegistryUrl('garbage')).toBe(false)
    expect(registryAllowlistKey('https://PORTAL.intra.test/npm?a=1')).toBe('https://portal.intra.test/npm/')
    expect(registryAllowlistKey('ftp://portal.intra.test/npm/')).toBeUndefined()
    expect(registryPlan(undefined, configured, { enterprise: true })).toEqual([enterprise, CORP])
    expect(registryPlan(undefined, configured, { enterprise: true, allowedRegistries: [enterprise] })).toEqual([enterprise])
    expect(() => registryPlan(CORP, configured, { enterprise: true, allowedRegistries: [enterprise] }))
      .toThrow(/not allowed in enterprise mode/i)
    expect(() => registryPlan(null, configured, { enterprise: true })).toThrow(/disabled in enterprise mode/i)
    expect(() => registryPlan(OFFICIAL_NPM_REGISTRY, configured, { enterprise: true })).toThrow(/disabled in enterprise mode/i)
    expect(() => registryPlan('http://registry.npmjs.org/', configured, { enterprise: true })).toThrow(/disabled in enterprise mode/i)
    expect(() => registryPlan('https://registry.npmjs.org/?a=1', configured, { enterprise: true })).toThrow(/disabled in enterprise mode/i)
    expect(() => registryPlan('https://registry.yarnpkg.com/', configured, { enterprise: true })).toThrow(/disabled in enterprise mode/i)
    expect(() => registryPlan(NPMMIRROR_REGISTRY, configured, { enterprise: true })).toThrow(/disabled in enterprise mode/i)
  })
})

describe('attributeFailure', () => {
  const name = parseInstallSpec('dsh-x')
  const git = parseInstallSpec('github:acme/dsh-x')
  const tarball = parseInstallSpec('https://cdn.example.com/dsh-x-1.0.0.tgz')
  const registryLog = 'ERR_PNPM_META_FETCH_FAIL  GET https://registry.npmjs.org/dsh-x: getaddrinfo ENOTFOUND registry.npmjs.org'

  it('lays a failure another registry can change at the registry: unreachable, or a copy it lacks', () => {
    for (const kind of ['network', 'timeout', 'not-found', 'no-matching-version'] as const) {
      expect(attributeFailure(kind, registryLog, name), kind).toBe('registry')
    }
  })

  it('lays a failure no registry would change at neither', () => {
    for (const kind of ['build-blocked', 'disk-full', 'permission', 'integrity', 'pnpm-missing', 'unknown'] as const) {
      expect(attributeFailure(kind, registryLog, name), kind).toBe('other')
    }
  })

  it('lays a failure whose error line names the host a git or tarball spec is fetched from at that host', () => {
    expect(attributeFailure('network', 'fatal: unable to access \'https://github.com/acme/dsh-x/\': Could not resolve host: github.com', git)).toBe('spec-host')
    expect(attributeFailure('network', 'ssh: Could not resolve hostname GITHUB.COM: nodename nor servname provided', git)).toBe('spec-host')
    expect(attributeFailure('network', 'ERR_PNPM_FETCH_502  GET https://cdn.example.com/dsh-x-1.0.0.tgz: Bad Gateway', tarball)).toBe('spec-host')
    // The same specs' dependencies still come from the registry.
    expect(attributeFailure('network', registryLog, git)).toBe('registry')
    expect(attributeFailure('network', registryLog, tarball)).toBe('registry')
    expect(attributeFailure('not-found', 'ERR_PNPM_FETCH_404  GET https://registry.npmjs.org/left-pad: Not Found - 404', git)).toBe('registry')
  })

  it('reads the host only off error lines, not off a warning that links to it', () => {
    const log = [
      'WARN  deprecated left-pad@1.0.0: see https://github.com/acme/dsh-x#readme',
      'ERR_PNPM_META_FETCH_FAIL  GET https://registry.npmjs.org/left-pad: ETIMEDOUT',
    ].join('\n')
    expect(attributeFailure('network', log, git)).toBe('registry')
  })

  it('reads a failure that names no host as the registry\'s', () => {
    expect(attributeFailure('network', 'ECONNRESET', git)).toBe('registry')
    expect(attributeFailure('network', 'socket hang up', name)).toBe('registry')
  })
})
