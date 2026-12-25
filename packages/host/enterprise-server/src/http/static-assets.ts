/** Shared helpers for in-memory static asset loading, path decoding, and revalidation. */
import { createHash } from 'node:crypto'
import { readFile, readdir, realpath } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, sep } from 'node:path'

/** One preloaded static file with its content, MIME type, and weak ETag. */
export interface StaticAsset {
  /** Raw file bytes served to clients. */
  content: Buffer
  /** HTTP content type derived from the file extension. */
  contentType: string
  /** Weak ETag computed from the content digest. */
  etag: string
}

const CONTENT_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.gif': 'image/gif',
  '.htm': 'text/html; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

/**
 * Resolve the HTTP content type for a static asset filename.
 * @param file - Relative asset filename or path.
 * @returns The MIME type, or `application/octet-stream` for unknown extensions.
 */
export function contentTypeFor(file: string): string {
  return CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream'
}

/**
 * Read one static asset from inside a trusted root directory.
 * @param root - Real path of the trusted static root directory.
 * @param file - Relative file path inside the root.
 * @param containerName - Name used in the path containment error message.
 * @returns The preloaded asset content, MIME type, and weak ETag.
 */
export async function loadStaticAsset(root: string, file: string, containerName: string): Promise<StaticAsset> {
  const path = await realpath(join(root, file))
  const fromRoot = relative(root, path)
  if (fromRoot === '' || isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith('..' + sep)) {
    throw new Error(`Enterprise ${containerName} static asset must be inside its static directory: ` + file)
  }

  const content = await readFile(path)
  return {
    content,
    contentType: contentTypeFor(file),
    etag: 'W/"' + createHash('sha256').update(content).digest('base64url') + '"',
  }
}

/**
 * Recursively load every regular file under a trusted static root.
 * @param root - Real path of the trusted static root directory.
 * @param containerName - Name used in path containment error messages.
 * @returns A map from forward-slash relative file path to its preloaded asset.
 */
export async function collectStaticAssets(root: string, containerName: string): Promise<Map<string, StaticAsset>> {
  const assets = new Map<string, StaticAsset>()
  const walk = async (relativeDir: string): Promise<void> => {
    for (const entry of await readdir(join(root, relativeDir), { withFileTypes: true })) {
      const relativeFile = relativeDir === '' ? entry.name : relativeDir + '/' + entry.name
      if (entry.isDirectory()) {
        await walk(relativeFile)
        continue
      }
      if (!entry.isFile()) continue
      assets.set(relativeFile, await loadStaticAsset(root, relativeFile, containerName))
    }
  }
  await walk('')
  return assets
}

/**
 * Decode a request target pathname and reject malformed or traversal segments.
 * @param url - Raw request URL including any query string.
 * @returns The decoded absolute pathname, or `undefined` when malformed or unsafe.
 */
export function staticPath(url: string | undefined): string | undefined {
  try {
    const path = decodeURIComponent(url?.split('?', 1)[0] ?? '/')
    const backslash = String.fromCharCode(92)
    const nul = String.fromCharCode(0)
    if (!path.startsWith('/') || path.includes(backslash) || path.includes(nul)
      || path.split('/').some(part => part === '..' || part === '.')) return undefined
    return path
  } catch {
    return undefined
  }
}

/**
 * Whether a path's final segment contains a file extension.
 * @param path - Decoded absolute request pathname.
 * @returns True when the final segment looks like a static asset filename.
 */
export function hasAssetExtension(path: string): boolean {
  const lastSegment = path.slice(path.lastIndexOf('/') + 1)
  return lastSegment.includes('.')
}

/**
 * Evaluate HTTP conditional revalidation against a weak or strong ETag.
 * @param ifNoneMatch - The request `if-none-match` header value.
 * @param etag - The response ETag to compare against.
 * @returns True when the client's cached representation is still current.
 */
export function isStaticNotModified(ifNoneMatch: string | undefined, etag: string): boolean {
  const normalize = (tag: string): string => tag.trim().replace(/^W\//u, '')
  const candidates = ifNoneMatch?.split(',').map(normalize)
  return candidates?.includes('*') === true || candidates?.includes(normalize(etag)) === true
}
