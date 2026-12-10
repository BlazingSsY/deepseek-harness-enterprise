/** Serve the packaged management page and its fixed local assets. */
import { createHash } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, sep } from 'node:path'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'

interface StaticAsset {
  content: Buffer
  contentType: string
  etag: string
}

async function loadAsset(root: string, file: string, contentType: string): Promise<StaticAsset> {
  const path = await realpath(join(root, file))
  const fromRoot = relative(root, path)
  if (fromRoot === '' || isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith('..' + sep)) {
    throw new Error('Enterprise administration static asset must be inside adminStaticDir: ' + file)
  }

  const content = await readFile(path)
  return {
    content,
    contentType,
    etag: 'W/"' + createHash('sha256').update(content).digest('base64url') + '"',
  }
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

/**
 * Load the fixed management assets and create the GET and HEAD fallback.
 * @param directory - The trusted static directory containing the page, module, and stylesheet.
 * @returns The handler for the management SPA and its assets.
 */
export async function createAdminStatic(directory: string): Promise<WebRoute['handler']> {
  const root = await realpath(directory)
  const [page, script, usersScript, modelsScript, clientKeysScript, settingsScript, styles] = await Promise.all([
    loadAsset(root, 'index.html', 'text/html; charset=utf-8'),
    loadAsset(root, 'main.js', 'text/javascript; charset=utf-8'),
    loadAsset(root, 'users-view.js', 'text/javascript; charset=utf-8'),
    loadAsset(root, 'models-view.js', 'text/javascript; charset=utf-8'),
    loadAsset(root, 'client-keys-view.js', 'text/javascript; charset=utf-8'),
    loadAsset(root, 'settings-view.js', 'text/javascript; charset=utf-8'),
    loadAsset(root, 'styles.css', 'text/css; charset=utf-8'),
  ])
  const assets = new Map<string, StaticAsset>([
    ['/', page],
    ['/assets/main.js', script],
    ['/assets/users-view.js', usersScript],
    ['/assets/models-view.js', modelsScript],
    ['/assets/client-keys-view.js', clientKeysScript],
    ['/assets/settings-view.js', settingsScript],
    ['/assets/styles.css', styles],
  ])

  return (req, res) => {
    const path = staticPath(req.url)
    if (path === undefined) {
      req.resume()
      res.writeHead(403).end()
      return
    }
    if (/^\/(?:auth|v1|admin\/api|healthz)(?:\/|$)/u.test(path)) {
      req.resume()
      res.writeHead(404).end()
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      req.resume()
      res.writeHead(405, { allow: 'GET, HEAD' }).end()
      return
    }

    const asset = assets.get(path) ?? (path.startsWith('/assets/') || extname(path) !== '' ? undefined : page)
    if (asset === undefined) {
      res.writeHead(404).end()
      return
    }
    const headers = {
      'cache-control': 'no-cache',
      'content-security-policy': "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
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
