/** Serve the packaged management SPA, its local assets, and the admin route fallback. */
import { realpath } from 'node:fs/promises'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import {
  collectStaticAssets, hasAssetExtension, isStaticNotModified, loadStaticAsset, staticPath, type StaticAsset,
} from './static-assets.ts'

/**
 * Offline Ant Design v5 SPA policy: local scripts, styles, images, fonts, and
 * connections only; inline styles are permitted for `@ant-design/cssinjs`.
 */
const CONTENT_SECURITY_POLICY = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
  + "img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; "
  + "object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"

function isReservedPath(path: string): boolean {
  return /^\/(?:auth|v1|admin\/api|healthz|api\/downloads|downloads|portal-assets|updates|npm|plugin-market|ecosystem)(?:\/|$)/u.test(path)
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
  const [rawAssets, page] = await Promise.all([
    collectStaticAssets(root, 'administration'),
    loadStaticAsset(root, 'index.html', 'administration'),
  ])
  const assets = new Map<string, StaticAsset>()
  for (const [relativeFile, asset] of rawAssets) {
    if (relativeFile === 'index.html') continue
    // Each packaged file is reachable from the site root and the /admin SPA
    // prefix so hashed Vite assets and legacy root-level scripts both work.
    assets.set('/' + relativeFile, asset)
    assets.set('/admin/' + relativeFile, asset)
    // The original management page kept its scripts at the package root but
    // referenced them under /assets/; keep that alias for compatibility.
    if (!relativeFile.includes('/')) assets.set('/assets/' + relativeFile, asset)
  }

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
    if (isStaticNotModified(req.headers['if-none-match'], asset.etag)) {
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
