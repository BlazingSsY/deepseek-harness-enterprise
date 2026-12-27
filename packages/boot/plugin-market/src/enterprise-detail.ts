/**
 * Same-origin enterprise plugin market detail source: reads packaged detail documents
 * and relative image assets directly from the intranet market server without public CDNs or Git clones.
 */
import { posix } from 'node:path'
import {
  DetailFailure, encodePath, joinPath, README_NAMES,
  type DetailFiles, type FoundFile, type RemoteFileOptions,
} from '@deepseek-ai/dsh-plugin-detail'
import { sanitizeExternalMarkdownImages } from '@deepseek-ai/dsh-plugin-market-index'

/** Payload returned by `GET <origin>/plugin-market/packages/<name>/<version>/detail.json`. */
export interface EnterpriseDetailPayload {
  readonly name?: string
  readonly version?: string
  readonly defaultReadme?: string | null
  readonly files?: Readonly<Record<string, string>>
  readonly assets?: readonly string[]
}

/** Options for {@link enterpriseMarketDetailFiles}. */
export interface EnterpriseDetailOptions extends RemoteFileOptions {
  /** Preferred display language chain, e.g. `['zh-CN', 'zh', 'en']`. */
  readonly languages?: readonly string[]
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|svg)$/iu
const MARKDOWN_EXT_RE = /\.(?:md|markdown)$|(?:^|[\\/])readme$/iu
const ZH_README_NAMES: readonly string[] = ['README.zh-CN.md', 'README.zh-cn.md', 'README.zh.md', 'readme.zh.md', ...README_NAMES]
const README_MD_RE = /^readme(?:\.(?:md|markdown))?$/iu
const ENTERPRISE_INDEX_PATH_SUFFIX = '/plugin-market/index.json'
/**
 * Strip external `http(s)://`, protocol-relative `//`, and WHATWG backslash-protocol images
 * (including reference images, multi-line inline images, nested badges, and HTML `<img>` tags)
 * from a Markdown README document while keeping relative package paths, inline `data:image/` URIs,
 * same-origin URLs, inline code spans, and fenced code blocks intact.
 * Delegates to the shared `mdast-util-from-markdown` + `gfm` sanitizer in `@deepseek-ai/dsh-plugin-market-index`.
 * @param markdown - raw Markdown content.
 * @param allowedOrigin - optional same-origin URL (e.g. the enterprise market origin) permitted to remain.
 * @returns sanitized Markdown text.
 */
export function sanitizeExternalImages(markdown: string, allowedOrigin?: string): string {
  return allowedOrigin === undefined
    ? sanitizeExternalMarkdownImages(markdown)
    : sanitizeExternalMarkdownImages(markdown, { allowedOrigin })
}

/**
 * Determine whether a market index URL serves enterprise detail documents for a private npm version.
 * Accepts any http(s) index sharing the registry's origin or pointing to `/plugin-market/index.json`.
 * @param indexUrl - configured market index URL.
 * @param registry - private npm registry URL declared on the plugin version.
 * @returns true when the index origin exposes the enterprise detail and asset routes.
 */
export function isEnterpriseDetailIndex(indexUrl: string, registry?: string): boolean {
  if (!URL.canParse(indexUrl)) return false
  const parsedIndex = new URL(indexUrl)
  if (parsedIndex.protocol !== 'http:' && parsedIndex.protocol !== 'https:') return false
  if (parsedIndex.pathname.endsWith(ENTERPRISE_INDEX_PATH_SUFFIX)) return true
  if (registry !== undefined && URL.canParse(registry)) {
    const parsedRegistry = new URL(registry)
    if ((parsedRegistry.protocol === 'http:' || parsedRegistry.protocol === 'https:')
      && parsedIndex.origin === parsedRegistry.origin) {
      return true
    }
  }
  return false
}

/** Validate a `/`-separated relative path inside the package detail payload; reject traversal or absolute forms. */
function normalizeRelativePath(raw: string): string | undefined {
  if (raw.includes('\\') || raw.includes('\0')) return undefined
  const trimmed = raw.startsWith('./') ? raw.slice(2) : raw
  if (trimmed === '' || trimmed.startsWith('/')) return undefined
  const segments = trimmed.split('/')
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) return undefined
  return trimmed
}

function isStringRecord(value: object): value is Record<string, string> {
  return !Array.isArray(value)
}

function tooLarge(label: string, maxBytes: number): DetailFailure {
  return new DetailFailure('too-large', `${label} exceeds ${String(maxBytes)} bytes`)
}

/** Read a response body up to `maxBytes`, aborting as soon as the limit is exceeded. */
async function readBoundedBytes(response: Response, url: string, maxBytes: number): Promise<Uint8Array> {
  if (Number(response.headers.get('content-length') ?? 0) > maxBytes) {
    await response.body?.cancel()
    throw tooLarge(url, maxBytes)
  }
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength
      if (size > maxBytes) {
        await response.body?.cancel()
        throw tooLarge(url, maxBytes)
      }
      chunks.push(chunk)
    }
  } catch (error) {
    if (error instanceof DetailFailure) throw error
    throw new DetailFailure('network', `Could not read ${url}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  return Buffer.concat(chunks)
}

async function fetchSameOrigin(
  url: string,
  maxBytes: number,
  signal: AbortSignal,
  options: RemoteFileOptions,
  accept: string,
): Promise<Uint8Array | undefined> {
  const combined = AbortSignal.any([signal, options.lifetime, AbortSignal.timeout(options.timeoutMs)])
  let response: Response
  try {
    response = await fetch(url, { signal: combined, redirect: 'error', headers: { accept } })
  } catch (error) {
    signal.throwIfAborted()
    options.lifetime.throwIfAborted()
    throw new DetailFailure('network', `Could not fetch ${url}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  if (response.status === 404) {
    await response.body?.cancel()
    return undefined
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw new DetailFailure('network', `${url}: HTTP ${String(response.status)}`)
  }
  return await readBoundedBytes(response, url, maxBytes)
}

function encodeTextBounded(text: string, label: string, maxBytes: number): Uint8Array {
  const bytes = new TextEncoder().encode(text)
  if (bytes.byteLength > maxBytes) throw tooLarge(label, maxBytes)
  return bytes
}

function encodeDetailFileBounded(content: string, path: string, maxBytes: number, allowedOrigin: string): Uint8Array {
  const sanitized = MARKDOWN_EXT_RE.test(path) ? sanitizeExternalImages(content, allowedOrigin) : content
  return encodeTextBounded(sanitized, path, maxBytes)
}

function parseDetailPayload(bytes: Uint8Array, url: string): EnterpriseDetailPayload {
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes))
  } catch (error) {
    throw new DetailFailure('invalid', `${url}: invalid JSON`, { cause: error })
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new DetailFailure('invalid', `${url}: expected a JSON object`)
  }
  const record = parsed as { name?: unknown; version?: unknown; defaultReadme?: unknown; files?: unknown; assets?: unknown }
  const defaultReadme = typeof record.defaultReadme === 'string'
    ? normalizeRelativePath(record.defaultReadme)
    : undefined
  const files: Record<string, string> = {}
  if (record.files !== undefined) {
    if (typeof record.files !== 'object' || record.files === null || !isStringRecord(record.files)) {
      throw new DetailFailure('invalid', `${url}: files must be an object`)
    }
    for (const [rawKey, rawValue] of Object.entries(record.files)) {
      const normalized = normalizeRelativePath(rawKey)
      if (normalized !== undefined && typeof rawValue === 'string') {
        files[normalized] = rawValue
      }
    }
  }
  const assets: string[] = []
  if (record.assets !== undefined) {
    if (!Array.isArray(record.assets)) {
      throw new DetailFailure('invalid', `${url}: assets must be an array`)
    }
    for (const item of record.assets) {
      if (typeof item !== 'string') continue
      const normalized = normalizeRelativePath(item)
      if (normalized !== undefined) assets.push(normalized)
    }
  }
  return {
    ...(typeof record.name === 'string' ? { name: record.name } : {}),
    ...(typeof record.version === 'string' ? { version: record.version } : {}),
    ...(defaultReadme !== undefined ? { defaultReadme } : {}),
    files,
    assets,
  }
}

/**
 * Create a {@link DetailFiles} reader backed by an enterprise plugin market's same-origin
 * `detail.json` and `assets/` endpoints.
 * @param indexUrl - enterprise market index URL whose origin serves the detail and asset routes.
 * @param name - package name.
 * @param version - exact package version.
 * @param options - deadline, lifetime signal, and preferred language chain.
 * @returns a {@link DetailFiles} implementation that caches `detail.json` in memory per instance.
 */
export function enterpriseMarketDetailFiles(
  indexUrl: string,
  name: string,
  version: string,
  options: EnterpriseDetailOptions,
): DetailFiles {
  const origin = new URL(indexUrl).origin
  const encodedName = encodeURIComponent(name)
  const encodedVersion = encodeURIComponent(version)
  const detailUrl = `${origin}/plugin-market/packages/${encodedName}/${encodedVersion}/detail.json`
  const assetBaseUrl = `${origin}/plugin-market/assets/${encodedName}/${encodedVersion}/`
  const preferZh = (options.languages ?? []).some((lang) => {
    const lower = lang.toLowerCase()
    return lower === 'zh' || lower.startsWith('zh-')
  })
  const readmeOrder = preferZh ? ZH_README_NAMES : README_NAMES

  let cachedDetail: Promise<EnterpriseDetailPayload | undefined> | undefined

  const loadDetail = (maxBytes: number, signal: AbortSignal): Promise<EnterpriseDetailPayload | undefined> => {
    if (cachedDetail === undefined) {
      const aggregateLimit = Math.max(maxBytes * 4, 4 * 1024 * 1024)
      const pending = (async () => {
        const bytes = await fetchSameOrigin(detailUrl, aggregateLimit, signal, options, 'application/json')
        if (bytes === undefined) return undefined
        return parseDetailPayload(bytes, detailUrl)
      })()
      cachedDetail = pending
      void pending.catch(() => {
        if (cachedDetail === pending) cachedDetail = undefined
      })
    }
    return cachedDetail
  }

  const pickFile = (
    files: Readonly<Record<string, string>>, path: string,
  ): { readonly path: string; readonly content: string } | undefined => {
    if (Object.hasOwn(files, path)) {
      const exact = files[path]
      return exact === undefined ? undefined : { path, content: exact }
    }
    const lower = path.toLowerCase()
    for (const [key, value] of Object.entries(files)) {
      if (key.toLowerCase() === lower) return { path: key, content: value }
    }
    return undefined
  }

  return {
    key: `enterprise:${origin}:${name}@${version}`,
    async read(path, maxBytes, signal) {
      const normalized = normalizeRelativePath(path)
      if (normalized === undefined) return undefined
      const detail = await loadDetail(maxBytes, signal)
      if (detail === undefined) return undefined
      const files = detail.files ?? {}

      const dir = posix.dirname(normalized) === '.' ? '' : posix.dirname(normalized)
      const base = posix.basename(normalized)
      if (preferZh && README_MD_RE.test(base)) {
        for (const candidate of ['README.zh-CN.md', 'README.zh-cn.md', 'README.zh.md', 'readme.zh.md']) {
          const localizedPath = joinPath(dir, candidate)
          const localized = pickFile(files, localizedPath)
          if (localized !== undefined) return encodeDetailFileBounded(localized.content, localized.path, maxBytes, origin)
        }
      }

      const matched = pickFile(files, normalized)
      if (matched !== undefined) return encodeDetailFileBounded(matched.content, matched.path, maxBytes, origin)

      const assets = detail.assets ?? []
      if (assets.includes(normalized) || IMAGE_EXT_RE.test(normalized)) {
        return await fetchSameOrigin(`${assetBaseUrl}${encodePath(normalized)}`, maxBytes, signal, options, 'image/*,*/*;q=0.8')
      }
      return undefined
    },
    async readme(dir, maxBytes, signal): Promise<FoundFile | undefined> {
      const normalizedDir = dir === '' ? '' : normalizeRelativePath(dir)
      if (normalizedDir === undefined) return undefined
      const detail = await loadDetail(maxBytes, signal)
      if (detail === undefined) return undefined
      const files = detail.files ?? {}
      const candidates = normalizedDir === '' && typeof detail.defaultReadme === 'string' && detail.defaultReadme !== ''
        ? [...readmeOrder, detail.defaultReadme]
        : readmeOrder
      for (const candidate of candidates) {
        const path = candidate === detail.defaultReadme && normalizedDir === ''
          ? candidate
          : joinPath(normalizedDir, candidate)
        const matched = pickFile(files, path)
        if (matched !== undefined) {
          return { path: matched.path, bytes: encodeDetailFileBounded(matched.content, matched.path, maxBytes, origin) }
        }
      }
      return undefined
    },
  }
}
