/** Host reader of configured plugin market indexes for the Discover page and the `plugin_market` tool. */

import { isAbsolute, join, resolve } from 'node:path'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { evaluatePluginCompatibility, getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot'
import {
  isMarketPrerelease, isMarketVersionNewer, isValidMarketVersion, marketInstallTarget,
  type MarketIndex, type MarketPlugin, type MarketVersion,
} from '@deepseek-ai/dsh-plugin-market-index'
import { parseGitMarketIndexSource } from '@deepseek-ai/dsh-plugin-market-index/source'
import type { BundleInfo } from '@deepseek-ai/dsh-plugin-manager/types'
// Also declares the `pluginManager` service this one reads bundles from.
import { pinnedGitOrigin } from '@deepseek-ai/dsh-plugin-manager'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import {
  DetailFailure, detailImageResponse, languageChain, NPM_FILE_SOURCES, npmFileSourceOrder, npmFiles,
} from '@deepseek-ai/dsh-plugin-detail'
import type { NpmFileSource } from '@deepseek-ai/dsh-plugin-detail/types'
import { DetailReader, repositoryOf, type DetailLocation, type RepositoryLocation } from './detail.ts'
import { repositoryFiles, type RepositoryFileOptions } from './detail-files.ts'
import { enterpriseMarketDetailFiles, isEnterpriseDetailIndex } from './enterprise-detail.ts'
import { normalizeIndexUrl } from './index-url.ts'
import { RepositoryCache } from './repository-cache.ts'
import { parseIndexInWorker } from './parse-thread.ts'
import { MarketSearch } from './search.ts'
// Type-only: `settings.update`, the Loader's `loader/volatile-update` event, and the `connection` Fetch routes.
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {
  InstalledPluginUpdateItem, MarketCompatibility, MarketIndexSummary, MarketInstallation, MarketListingEntry,
  MarketListingVersion, MarketQuery, MarketSearchResult, PluginDetail,
} from './types.ts'

export type * from './types.ts'
export { PluginMarketError, type PluginMarketErrorCode } from './error.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Configured plugin market index sources and their validated listings. */
    pluginMarket: PluginMarket
  }
}

/** Index sources and fetch limits. */
export interface Config {
  /** Index URLs in display order; Settings and `setIndexes` write this field without remounting the service. */
  indexes: Volatile<string[]>
  /** Deadline for an HTTP index or detail file request, including its body. */
  fetchTimeoutMs: number
  /** Largest accepted index body in bytes. */
  maxBytes: number
  /** Lifetime of a successfully read index document, a detail read result, and a repository's default-branch commit. */
  cacheTtlMs: number
  /** Largest detail document in bytes. */
  detailMaxBytes: number
  /** Largest image beside a detail document in bytes. */
  detailImageMaxBytes: number
  /** Largest amount in bytes one Git command adds to a partial clone; a repository whose fetch adds more is not read. */
  detailRepositoryMaxBytes: number
  /** Largest total size of the partial clones; least recently used ones are deleted beyond it. */
  detailCacheMaxBytes: number
  /** Directory of the partial clones, relative to the profile directory; absent means `.plugin-market/repositories`. */
  detailCacheDir?: string
  /** Deadline for a Git index read and for each Git command used to read an index or plugin details. */
  detailGitTimeoutMs: number
  /** npm file CDNs read in order; a read's `npmFileSources` moves the CDNs it names first. */
  detailNpmFileSources: NpmFileSource[]
  /** Hosts serving the GitLab repository files API. */
  detailGitlabHosts: string[]
}

/** The exact diagnostic of a failure, including a non-Error rejection. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Causes followed below a rejection; a deeper or cyclic chain is cut there. */
const MAX_CAUSES = 4

/** A rejection with its cause chain: a Node `fetch` failure is a bare `fetch failed` whose reason is its cause. */
function causeChainOf(error: unknown, depth = 0): string {
  return error instanceof Error && error.cause !== undefined && depth < MAX_CAUSES
    ? `${error.message}: ${causeChainOf(error.cause, depth + 1)}`
    : messageOf(error)
}

/** The Fetch route serving images beside detail documents. */
const DETAIL_FILE_PATH = '/api/plugin-market/detail-file'

/** Registries whose packages the public npm file CDNs serve. */
const PUBLIC_REGISTRIES = new Set(['registry.npmjs.org', 'registry.npmmirror.com'])

/**
 * Derive the default enterprise plugin market index URL from `enterpriseConfig.authBase`.
 * @param authBase - configured enterprise auth service base URL.
 * @returns the normalized `<origin>/plugin-market/index.json` URL, or undefined when absent or invalid.
 */
export function defaultEnterpriseIndexUrl(authBase?: string): string | undefined {
  if (authBase === undefined || authBase.trim() === '') return undefined
  try {
    return normalizeIndexUrl(new URL('/plugin-market/index.json', authBase).href)
  } catch {
    return undefined
  }
}

/** Largest page `search` returns. */
const MAX_LIMIT = 100

/** One fetched index document with its search state. */
interface IndexDocument {
  readonly index: MarketIndex
  /** Unix milliseconds. */
  readonly fetchedAt: number
  readonly search: MarketSearch
}

interface CachedIndex {
  readonly document: IndexDocument
  readonly expiresAt: number
}

/** Fetches, validates, and caches configured market indexes; annotates entries with the profile's installation facts. */
export default class PluginMarket extends TypertRemoteService {
  static inject = ['pluginManager']

  static Config = z.object({
    indexes: z.array(z.string().pattern(/^(?:https?|git\+(?:https|ssh)):\/\/\S+$/u)).default([]).volatile(),
    fetchTimeoutMs: z.natural().min(1).max(MAX_TIMER_DELAY_MS).default(15000),
    maxBytes: z.natural().min(1).default(128 * 1024 * 1024),
    cacheTtlMs: z.natural().default(600000),
    detailMaxBytes: z.natural().min(1).default(1024 * 1024),
    detailImageMaxBytes: z.natural().min(1).default(5 * 1024 * 1024),
    detailRepositoryMaxBytes: z.natural().min(1).default(50 * 1024 * 1024),
    detailCacheMaxBytes: z.natural().min(1).default(500 * 1024 * 1024),
    detailCacheDir: z.string(),
    detailGitTimeoutMs: z.natural().min(1).max(MAX_TIMER_DELAY_MS).default(60000),
    detailNpmFileSources: z.array(z.union(NPM_FILE_SOURCES)).min(1).default([...NPM_FILE_SOURCES]),
    detailGitlabHosts: z.array(z.string()).default(['gitlab.com']),
  })

  private readonly lifetime = new AbortController()
  private readonly cache = new Map<string, CachedIndex>()
  private readonly pending = new Map<string, Promise<IndexDocument>>()
  private readonly errors = new Map<string, string>()
  private readonly entryId: string | undefined
  private readonly repositories: RepositoryCache
  private readonly details: DetailReader

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'pluginMarket')
    this.entryId = ctx.fiber.entry?.options.id
    const profile = ctx.get('profileContext')
    const cacheDir = profile === undefined
      ? config.detailCacheDir
      : resolve(profile.dir, config.detailCacheDir ?? join('.plugin-market', 'repositories'))
    if (cacheDir === undefined || !isAbsolute(cacheDir)) throw new Error('plugin-market: detailCacheDir must be an absolute path when the service runs without a dsh profile')
    const lifetime = this.lifetime.signal
    this.repositories = new RepositoryCache({
      dir: cacheDir, maxRepositoryBytes: config.detailRepositoryMaxBytes, maxCacheBytes: config.detailCacheMaxBytes,
      // The URL forms repositories are read from, and ssh, which `url.<base>.insteadOf` or the retry after a refused http(s) fetch uses.
      timeoutMs: config.detailGitTimeoutMs, ttlMs: config.cacheTtlMs, transports: ['https', 'http', 'ssh'], lifetime,
      // Bounds how far a fetch overshoots `detailRepositoryMaxBytes`; directory walks cost little at this rate.
      sizePollMs: 200,
    })
    this.details = new DetailReader(
      { maxDocumentBytes: config.detailMaxBytes, maxImageBytes: config.detailImageMaxBytes, ttlMs: config.cacheTtlMs },
      this.detailRepositoryOptions(),
    )
    ctx.inject(['connection'], (scope) => {
      scope.effect(() => scope.connection.fetch.register({
        path: DETAIL_FILE_PATH, methods: ['GET'], requestBody: 'buffered', fetch: request => this.serveDetailFile(request),
      }), `plugin-market: ${DETAIL_FILE_PATH}`)
    })
    ctx.on('loader/volatile-update', () => {
      const configured = new Set(this.sources().flatMap(source => source.error === undefined ? [source.url] : []))
      for (const url of [...this.cache.keys(), ...this.errors.keys()]) {
        if (!configured.has(url)) {
          this.cache.delete(url)
          this.errors.delete(url)
        }
      }
      ctx.emit('plugin-market/changed')
    })
    ctx.effect(() => async () => {
      this.lifetime.abort(new Error('Plugin market disposed'))
      await Promise.allSettled([...this.pending.values(), this.repositories.settled()])
    })
  }

  /**
   * List the configured index sources without fetching them.
   * @returns every source in order, with the title of its last successful read and, when the last read failed, its error.
   */
  @Remote
  listIndexes(): MarketIndexSummary[] {
    const enterprise = this.ctx.get('enterpriseConfig') !== undefined
    return this.sources().map(({ url, error: invalid }) => {
      const index = this.cache.get(url)?.document.index
      const error = invalid ?? this.errors.get(url)
      return {
        url,
        ...enterprise ? { enterprise: true } : {},
        ...index === undefined ? {} : { title: index.title, ...index.description === undefined ? {} : { description: index.description } },
        ...error === undefined ? {} : { error },
      }
    })
  }

  /**
   * Replace the configured index sources through Settings, without remounting this service.
   * `plugin-market/changed` announces the committed list. A URL already configured is kept as written, so a client can
   * add or remove sources beside one that `listIndexes` reports as unusable.
   * @param urls - index URLs in display order.
   * @throws {RemoteError} `plugin-market/invalid-index-url` for an invalid new URL or a repeated URL;
   * `plugin-market/settings-unavailable` without Settings or a profile entry.
   */
  @Remote
  async setIndexes(urls: string[]): Promise<void> {
    if (this.ctx.get('enterpriseConfig') !== undefined) {
      for (const url of urls) {
        if (!this.isSameOriginAsEnterprise(url)) {
          throw new RemoteError(
            'plugin-market/invalid-index-url',
            `External index sources are disabled in enterprise mode: ${url}`,
            { url, reason: 'enterprise-restricted' },
          )
        }
      }
    }
    const configured = new Set(this.config.indexes.get())
    const normalized = urls.map(url => configured.has(url) ? url : normalizeIndexUrl(url))
    // A kept URL compares by its canonical form when it has one, so a new spelling of it counts as a repeat.
    const keys = normalized.map(url => URL.canParse(url) ? new URL(url).href : url)
    const repeated = normalized.find((_url, position) => keys.indexOf(keys[position] as string) !== position)
    if (repeated !== undefined) {
      throw new RemoteError('plugin-market/invalid-index-url', `Index source listed twice: ${repeated}`, { url: repeated, reason: 'duplicate' })
    }
    const settings = this.ctx.get('settings')
    if (settings === undefined || this.entryId === undefined) {
      throw new RemoteError('plugin-market/settings-unavailable', 'Index sources require the settings service and a profile entry', {})
    }
    await settings.update(this.entryId, { indexes: normalized })
  }

  /**
   * Return one page of the plugins of a configured index that match a query. Concurrent reads of a URL share one
   * fetch; a successful document is reused for `cacheTtlMs` unless `refresh` is set. Matching and ordering read only
   * the document; installation status and compatibility are computed for the returned page on every call.
   * @param url - a configured index URL.
   * @param query - text, filters, order, page, and whether to bypass the cached document.
   * @returns the index header, the page's plugins with each plugin's default version and installation status and each
   *   version's compatibility and install arguments, the number of matches, and the next page's offset.
   * @throws {RemoteError} `plugin-market/invalid-query`, `plugin-market/unknown-index`, `plugin-market/invalid-index-url`,
   *   `plugin-market/fetch-failed`, or `plugin-market/invalid-index`.
   */
  @Remote
  async search(url: string, query: MarketQuery): Promise<MarketSearchResult> {
    if (!Number.isSafeInteger(query.offset) || query.offset < 0) {
      throw new RemoteError('plugin-market/invalid-query', 'offset must be a non-negative integer', { field: 'offset', reason: 'range' })
    }
    if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > MAX_LIMIT) {
      throw new RemoteError('plugin-market/invalid-query', `limit must be an integer from 1 to ${String(MAX_LIMIT)}`, { field: 'limit', reason: 'range' })
    }
    const document = await this.document(url, query.refresh === true, query.fetchedAt)
    const matching = await document.search.select(query)
    const page = matching.slice(query.offset, query.offset + query.limit)
    const listing = await this.annotator(page.map(plugin => plugin.name))
    const next = query.offset + page.length
    const { index } = document
    return {
      url,
      title: index.title,
      ...index.description === undefined ? {} : { description: index.description },
      metadata: index.metadata,
      fetchedAt: document.fetchedAt,
      entries: page.map(listing),
      total: matching.length,
      nextOffset: next < matching.length ? next : null,
    }
  }

  /**
   * Silently check configured market indexes for newer compatible versions of installed profile bundles.
   * Unreachable, timed-out, or invalid index sources are skipped without throwing.
   * @param options - `refresh` bypasses cached index documents when true.
   * @returns upgrade candidates sorted by `packageName`, preferring the highest compatible stable version.
   */
  @Remote
  async checkInstalledUpdates(options?: { refresh?: boolean }): Promise<InstalledPluginUpdateItem[]> {
    const enterpriseConfig = this.ctx.get('enterpriseConfig')
    const enterpriseUrl = defaultEnterpriseIndexUrl(enterpriseConfig?.authBase)
    const sources = enterpriseConfig !== undefined
      ? (enterpriseUrl === undefined ? [] : [{ url: enterpriseUrl }])
      : this.sources().filter(source => source.error === undefined)
    if (sources.length === 0) return []
    const bundles = await this.ctx.pluginManager.listBundles()
    const updatable = new Map<string, BundleInfo & { readonly version: string }>()
    for (const bundle of bundles) {
      if (
        bundle.installed
        && bundle.availability === 'profile'
        && !bundle.official
        && bundle.readOnlyReason === undefined
        && bundle.version !== undefined
        && isValidMarketVersion(bundle.version)
      ) {
        updatable.set(bundle.name, { ...bundle, version: bundle.version })
      }
    }
    if (updatable.size === 0) return []
    const { exemptions } = this.ctx.pluginManager.listVersionExemptions()
    const runtimeVersion = getDshRuntimeVersion()
    const best = new Map<string, InstalledPluginUpdateItem>()
    for (const source of sources) {
      let document: IndexDocument
      try {
        document = await this.document(source.url, options?.refresh === true)
      } catch {
        continue
      }
      for (const plugin of document.index.plugins) {
        const bundle = updatable.get(plugin.name)
        if (bundle === undefined) continue
        const listing = listingOf(plugin, [bundle], exemptions, runtimeVersion)
        const candidates = listing.versions.filter(version =>
          version.update && (version.compatibility.compatible || version.compatibility.exempted))
        if (candidates.length === 0) continue
        const chosen = candidates.find(version => !isMarketPrerelease(version.version)) ?? candidates[0]
        if (chosen === undefined || !isMarketVersionNewer(chosen.version, bundle.version)) continue
        const existing = best.get(plugin.name)
        if (existing !== undefined && !isBetterUpdateVersion(chosen.version, existing.targetVersion)) continue
        best.set(plugin.name, {
          packageName: plugin.name,
          title: localizedTitleOf(plugin),
          installedVersion: bundle.version,
          targetVersion: chosen.version,
          indexUrl: source.url,
          ...updateInstallFields(chosen),
        })
      }
    }
    return [...best.values()].sort((left, right) => left.packageName.localeCompare(right.packageName))
  }

  /**
   * Read one plugin of a configured index, using the cached document as `search` does.
   * @param url - a configured index URL.
   * @param name - the plugin's package name.
   * @returns the plugin with its default version, installation status, and annotated versions; undefined when the
   *   index does not list it.
   * @throws {RemoteError} `plugin-market/unknown-index`, `plugin-market/invalid-index-url`, `plugin-market/fetch-failed`,
   *   or `plugin-market/invalid-index`.
   */
  async entry(url: string, name: string): Promise<MarketListingEntry | undefined> {
    const plugin = (await this.document(url, false)).index.plugins.find(candidate => candidate.name === name)
    return plugin === undefined ? undefined : (await this.annotator([plugin.name]))(plugin)
  }

  /**
   * Read the long description of one listed version of a plugin market entry, from the version's source: the npm file
   * CDNs for a public npm version, or its pinned Git commit. The Markdown file the package's locale `meta.detail` names
   * in `language` comes first, then the package's README, then the README of the entry's `repository`, or for an npm
   * version without one, of its `package.json` `repository`, at the default branch. An npm version from another
   * registry has no readable package files, so only the entry's `repository` is read.
   * @param url - a configured index URL.
   * @param name - the plugin's package name.
   * @param version - one listed version.
   * @param language - the display language, such as `zh-CN`; documents fall back through its prefixes to English.
   * @param options - `refresh` reads again instead of reusing a result cached for `cacheTtlMs`; `npmFileSources` names
   *   npm file CDNs to ask first for an npm version, in order; configured CDNs it omits follow, and CDNs that are not
   *   configured are not asked.
   * @returns the document with its origin and image document id, or `none`.
   * @throws {RemoteError} the failures of `search`, `plugin-market/unknown-plugin` for an unlisted plugin or version,
   *   `plugin-market/invalid-query`, or `plugin-market/detail-unavailable`.
   */
  @Remote
  async readEntryDetail(
    url: string, name: string, version: string, language: string, options?: { refresh?: boolean; npmFileSources?: NpmFileSource[] },
  ): Promise<PluginDetail> {
    const languages = this.languages(language)
    const plugin = (await this.document(url, false)).index.plugins.find(candidate => candidate.name === name)
    const listed = plugin?.versions.find(candidate => candidate.version === version)
    if (plugin === undefined || listed === undefined) {
      throw new RemoteError('plugin-market/unknown-plugin', `${url} lists no ${name}@${version}`, { name, version })
    }
    const declared = plugin.repository
    const found = declared === undefined ? undefined : repositoryOf(declared.url)
    let repository: RepositoryLocation | undefined = found === undefined ? undefined : { ...found, directory: declared?.directory ?? '' }
    const { source } = listed
    const enterpriseMode = this.ctx.get('enterpriseConfig') !== undefined
    if (enterpriseMode) {
      if (source.type === 'git' || !this.isSameOriginAsEnterprise(url)) return { status: 'none' }
      if (source.registry !== undefined
        && (PUBLIC_REGISTRIES.has(new URL(source.registry).host.toLowerCase()) || !this.isSameOriginAsEnterprise(source.registry))) {
        return { status: 'none' }
      }
      if (!isEnterpriseDetailIndex(url, source.registry)) return { status: 'none' }
      const enterpriseLocation: DetailLocation = {
        dir: '',
        repository: undefined,
        files: enterpriseMarketDetailFiles(url, name, version, {
          timeoutMs: this.config.fetchTimeoutMs,
          lifetime: this.lifetime.signal,
          languages,
        }),
      }
      const detail = await this.readDetail(enterpriseLocation, languages, options?.refresh === true)
      return detail.status === 'found' ? { ...detail, enterprise: true } : detail
    }
    let location: DetailLocation
    if (source.type === 'git') {
      const ref = repositoryOf(source.url)
      /* v8 ignore next -- parseMarketIndex admits only https Git URLs with an owner and a project */
      if (ref === undefined) return { status: 'none' }
      const dir = source.path ?? ''
      // A repository that names the source directory itself adds nothing to the source.
      if (repository?.url === ref.url && repository.directory === dir) repository = undefined
      location = { files: repositoryFiles(ref, source.commit, this.detailRepositoryOptions()), dir, repository }
    } else if (source.registry === undefined || PUBLIC_REGISTRIES.has(new URL(source.registry).host)) {
      location = this.npmLocation(name, version, repository ?? 'manifest', options?.npmFileSources ?? [])
    } else if (isEnterpriseDetailIndex(url, source.registry)) {
      location = {
        dir: '',
        repository: undefined,
        files: enterpriseMarketDetailFiles(url, name, version, {
          timeoutMs: this.config.fetchTimeoutMs,
          lifetime: this.lifetime.signal,
          languages,
        }),
      }
    } else {
      location = { dir: '', repository }
    }
    return await this.readDetail(location, languages, options?.refresh === true)
  }

  private languages(language: string): string[] {
    try {
      return languageChain(language)
    } catch (error) {
      throw new RemoteError('plugin-market/invalid-query', messageOf(error), { field: 'language', reason: 'format' }, { cause: error })
    }
  }

  private detailRepositoryOptions(): RepositoryFileOptions {
    const { config } = this
    return {
      timeoutMs: config.fetchTimeoutMs, lifetime: this.lifetime.signal,
      gitlabHosts: config.detailGitlabHosts.map(host => host.toLowerCase()), cache: this.repositories,
    }
  }

  /** The detail location of a published npm version on the configured CDNs, the preferred ones first. */
  private npmLocation(name: string, version: string, repository: RepositoryLocation | 'manifest', preferred: readonly string[]): DetailLocation {
    const sources = npmFileSourceOrder(this.config.detailNpmFileSources, preferred)
    return { dir: '', repository, files: npmFiles(name, version, sources, { timeoutMs: this.config.fetchTimeoutMs, lifetime: this.lifetime.signal }) }
  }

  private async readDetail(location: DetailLocation, languages: readonly string[], refresh: boolean): Promise<PluginDetail> {
    try {
      return await this.details.read(location, languages, refresh)
    } catch (error) {
      if (!(error instanceof DetailFailure)) throw error
      throw new RemoteError('plugin-market/detail-unavailable', error.message, { reason: error.reason }, { cause: error })
    }
  }

  /** Answer `GET ${DETAIL_FILE_PATH}?document=<id>&path=<destination>` with one image beside a read detail document. */
  private async serveDetailFile(request: Request): Promise<Response> {
    const params = new URL(request.url).searchParams
    const document = params.get('document')
    const path = params.get('path')
    // Images stay cached as long as their document's result.
    const cache = `private, max-age=${String(Math.floor(this.config.cacheTtlMs / 1000))}`
    if (document === null || path === null) return detailImageResponse('invalid', cache)
    try {
      return detailImageResponse(await this.details.image(document, path), cache)
    } catch (error) {
      if (!(error instanceof DetailFailure)) throw error
      return detailImageResponse(error.reason, cache)
    }
  }

  private async document(url: string, refresh: boolean, fetchedAt?: number): Promise<IndexDocument> {
    const source = this.sources().find(candidate => candidate.url === url)
    if (source === undefined) throw new RemoteError('plugin-market/unknown-index', `Not a configured index source: ${url}`, { url })
    if (source.error !== undefined) {
      throw new RemoteError('plugin-market/invalid-index-url', source.error, { url, reason: 'configured' })
    }
    const cached = this.cache.get(url)
    const usable = cached !== undefined && (cached.expiresAt > Date.now() || cached.document.fetchedAt === fetchedAt)
    return !refresh && usable ? cached.document : await this.fetchShared(url)
  }

  /** Annotate the named plugins with the profile's current bundle records and exemptions. */
  private async annotator(names: readonly string[]): Promise<(plugin: MarketPlugin) => MarketListingEntry> {
    const bundles = await this.ctx.pluginManager.listBundles({ names })
    const { exemptions } = this.ctx.pluginManager.listVersionExemptions()
    const runtimeVersion = getDshRuntimeVersion()
    return plugin => listingOf(plugin, bundles, exemptions, runtimeVersion)
  }

  private isSameOriginAsEnterprise(candidateUrl: string): boolean {
    const enterpriseUrl = defaultEnterpriseIndexUrl(this.ctx.get('enterpriseConfig')?.authBase)
    if (enterpriseUrl === undefined || !URL.canParse(candidateUrl)) return false
    try {
      const candidate = new URL(candidateUrl)
      if (candidate.protocol !== 'http:' && candidate.protocol !== 'https:') return false
      return candidate.origin === new URL(enterpriseUrl).origin
    } catch {
      return false
    }
  }

  /**
   * The configured sources as written, each with the refusal that makes it unusable. Settings and profile files can
   * write a noncanonical address, so every use validates it. An unusable source is listed with its error
   * and never fetched, and a repeated URL counts once.
   */
  private sources(): { readonly url: string; readonly error?: string }[] {
    const enterpriseConfig = this.ctx.get('enterpriseConfig')
    const enterpriseUrl = defaultEnterpriseIndexUrl(enterpriseConfig?.authBase)
    if (enterpriseConfig !== undefined) {
      return enterpriseUrl === undefined ? [] : [{ url: enterpriseUrl }]
    }
    const entries: { readonly url: string; readonly error?: string }[] = []
    const seen = new Set<string>()
    for (const url of this.config.indexes.get()) {
      let canonical: string | undefined
      let error: string | undefined
      try {
        const normalized = normalizeIndexUrl(url)
        canonical = normalized
        if (normalized !== url) {
          error = `Index URL is not in canonical form; use ${normalized}`
        }
      } catch (err) {
        error = messageOf(err)
      }
      const key = canonical ?? url
      if (seen.has(key)) continue
      seen.add(key)
      entries.push(error === undefined ? { url } : { url, error })
    }
    return entries
  }

  private configured(url: string): boolean {
    return this.sources().some(source => source.url === url && source.error === undefined)
  }

  private fetchShared(url: string): Promise<IndexDocument> {
    let pending = this.pending.get(url)
    if (pending === undefined) {
      pending = this.fetchIndex(url).then((index) => {
        // Distinct per URL even when two fetches finish within one millisecond.
        const fetchedAt = Math.max(Date.now(), (this.cache.get(url)?.document.fetchedAt ?? 0) + 1)
        const document = { index, fetchedAt, search: new MarketSearch(index) }
        if (this.configured(url)) {
          this.cache.set(url, { document, expiresAt: Date.now() + this.config.cacheTtlMs })
          this.errors.delete(url)
        }
        return document
      }, (error: unknown) => {
        if (this.configured(url)) this.errors.set(url, messageOf(error))
        throw error
      }).finally(() => { this.pending.delete(url) })
      this.pending.set(url, pending)
    }
    return pending
  }

  private async fetchIndex(url: string): Promise<MarketIndex> {
    const git = url.startsWith('git+')
    const timeoutMs = git ? this.config.detailGitTimeoutMs : this.config.fetchTimeoutMs
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(timeoutMs)])
    const failed = (reason: string, cause?: unknown): RemoteError =>
      new RemoteError('plugin-market/fetch-failed', `Could not fetch ${url}: ${reason}`, { url, reason }, { cause })
    const bytes = git ? await this.readGitIndex(url, signal, failed) : await this.fetchIndexBody(url, signal, failed)
    const result = await parseIndexInWorker(bytes, url, this.lifetime.signal).catch((error: unknown) => {
      throw failed(messageOf(error), error)
    })
    if (result.ok) return result.index
    throw new RemoteError('plugin-market/invalid-index', `${url}: ${result.message}`, { url, path: result.path, reason: result.reason })
  }

  private async readGitIndex(url: string, signal: AbortSignal, failed: (reason: string) => RemoteError): Promise<Uint8Array> {
    const { repository, ref, path } = parseGitMarketIndexSource(url)
    let bytes: Uint8Array | undefined
    try {
      bytes = await this.repositories.readIndex(repository, ref, path, this.config.maxBytes, signal)
    } catch (error) {
      if (signal.aborted) throw failed(messageOf(signal.reason))
      if (error instanceof DetailFailure) {
        switch (error.reason) {
          case 'denied': throw failed('Git could not read the repository. Check Host Git authentication, repository permissions, and the branch or commit')
          case 'git-unavailable': throw failed('Git is unavailable on the Host')
          case 'network': throw failed('Git could not connect to the repository')
          case 'too-large': throw failed('The Git index file or repository exceeds its size limit')
          default: break
        }
      }
      throw failed('Git could not read the index file on the Host')
    }
    if (bytes === undefined) throw failed(`No regular index file at ${path}`)
    return Uint8Array.from(bytes)
  }

  private async fetchIndexBody(
    url: string, signal: AbortSignal, failed: (reason: string, cause?: unknown) => RemoteError,
  ): Promise<Uint8Array> {
    let response: Response
    try {
      response = await fetch(url, { signal, redirect: 'error', headers: { accept: 'application/json' } })
    } catch (error) {
      throw failed(causeChainOf(error), error)
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw failed(`HTTP ${String(response.status)}`)
    }
    return await this.readBody(response, failed)
  }

  /** Read the whole body, refusing it as soon as it exceeds `maxBytes`. */
  private async readBody(response: Response, failed: (reason: string, cause?: unknown) => RemoteError): Promise<Uint8Array> {
    const limit = this.config.maxBytes
    const tooLarge = `body exceeds ${String(limit)} bytes`
    if (Number(response.headers.get('content-length') ?? 0) > limit) {
      await response.body?.cancel()
      throw failed(tooLarge)
    }
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      for await (const chunk of response.body ?? []) {
        size += chunk.byteLength
        if (size > limit) throw failed(tooLarge)
        chunks.push(chunk)
      }
    } catch (error) {
      if (error instanceof RemoteError) throw error
      throw failed(messageOf(error), error)
    }
    const body = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) {
      body.set(chunk, offset)
      offset += chunk.byteLength
    }
    return body
  }
}

function isBetterUpdateVersion(candidate: string, existing: string): boolean {
  const candidateStable = !isMarketPrerelease(candidate)
  const existingStable = !isMarketPrerelease(existing)
  if (candidateStable !== existingStable) return candidateStable
  return isMarketVersionNewer(candidate, existing)
}

function updateInstallFields(chosen: MarketListingVersion): { readonly spec?: string; readonly registry?: string } {
  if (chosen.source.type === 'git') return { spec: chosen.install.spec }
  if (chosen.install.registry !== undefined) return { registry: chosen.install.registry }
  return {}
}

function localizedTitleOf(plugin: MarketPlugin): string {
  const { title } = plugin
  if (typeof title === 'string') return title.trim() !== '' ? title : plugin.name
  if (title === undefined) return plugin.name
  const entries = Object.entries(title)
  for (const preferred of ['zh-cn', 'zh', 'en'] as const) {
    const exact = title[preferred]
    if (typeof exact === 'string' && exact.trim() !== '') return exact
    const matched = entries.find(([locale, value]) => locale.toLowerCase() === preferred && typeof value === 'string' && value.trim() !== '')
    if (matched !== undefined) return matched[1]
  }
  return plugin.name
}

function listingOf(
  plugin: MarketPlugin, bundles: readonly BundleInfo[], exemptions: Readonly<Record<string, readonly string[]>>, runtimeVersion: string,
): MarketListingEntry {
  const bundle = bundles.find(candidate => candidate.name === plugin.name)
  // A Git copy updates only to another commit of the repository directory it came from.
  const origin = bundle?.update === 'git' && bundle.source !== undefined ? pinnedGitOrigin(bundle.source) : undefined
  const installedVersion = bundle?.version
  const versions = plugin.versions.map((version): MarketListingVersion => {
    const install = marketInstallTarget(plugin.name, version)
    const gitUpdate = origin !== undefined && installedVersion !== undefined && isMarketVersionNewer(version.version, installedVersion)
      && pinnedGitOrigin(install.spec) === origin
    const registryUpdate = bundle?.update === 'registry'
      && installedVersion !== undefined
      && isValidMarketVersion(installedVersion)
      && version.source.type === 'npm'
      && isMarketVersionNewer(version.version, installedVersion)
    const update = gitUpdate || registryUpdate
    return { ...version, install, compatibility: compatibilityOf(plugin.name, version, exemptions, runtimeVersion), update }
  })
  const compatible = versions.filter(version => version.compatibility.compatible)
  const stable = plugin.versions.some(version => !isMarketPrerelease(version.version))
  const defaultVersion = compatible.find(version => !stable || !isMarketPrerelease(version.version))?.version
  /* v8 ignore next -- parseMarketIndex guarantees a non-empty version list */
  const measured = defaultVersion ?? versions[0]?.version ?? ''
  return {
    ...plugin,
    versions,
    ...defaultVersion === undefined ? {} : { defaultVersion },
    installation: installationOf(bundle, measured),
  }
}

function installationOf(bundle: BundleInfo | undefined, version: string): MarketInstallation {
  // An on-demand catalog entry is listed before the profile installs it.
  if (bundle === undefined || (!bundle.installed && bundle.availability !== 'installation')) return { status: 'not-installed' }
  if (!bundle.installed) return { status: 'provided', ...bundle.version === undefined ? {} : { installedVersion: bundle.version } }
  if (bundle.version === undefined) return { status: 'different-version' }
  const installedVersion = bundle.version
  if (installedVersion === version) return { status: 'installed', installedVersion }
  const newer = isMarketVersionNewer(version, installedVersion)
  return { status: newer ? 'update-available' : 'different-version', installedVersion }
}

function compatibilityOf(
  name: string, version: MarketVersion, exemptions: Readonly<Record<string, readonly string[]>>, runtimeVersion: string,
): MarketCompatibility {
  const manifest = { name, version: version.version, ...version.engines.dsh === undefined ? {} : { engines: { dsh: version.engines.dsh } } }
  const issue = evaluatePluginCompatibility(manifest, exemptions, runtimeVersion)
  if (issue === undefined) return { compatible: true }
  return { compatible: false, runtimeVersion: issue.runtimeVersion, requirements: issue.requirements, exempted: issue.exempted }
}
