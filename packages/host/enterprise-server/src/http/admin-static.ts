/** Serve the packaged management SPA, its local assets, and the admin route fallback. */
import { createHash } from 'node:crypto'
import { readFile, readdir, realpath } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, sep } from 'node:path'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'

interface StaticAsset {
  content: Buffer
  contentType: string
  etag: string
}

/**
 * Offline Ant Design v5 SPA policy: local scripts, styles, images, fonts, and
 * connections only; inline styles are permitted for `@ant-design/cssinjs`.
 */
const CONTENT_SECURITY_POLICY = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
  + "img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; "
  + "object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"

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

function contentTypeFor(file: string): string {
  return CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream'
}

async function loadAsset(root: string, file: string): Promise<StaticAsset> {
  const path = await realpath(join(root, file))
  const fromRoot = relative(root, path)
  if (fromRoot === '' || isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith('..' + sep)) {
    throw new Error('Enterprise administration static asset must be inside adminStaticDir: ' + file)
  }

  const content = await readFile(path)
  return {
    content,
    contentType: contentTypeFor(file),
    etag: 'W/"' + createHash('sha256').update(content).digest('base64url') + '"',
  }
}

async function collectAssets(root: string): Promise<Map<string, StaticAsset>> {
  const assets = new Map<string, StaticAsset>()
  const walk = async (relativeDir: string): Promise<void> => {
    for (const entry of await readdir(join(root, relativeDir), { withFileTypes: true })) {
      const relativeFile = relativeDir === '' ? entry.name : relativeDir + '/' + entry.name
      if (entry.isDirectory()) {
        await walk(relativeFile)
        continue
      }
      if (!entry.isFile()) continue
      const asset = await loadAsset(root, relativeFile)
      if (relativeFile === 'index.html') continue
      // Each packaged file is reachable from the site root and the /admin SPA
      // prefix so hashed Vite assets and legacy root-level scripts both work.
      assets.set('/' + relativeFile, asset)
      assets.set('/admin/' + relativeFile, asset)
      // The original management page kept its scripts at the package root but
      // referenced them under /assets/; keep that alias for compatibility.
      if (relativeDir === '') assets.set('/assets/' + entry.name, asset)
    }
  }
  await walk('')
  return assets
}

function staticPath(url: string | undefined): string | undefined {
  try {
    const path = decodeURIComponent(url?.split('?', 1)[0] ?? '/')
    if (!path.startsWith('/') || path.includes('\\') || path.includes('\0')
      || path.split('/').some(part => part === '..' || part === '.')) return undefined
    return path
  } catch {
    return undefined
  }
}

function hasAssetExtension(path: string): boolean {
  const lastSegment = path.slice(path.lastIndexOf('/') + 1)
  return lastSegment.includes('.')
}

function isReservedPath(path: string): boolean {
  return /^\/(?:auth|v1|admin\/api|healthz)(?:\/|$)/u.test(path)
}

/**
 * Load the packaged SPA assets and create the GET and HEAD fallback handler
 * with client-side route support: `/admin/*` requests that are not API calls
 * and do not look like static assets fall back to `index.html` with 200 OK.
 * @param directory - The trusted static directory containing the SPA build.
 * @returns The handler for the management SPA and its assets.
 */
export async function createAdminStatic(directory: string): Promise<WebRoute['handler']> {
  const root = await realpath(directory)
  const [assets, page] = await Promise.all([collectAssets(root), loadAsset(root, 'index.html')])

  return (req, res) => {
    const path = staticPath(req.url)
    if (path === undefined) {
      req.resume()
      res.writeHead(403).end()
      return
    }
    if (isReservedPath(path)) {
      req.resume()
      res.writeHead(404).end()
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      req.resume()
      res.writeHead(405, { allow: 'GET, HEAD' }).end()
      return
    }

    const asset = path === '/' ? page : (assets.get(path) ?? (hasAssetExtension(path) ? undefined : page))
    if (asset === undefined) {
      res.writeHead(404).end()
      return
    }

    const headers = {
      'cache-control': 'no-cache',
      'content-security-policy': CONTENT_SECURITY_POLICY,
      'x-content-type-options': 'nosniff',
      etag: asset.etag,
    }
    const candidates = req.headers['if-none-match']?.split(',').map(tag => tag.trim().replace(/^W\//u, ''))
    if (candidates?.includes('*') === true || candidates?.includes(asset.etag.slice(2)) === true) {
      res.writeHead(304, headers).end()
      return
    }

    res.writeHead(200, {
      ...headers,
      'content-type': asset.contentType,
      'content-length': asset.content.length,
    })
    res.end(req.method === 'HEAD' ? undefined : asset.content)
  }
}
