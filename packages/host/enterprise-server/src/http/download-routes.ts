/** HTTP endpoints for the public download catalog and range-capable installer streaming. */
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { DownloadCatalog } from '../services/download-catalog.ts'
import { streamFile, writeMethodNotAllowed, writeNotFound } from './range-stream.ts'

function decodeDownloadPath(url: string): string | undefined {
  const raw = url.split('?', 1)[0] as string
  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    return undefined
  }
  const prefix = '/downloads/'
  if (!decoded.startsWith(prefix)) return undefined
  const name = decoded.slice(prefix.length)
  if (name === '' || name === '.' || name.includes('/') || name.includes('\\') || name.includes('\0') || name.includes('..')) {
    return undefined
  }
  return name
}

function contentTypeForDownload(filename: string): string {
  const lower = filename.toLowerCase()
  if (lower.endsWith('.deb')) return 'application/vnd.debian.binary-package'
  if (lower.endsWith('.exe')) return 'application/vnd.microsoft.portable-executable'
  if (lower.endsWith('.zip')) return 'application/zip'
  if (lower.endsWith('.tar.gz')) return 'application/gzip'
  return 'application/octet-stream'
}

/**
 * Create the `/api/downloads` metadata route and the `/downloads/*` streaming
 * download route for one catalog instance.
 * @param catalog - Live client installer catalog backing both endpoints.
 * @returns Exact and prefix web routes ready for registration on the host web server.
 */
export function downloadRoutes(catalog: Pick<DownloadCatalog, 'snapshot' | 'resolveDownload'>): WebRoute[] {
  const catalogRoute: WebRoute = {
    kind: 'exact',
    path: '/api/downloads',
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        writeMethodNotAllowed(req, res)
        return
      }
      const snapshot = await catalog.snapshot()
      const body = Buffer.from(JSON.stringify(snapshot), 'utf8')
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-length': body.length,
      })
      res.end(req.method === 'HEAD' ? undefined : body)
    },
  }

  const downloadRoute: WebRoute = {
    kind: 'prefix',
    path: '/downloads',
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        writeMethodNotAllowed(req, res)
        return
      }
      const filename = decodeDownloadPath(req.url as string)
      if (filename === undefined) {
        writeNotFound(req, res)
        return
      }
      const download = await catalog.resolveDownload(filename)
      if (download === undefined) {
        writeNotFound(req, res)
        return
      }
      await streamFile(req, res, {
        path: download.path,
        filename: download.filename,
        size: download.size,
        mtimeMs: download.mtimeMs,
        contentType: contentTypeForDownload(download.filename),
      })
    },
  }

  return [catalogRoute, downloadRoute]
}
