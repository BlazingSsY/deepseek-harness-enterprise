/** Range-capable streaming responses shared by installer downloads and client update artifacts. */
import { createReadStream } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { pipeline } from 'node:stream/promises'

interface ByteRange {
  readonly start: number
  readonly end: number
}

type ParsedRange =
  | { readonly kind: 'none' }
  | { readonly kind: 'range'; readonly range: ByteRange }
  | { readonly kind: 'unsatisfiable' }

/** Inputs required to stream one file with ETag, Range, and HEAD support. */
export interface StreamFileOptions {
  /** Absolute path of the validated regular file. */
  readonly path: string
  /** Public filename used for Content-Disposition. */
  readonly filename: string
  /** File size in bytes. */
  readonly size: number
  /** Fresh file modification time in Unix milliseconds. */
  readonly mtimeMs: number
  /** MIME type of the response body. */
  readonly contentType: string
  /** Optional Cache-Control header value. Default: `no-cache`. */
  readonly cacheControl?: string
}

/**
 * Read one request header as a plain string, ignoring absent or repeated values.
 * @param value - Raw Node header value.
 * @returns The header text or undefined.
 */
export function headerValue(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/**
 * Build an RFC 6266 attachment Content-Disposition value safe for header transport.
 * @param filename - Public artifact filename.
 * @returns The attachment header value.
 */
export function contentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/gu, '_').replace(/["\\]/gu, '_')
  const encoded = encodeURIComponent(filename).replace(/['()*]/gu, char => '%' + char.charCodeAt(0).toString(16).toUpperCase())
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

/**
 * Build a strong ETag from the current file size and modification time.
 * @param size - File size in bytes.
 * @param mtimeMs - File modification time in Unix milliseconds.
 * @returns The quoted ETag value.
 */
export function etagFor(size: number, mtimeMs: number): string {
  return '"' + String(size) + '-' + String(mtimeMs) + '"'
}

/**
 * Evaluate an If-Range precondition against the current ETag and Last-Modified header.
 * @param value - Raw If-Range header.
 * @param etag - Current strong ETag.
 * @param lastModified - Current Last-Modified HTTP date.
 * @returns True when the requested range should be applied.
 */
export function matchesIfRange(value: string | undefined, etag: string, lastModified: string): boolean {
  if (value === undefined) return true
  const trimmed = value.trim()
  if (trimmed === '') return false
  if (trimmed.startsWith('"') || trimmed.startsWith('W/"')) return trimmed === etag
  const parsed = Date.parse(trimmed)
  return !Number.isNaN(parsed) && parsed === Date.parse(lastModified)
}

/**
 * Parse one single byte-range header against the current file size.
 * @param header - Raw Range header value.
 * @param size - File size in bytes.
 * @returns No range, one satisfiable byte range, or an unsatisfiable marker.
 */
export function parseRange(header: string, size: number): ParsedRange {
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header.trim())
  if (match === null) return { kind: 'none' }
  const startText = match[1] as string
  const endText = match[2] as string
  if (startText === '' && endText === '') return { kind: 'none' }
  if (size === 0) return { kind: 'unsatisfiable' }
  if (startText === '') {
    const suffix = Number(endText)
    if (!Number.isFinite(suffix) || suffix <= 0) return { kind: 'unsatisfiable' }
    return { kind: 'range', range: { start: Math.max(0, size - suffix), end: size - 1 } }
  }
  const start = Number(startText)
  if (!Number.isFinite(start)) return { kind: 'none' }
  if (start >= size) return { kind: 'unsatisfiable' }
  if (endText === '') return { kind: 'range', range: { start, end: size - 1 } }
  const end = Number(endText)
  if (!Number.isFinite(end) || end < start) return { kind: 'none' }
  return { kind: 'range', range: { start, end: Math.min(end, size - 1) } }
}

/**
 * Answer a non-GET/HEAD request with a 405 and the permitted method list.
 * @param req - Incoming HTTP request.
 * @param res - Outgoing HTTP response.
 * @param allow - Value for the Allow header.
 */
export function writeMethodNotAllowed(
  req: IncomingMessage, res: ServerResponse, allow = 'GET, HEAD',
): void {
  req.resume()
  res.writeHead(405, { allow }).end()
}

/**
 * Answer a missing target with an empty 404 response.
 * @param req - Incoming HTTP request.
 * @param res - Outgoing HTTP response.
 */
export function writeNotFound(req: IncomingMessage, res: ServerResponse): void {
  req.resume()
  res.writeHead(404).end()
}

/**
 * Stream a validated file with HEAD, Range/206, 416, If-Range, ETag, and Content-Disposition support.
 * @param req - Incoming HTTP request.
 * @param res - Outgoing HTTP response.
 * @param options - Validated file metadata and response content type.
 */
export async function streamFile(
  req: IncomingMessage, res: ServerResponse, options: StreamFileOptions,
): Promise<void> {
  const { size, mtimeMs } = options
  const lastModified = new Date(mtimeMs).toUTCString()
  const etag = etagFor(size, mtimeMs)
  const commonHeaders: Record<string, string | number> = {
    'content-type': options.contentType,
    'content-disposition': contentDisposition(options.filename),
    'cache-control': options.cacheControl ?? 'no-cache',
    'x-content-type-options': 'nosniff',
    'accept-ranges': 'bytes',
    etag,
    'last-modified': lastModified,
  }

  let status: 200 | 206 = 200
  let start = 0
  let end = size === 0 ? 0 : size - 1
  const rangeHeader = headerValue(req.headers['range'])
  const ifRange = headerValue(req.headers['if-range'])
  if (rangeHeader !== undefined && matchesIfRange(ifRange, etag, lastModified)) {
    const parsed = parseRange(rangeHeader, size)
    if (parsed.kind === 'unsatisfiable') {
      res.writeHead(416, {
        ...commonHeaders,
        'content-range': 'bytes */' + String(size),
        'content-length': 0,
      }).end()
      return
    }
    if (parsed.kind === 'range') {
      status = 206
      start = parsed.range.start
      end = parsed.range.end
    }
  }

  const length = size === 0 ? 0 : end - start + 1
  const headers: Record<string, string | number> = {
    ...commonHeaders,
    'content-length': length,
  }
  if (status === 206) headers['content-range'] = 'bytes ' + String(start) + '-' + String(end) + '/' + String(size)
  res.writeHead(status, headers)
  if (req.method === 'HEAD' || length === 0) {
    res.end()
    return
  }

  const stream = createReadStream(options.path, { start, end, highWaterMark: 1 << 20 })
  try {
    await pipeline(stream, res)
  } catch {
    res.destroy()
  }
}
