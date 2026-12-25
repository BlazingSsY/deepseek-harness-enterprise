/** Integration and unit tests for `/api/downloads` and range-capable `/downloads/<filename>` streaming. */
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { describe, expect, it, onTestFinished } from 'vitest'
import EnterpriseServer from '../src/index.ts'

const X64_DEB = 'jz-harness_0.1.1-kylin.18_amd64.deb'
const WIN_SETUP_CLEAN = 'jizai-harness-windows-0.1.1-setup-x64.exe'
const WIN_SETUP_LEGACY = 'jizai-harness-win7-0.1.1-setup-x64.exe'
const WIN_PORTABLE_CLEAN = 'jizai-harness-windows-0.1.1-portable-x64.zip'

function sampleBytes(length: number): Buffer {
  const buffer = Buffer.alloc(length)
  for (let index = 0; index < length; index++) buffer[index] = index % 251
  return buffer
}

async function downloadsFixture(options: { enabled?: boolean; waitForReady?: boolean; largeDebBytes?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-downloads-'))
  const downloads = join(root, 'downloads')
  await mkdir(downloads)
  const debContent = options.largeDebBytes === undefined ? sampleBytes(1024) : Buffer.alloc(0)
  const legacyContent = Buffer.from('legacy-windows-setup-bytes')
  const portableContent = Buffer.from('windows-portable-zip-bytes')
  if (options.largeDebBytes === undefined) {
    await writeFile(join(downloads, X64_DEB), debContent)
  } else {
    const handle = await open(join(downloads, X64_DEB), 'w')
    try {
      await handle.truncate(options.largeDebBytes)
    } finally {
      await handle.close()
    }
  }
  await writeFile(join(downloads, WIN_SETUP_LEGACY), legacyContent)
  await writeFile(join(downloads, WIN_PORTABLE_CLEAN), portableContent)
  await writeFile(join(downloads, 'manifest.json'), '{}')
  await writeFile(join(downloads, 'README.txt'), 'readme')
  await writeFile(join(downloads, 'other.bin'), 'not whitelisted')

  const ctx = new Context()
  onTestFinished(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  await ctx.plugin(Timer)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(EnterpriseServer, EnterpriseServer.Config({
    dbPath: join(root, 'enterprise.sqlite'),
    bootstrapAdminUsername: 'admin',
    bootstrapAdminPassword: randomBytes(24).toString('base64url'),
    upstreamTimeoutMs: 30_000,
    maxJsonBodyBytes: 2_097_152,
    maxCsvBodyBytes: 10_485_760,
    cleanupIntervalMs: 3_600_000,
    downloads: { enabled: options.enabled ?? true, dir: downloads },
    hostedWeb: { enabled: false },
  }))
  const origin = ctx.webServer.getOrigin()
  const port = Number(new URL(origin).port)
  if ((options.enabled ?? true) && options.waitForReady !== false) {
    const deadline = Date.now() + 5_000
    const ids = ['kylin-x64-deb', 'windows-x64-setup', 'windows-x64-portable']
    while (true) {
      const response = await fetch(origin + '/api/downloads')
      const payload = await response.json() as { packages: Array<{ id: string; sha256Status?: string }> }
      if (ids.every(id => payload.packages.find(pkg => pkg.id === id)?.sha256Status === 'ready')) break
      if (Date.now() > deadline) throw new Error('download fixtures did not reach sha256 ready')
      await new Promise<void>((resolve) => { setTimeout(resolve, 10) })
    }
  }
  return { origin, port, debContent, legacyContent, portableContent }
}

function rawRequest(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path,
      method: options.method ?? 'GET',
      headers: options.headers ?? {},
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

describe('download routes', () => {
  it('serves GET/HEAD /api/downloads with no-store, all six slots, and no win7 exposure', async () => {
    const fixture = await downloadsFixture()
    const response = await fetch(fixture.origin + '/api/downloads')
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    const body = await response.text()
    expect(body).not.toMatch(/win7/iu)
    const payload = JSON.parse(body) as {
      version: string
      generatedAt: string
      packages: Array<{ id: string; available: boolean; filename?: string; url?: string }>
    }
    expect(payload.packages).toHaveLength(6)
    expect(payload.packages.map(pkg => pkg.id)).toEqual([
      'kylin-x64-deb',
      'kylin-x64-portable',
      'kylin-arm64-deb',
      'kylin-arm64-portable',
      'windows-x64-setup',
      'windows-x64-portable',
    ])
    expect(payload.packages.find(pkg => pkg.id === 'windows-x64-setup')).toMatchObject({
      available: true,
      filename: WIN_SETUP_CLEAN,
      url: '/downloads/' + WIN_SETUP_CLEAN,
    })
    expect(payload.packages.find(pkg => pkg.id === 'windows-x64-portable')).toMatchObject({
      available: true,
      filename: WIN_PORTABLE_CLEAN,
      url: '/downloads/' + WIN_PORTABLE_CLEAN,
    })
    expect(body).not.toContain('manifest.json')
    expect(body).not.toContain('other.bin')

    const head = await fetch(fixture.origin + '/api/downloads', { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(await head.text()).toBe('')

    const post = await fetch(fixture.origin + '/api/downloads', { method: 'POST' })
    expect(post.status).toBe(405)
    expect(post.headers.get('allow')).toBe('GET, HEAD')
  })

  it('streams full downloads, supports three single-range forms, 416, If-Range, HEAD, and 405', async () => {
    const fixture = await downloadsFixture()
    const url = fixture.origin + '/downloads/' + X64_DEB
    const size = fixture.debContent.length

    const full = await fetch(url)
    expect(full.status).toBe(200)
    expect(full.headers.get('content-type')).toBe('application/vnd.debian.binary-package')
    expect(full.headers.get('content-length')).toBe(String(size))
    expect(full.headers.get('accept-ranges')).toBe('bytes')
    expect(full.headers.get('cache-control')).toBe('no-cache')
    expect(full.headers.get('x-content-type-options')).toBe('nosniff')
    expect(full.headers.get('content-disposition')).toContain('attachment; filename="' + X64_DEB + '"')
    const etag = full.headers.get('etag')
    const lastModified = full.headers.get('last-modified')
    expect(etag).toMatch(/^"[0-9]+-[0-9.]+"$/u)
    expect(lastModified).not.toBeNull()
    expect(Buffer.from(await full.arrayBuffer())).toEqual(fixture.debContent)

    const first = await fetch(url, { headers: { range: 'bytes=0-9' } })
    expect(first.status).toBe(206)
    expect(first.headers.get('content-range')).toBe('bytes 0-9/' + String(size))
    expect(first.headers.get('content-length')).toBe('10')
    expect(Buffer.from(await first.arrayBuffer())).toEqual(fixture.debContent.subarray(0, 10))

    const openEnded = await fetch(url, { headers: { range: 'bytes=10-' } })
    expect(openEnded.status).toBe(206)
    expect(openEnded.headers.get('content-range')).toBe('bytes 10-' + String(size - 1) + '/' + String(size))
    expect(Buffer.from(await openEnded.arrayBuffer())).toEqual(fixture.debContent.subarray(10))

    const suffix = await fetch(url, { headers: { range: 'bytes=-10' } })
    expect(suffix.status).toBe(206)
    expect(suffix.headers.get('content-range')).toBe('bytes ' + String(size - 10) + '-' + String(size - 1) + '/' + String(size))
    expect(Buffer.from(await suffix.arrayBuffer())).toEqual(fixture.debContent.subarray(size - 10))

    const multi = await fetch(url, { headers: { range: 'bytes=0-1,4-5' } })
    expect(multi.status).toBe(200)
    expect(multi.headers.get('content-range')).toBeNull()
    expect(Buffer.from(await multi.arrayBuffer())).toEqual(fixture.debContent)

    const outOfRange = await fetch(url, { headers: { range: 'bytes=' + String(size) + '-' } })
    expect(outOfRange.status).toBe(416)
    expect(outOfRange.headers.get('content-range')).toBe('bytes */' + String(size))
    expect(await outOfRange.text()).toBe('')

    const ifRangeMatch = await fetch(url, { headers: { range: 'bytes=0-3', 'if-range': etag! } })
    expect(ifRangeMatch.status).toBe(206)
    expect(Buffer.from(await ifRangeMatch.arrayBuffer())).toEqual(fixture.debContent.subarray(0, 4))

    const ifRangeMismatch = await fetch(url, { headers: { range: 'bytes=0-3', 'if-range': '"stale-etag"' } })
    expect(ifRangeMismatch.status).toBe(200)
    expect(Buffer.from(await ifRangeMismatch.arrayBuffer())).toEqual(fixture.debContent)

    const ifRangeDate = await fetch(url, { headers: { range: 'bytes=0-3', 'if-range': lastModified! } })
    expect(ifRangeDate.status).toBe(206)
    const ifRangeOldDate = await fetch(url, { headers: { range: 'bytes=0-3', 'if-range': 'Wed, 21 Oct 2015 07:28:00 GMT' } })
    expect(ifRangeOldDate.status).toBe(200)

    const head = await fetch(url, { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.headers.get('content-length')).toBe(String(size))
    expect(head.headers.get('accept-ranges')).toBe('bytes')
    expect(await head.text()).toBe('')

    const post = await fetch(url, { method: 'POST' })
    expect(post.status).toBe(405)
    expect(post.headers.get('allow')).toBe('GET, HEAD')
  })

  it('downloads a legacy win7 physical Windows installer through its normalized windows filename', async () => {
    const fixture = await downloadsFixture()
    const normalized = await fetch(fixture.origin + '/downloads/' + WIN_SETUP_CLEAN)
    expect(normalized.status).toBe(200)
    expect(normalized.headers.get('content-type')).toBe('application/vnd.microsoft.portable-executable')
    expect(normalized.headers.get('content-disposition')).not.toMatch(/win7/iu)
    expect(Buffer.from(await normalized.arrayBuffer())).toEqual(fixture.legacyContent)

    const physical = await fetch(fixture.origin + '/downloads/' + WIN_SETUP_LEGACY)
    expect(physical.status).toBe(200)
    expect(Buffer.from(await physical.arrayBuffer())).toEqual(fixture.legacyContent)

    const portable = await fetch(fixture.origin + '/downloads/' + WIN_PORTABLE_CLEAN)
    expect(portable.status).toBe(200)
    expect(portable.headers.get('content-type')).toBe('application/zip')
    expect(Buffer.from(await portable.arrayBuffer())).toEqual(fixture.portableContent)
  })

  it('returns 404 for traversal, malformed encodings, and non-whitelisted files', async () => {
    const fixture = await downloadsFixture()
    for (const path of [
      '/downloads',
      '/downloads/',
      '/downloads/manifest.json',
      '/downloads/README.txt',
      '/downloads/other.bin',
      '/downloads/..%2FREADME.txt',
      '/downloads/%2e%2e%2fREADME.txt',
      '/downloads/%2e%2e%2f%2e%2e%2fetc%2fpasswd',
      '/downloads/' + X64_DEB + '%2f..%2fmanifest.json',
      '/downloads/foo%5cbar',
      '/downloads/foo%00bar',
      '/downloads/%E0%A4%A',
    ]) {
      const response = await rawRequest(fixture.port, path)
      expect(response.status, path).toBe(404)
      expect(response.body.length, path).toBe(0)
    }
  })

  it('returns 404 for download endpoints when downloads are disabled', async () => {
    const fixture = await downloadsFixture({ enabled: false })
    const api = await fetch(fixture.origin + '/api/downloads')
    expect(api.status).toBe(404)
    const file = await fetch(fixture.origin + '/downloads/' + X64_DEB)
    expect(file.status).toBe(404)
    const admin = await fetch(fixture.origin + '/admin')
    expect(admin.status).toBe(200)
  })

  it('withholds downloads while the SHA-256 digest is still pending', async () => {
    const fixture = await downloadsFixture({ waitForReady: false, largeDebBytes: 256 * 1024 * 1024 })
    const listing = await fetch(fixture.origin + '/api/downloads')
    expect(listing.status).toBe(200)
    const payload = await listing.json() as {
      packages: Array<{ id: string; available: boolean; sha256Status?: string; url?: string }>
    }
    const deb = payload.packages.find(pkg => pkg.id === 'kylin-x64-deb')
    expect(deb).toMatchObject({ available: false, sha256Status: 'pending' })
    expect(deb).not.toHaveProperty('url')
    const denied = await fetch(fixture.origin + '/downloads/' + X64_DEB)
    expect(denied.status).toBe(404)
  })
})
