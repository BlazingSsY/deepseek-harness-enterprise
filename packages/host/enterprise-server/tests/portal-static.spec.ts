/** Integration tests for the public portal static routes and admin coexistence. */
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { assert, describe, expect, it, onTestFinished } from 'vitest'
import EnterpriseServer from '../src/index.ts'

const PORTAL_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; "
  + "img-src 'self' data:; font-src 'self'; connect-src 'self'; "
  + "object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"

async function portalFixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-enterprise-portal-static-'))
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
    downloads: { enabled: true, dir: join(root, 'downloads') },
    hostedWeb: { enabled: false },
  }))
  return { origin: ctx.webServer.getOrigin() }
}

describe('portal static routes', () => {
  it('serves the portal HTML with strict CSP, security headers, ETag, and HEAD support', async () => {
    const { origin } = await portalFixture()
    const response = await fetch(origin + '/')
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(response.headers.get('content-security-policy')).toBe(PORTAL_CSP)
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('referrer-policy')).toBe('same-origin')
    expect(response.headers.get('x-frame-options')).toBe('DENY')
    expect(response.headers.get('cache-control')).toBe('no-cache')
    const etag = response.headers.get('etag')
    assert(etag !== null)
    const html = await response.text()
    expect(html).toContain('<div id="root"></div>')
    expect(html).toContain('src="/portal-assets/portal.js"')
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>\s*\S/iu)
    expect(html).not.toMatch(/<style\b/iu)

    const conditional = await fetch(origin + '/', { headers: { 'if-none-match': etag } })
    expect(conditional.status).toBe(304)
    expect(conditional.headers.get('etag')).toBe(etag)

    const head = await fetch(origin + '/', { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.headers.get('content-security-policy')).toBe(PORTAL_CSP)
    expect(await head.text()).toBe('')

    const post = await fetch(origin + '/', { method: 'POST' })
    expect(post.status).toBe(405)
    expect(post.headers.get('allow')).toBe('GET, HEAD')
  })

  it('serves /ecosystem and /ecosystem/ with strict CSP, ETag, HEAD, 405, and 404 on unknown subpaths', async () => {
    const { origin } = await portalFixture()
    for (const path of ['/ecosystem', '/ecosystem/']) {
      const response = await fetch(origin + path)
      expect(response.status, path).toBe(200)
      expect(response.headers.get('content-type'), path).toBe('text/html; charset=utf-8')
      expect(response.headers.get('content-security-policy'), path).toBe(PORTAL_CSP)
      expect(response.headers.get('x-content-type-options'), path).toBe('nosniff')
      expect(response.headers.get('referrer-policy'), path).toBe('same-origin')
      expect(response.headers.get('x-frame-options'), path).toBe('DENY')
      expect(response.headers.get('cache-control'), path).toBe('no-cache')
      const etag = response.headers.get('etag')
      assert(etag !== null, path)
      const html = await response.text()
      expect(html, path).toContain('<div id="root"></div>')
      expect(html, path).toContain('src="/portal-assets/portal.js"')
      expect(html, path).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>\s*\S/iu)
      expect(html, path).not.toMatch(/<style\b/iu)
    }

    const first = await fetch(origin + '/ecosystem')
    const etag = first.headers.get('etag')
    assert(etag !== null)
    const conditional = await fetch(origin + '/ecosystem', { headers: { 'if-none-match': etag } })
    expect(conditional.status).toBe(304)
    expect(conditional.headers.get('etag')).toBe(etag)

    const head = await fetch(origin + '/ecosystem', { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.headers.get('content-security-policy')).toBe(PORTAL_CSP)
    expect(await head.text()).toBe('')

    const post = await fetch(origin + '/ecosystem', { method: 'POST' })
    expect(post.status).toBe(405)
    expect(post.headers.get('allow')).toBe('GET, HEAD')

    const unknown = await fetch(origin + '/ecosystem/unknown')
    expect(unknown.status).toBe(404)
    const unknownText = await unknown.text()
    expect(unknownText).not.toContain('管理后台')
    expect(unknownText).not.toContain('<div id="root"></div>')
  })

  it('serves portal assets with exact MIME types, ETag 304, and never falls back to HTML', async () => {
    const { origin } = await portalFixture()
    const assets: Array<[string, string]> = [
      ['/portal-assets/portal.js', 'text/javascript; charset=utf-8'],
      ['/portal-assets/portal.css', 'text/css; charset=utf-8'],
      ['/portal-assets/logos/avic-logo.png', 'image/png'],
      ['/portal-assets/fonts/noto-sans-sc-400.woff2', 'font/woff2'],
      ['/portal-assets/fonts/inter-700.woff2', 'font/woff2'],
    ]
    for (const [path, contentType] of assets) {
      const response = await fetch(origin + path)
      expect(response.status, path).toBe(200)
      expect(response.headers.get('content-type'), path).toBe(contentType)
      expect(response.headers.get('content-security-policy'), path).toBe(PORTAL_CSP)
      const etag = response.headers.get('etag')
      assert(etag !== null, path)
      const bytes = Buffer.from(await response.arrayBuffer())
      expect(bytes.length, path).toBeGreaterThan(0)
      if (path.endsWith('.woff2')) expect(bytes.subarray(0, 4).toString('latin1')).toBe('wOF2')
      const revalidated = await fetch(origin + path, { headers: { 'if-none-match': etag } })
      expect(revalidated.status, path).toBe(304)
      const head = await fetch(origin + path, { method: 'HEAD' })
      expect(head.status, path).toBe(200)
      expect(await head.text()).toBe('')
    }

    for (const path of [
      '/portal-assets/missing.js',
      '/portal-assets/',
      '/portal-assets',
      '/portal-assets/fonts/',
      '/portal-assets/fonts/%2e%2e%2fportal.js',
      '/portal-assets/%2e%2e%5cpackage.json',
    ]) {
      const response = await fetch(origin + path)
      expect(response.status, path).toBe(404)
      const text = await response.text()
      expect(text, path).not.toContain('<div id="root"></div>')
    }

    const postAsset = await fetch(origin + '/portal-assets/portal.js', { method: 'POST' })
    expect(postAsset.status).toBe(405)
    expect(postAsset.headers.get('allow')).toBe('GET, HEAD')
  })

  it('keeps /admin*, API routes, /v1/*, and /healthz behavior unchanged alongside the portal', async () => {
    const { origin } = await portalFixture()
    for (const path of ['/admin', '/admin/users', '/admin/models/X/edit']) {
      const response = await fetch(origin + path)
      expect(response.status, path).toBe(200)
      expect(response.headers.get('content-type'), path).toBe('text/html; charset=utf-8')
      const csp = response.headers.get('content-security-policy') ?? ''
      expect(csp, path).toContain("style-src 'self' 'unsafe-inline'")
      expect(await response.text(), path).toContain('管理后台')
    }

    const adminApi = await fetch(origin + '/admin/api/users')
    expect(adminApi.status).toBe(401)
    const adminAsset = await fetch(origin + '/admin/assets/index.js')
    expect(adminAsset.status).toBe(200)
    expect(adminAsset.headers.get('content-type')).toBe('text/javascript; charset=utf-8')

    const gateway = await fetch(origin + '/v1/models')
    expect(gateway.status).toBe(401)
    const gatewayMissing = await fetch(origin + '/v1/unknown')
    expect(gatewayMissing.status).toBe(404)
    const authMissing = await fetch(origin + '/auth/missing')
    expect(authMissing.status).toBe(404)
    const health = await fetch(origin + '/healthz')
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ ok: true })

    const downloads = await fetch(origin + '/api/downloads')
    expect(downloads.status).toBe(200)
    expect(downloads.headers.get('cache-control')).toBe('no-store')
    expect(await downloads.text()).not.toContain('win7')
  })
})
