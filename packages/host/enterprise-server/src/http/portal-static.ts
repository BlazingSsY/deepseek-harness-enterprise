/** Serve the public portal homepage and its preloaded static assets. */
import { realpath } from 'node:fs/promises'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import {
  collectStaticAssets, isStaticNotModified, loadStaticAsset, staticPath, type StaticAsset,
} from './static-assets.ts'

/** Strict portal policy: same-origin scripts, styles, images, and fonts with no inline execution. */
const PORTAL_CONTENT_SECURITY_POLICY = "default-src 'self'; script-src 'self'; style-src 'self'; "
  + "img-src 'self' data:; font-src 'self'; connect-src 'self'; "
  + "object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"

/** Handlers for the portal index page and its `/portal-assets` namespace. */
export interface PortalStaticHandlers {
  /** Exact `/` handler returning the portal HTML shell. */
  index: WebRoute['handler']
  /** Prefix `/portal-assets` handler returning preloaded asset bytes. */
  assets: WebRoute['handler']
}

function portalHeaders(etag: string): Record<string, string> {
  return {
    'cache-control': 'no-cache',
    'content-security-policy': PORTAL_CONTENT_SECURITY_POLICY,
    'referrer-policy': 'same-origin',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    etag,
  }
}

/**
 * Preload the portal build and build handlers that serve the index at `/` and
 * its assets under `/portal-assets`. Unknown asset paths never fall back to HTML.
 * @param directory - The trusted static directory containing the portal build.
 * @returns The exact index handler and prefix asset handler.
 */
export async function createPortalStatic(directory: string): Promise<PortalStaticHandlers> {
  const root = await realpath(directory)
  const [rawAssets, page] = await Promise.all([
    collectStaticAssets(root, 'portal'),
    loadStaticAsset(root, 'index.html', 'portal'),
  ])
  const assets = new Map<string, StaticAsset>()
  for (const [relativeFile, asset] of rawAssets) {
    if (relativeFile === 'index.html') continue
    assets.set('/portal-assets/' + relativeFile, asset)
  }

  const index: WebRoute['handler'] = (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      req.resume()
      res.writeHead(405, { allow: 'GET, HEAD' }).end()
      return
    }
    const headers = portalHeaders(page.etag)
    if (isStaticNotModified(req.headers['if-none-match'], page.etag)) {
      res.writeHead(304, headers).end()
      return
    }
    res.writeHead(200, {
      ...headers,
      'content-type': page.contentType,
      'content-length': page.content.length,
    })
    res.end(req.method === 'HEAD' ? undefined : page.content)
  }

  const assetsHandler: WebRoute['handler'] = (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      req.resume()
      res.writeHead(405, { allow: 'GET, HEAD' }).end()
      return
    }
    const path = staticPath(req.url)
    const asset = path === undefined ? undefined : assets.get(path)
    if (asset === undefined) {
      req.resume()
      res.writeHead(404).end()
      return
    }
    const headers = portalHeaders(asset.etag)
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

  return { index, assets: assetsHandler }
}
