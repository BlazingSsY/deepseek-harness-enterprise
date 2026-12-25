import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import WebRuntime from '@deepseek-ai/dsh-web'
import { IntranetFetchProvider } from '../src/intranet-provider.ts'
import * as plugin from '../src/intranet.ts'
import type { HttpFetchLimits } from '../src/provider.ts'

const limits: HttpFetchLimits = { maxResponseBytes: 100, maxBodyChars: 80, timeoutMs: 5000, maxRedirects: 0, userAgent: 'intranet-test' }
let server: Server
let origin: string
let handle: (req: IncomingMessage, res: ServerResponse) => void
const providers: IntranetFetchProvider[] = []
let contexts: Context[] = []
const directories: string[] = []

beforeEach(async () => {
  handle = (_req, res) => { res.setHeader('content-type', 'text/plain'); res.end('内部知识') }
  server = createServer((req, res) => { handle(req, res) })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Expected TCP listener')
  origin = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  await Promise.all(contexts.map(ctx => ctx.fiber.dispose()))
  contexts = []
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
  await Promise.all(providers.splice(0).map(provider => provider.dispose()))
  server.closeAllConnections()
  await new Promise<void>((resolve, reject) => {
    server.close((error) => { if (error) reject(error); else resolve() })
  })
})

function provider(options: Partial<HttpFetchLimits> = {}, credential = async (_ref: string): Promise<string | undefined> => undefined) {
  const result = new IntranetFetchProvider({ ...limits, ...options }, [{ origin }], credential)
  providers.push(result)
  return result
}

describe('approved intranet fetching', () => {
  it('reads a private site and preserves status and bounded text', async () => {
    handle = (_req, res) => { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('内部知识') }
    await expect(provider().fetch({ url: `${origin}/article` })).resolves.toMatchObject({
      url: `${origin}/article`, statusCode: 404, body: { kind: 'text', content: '内部知识' }, truncated: false,
    })
  })

  it('rejects unapproved origins before reading credentials or contacting a server', async () => {
    const credential = vi.fn(async () => 'secret')
    const resolver = vi.fn(async () => [{ address: '127.0.0.1', family: 4 }])
    const denied = new IntranetFetchProvider(limits, [{ origin: 'http://approved.test', apiKeyEnv: 'SITE_TOKEN' }], credential, resolver)
    providers.push(denied)
    const request = vi.fn(handle)
    handle = request
    await expect(denied.fetch({ url: origin })).rejects.toMatchObject({ code: 'WEB_BLOCKED_URL' })
    expect(credential).not.toHaveBeenCalled()
    expect(resolver).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
  })

  it('rejects invalid configuration and unavailable destinations', async () => {
    for (const value of [`${origin}/private`, `${origin}?x=y`, `${origin}#section`, 'http://*.example.test', 'http://user:pass@example.test']) {
      expect(() => new IntranetFetchProvider(limits, [{ origin: value }], async () => undefined)).toThrow()
    }
    expect(() => new IntranetFetchProvider(limits, [{ origin }, { origin }], async () => undefined)).toThrow('duplicate')
    expect(() => new IntranetFetchProvider(limits, [{ origin, apiKeyEnv: 'bad-ref' }], async () => undefined)).toThrow('credential')
    expect(new IntranetFetchProvider(limits, [], async () => undefined).available()).toBe(false)
    for (const address of ['169.254.169.254', '0.0.0.0', '224.0.0.1', '[fe80::1]']) {
      const blocked = new IntranetFetchProvider(limits, [{ origin: `http://${address}` }], async () => undefined)
      providers.push(blocked)
      await expect(blocked.fetch({ url: `http://${address}` })).rejects.toMatchObject({ code: 'WEB_BLOCKED_URL' })
    }
  })

  it('resolves credentials for each request and rejects redirects before contacting the target', async () => {
    let token: string | undefined = 'first-secret'
    const requests: Array<{ path: string | undefined; authorization: string | undefined }> = []
    handle = (req, res) => {
      requests.push({ path: req.url, authorization: req.headers.authorization })
      res.writeHead(302, { location: '/target', 'content-type': 'text/plain' }); res.end('redirect')
    }
    const signed = new IntranetFetchProvider(limits, [{ origin, apiKeyEnv: 'SITE_TOKEN' }], async () => token)
    providers.push(signed)
    await expect(signed.fetch({ url: origin })).rejects.toMatchObject({ code: 'WEB_REDIRECT_BLOCKED' })
    token = 'second-secret'
    await expect(signed.fetch({ url: origin })).rejects.toMatchObject({ code: 'WEB_REDIRECT_BLOCKED' })
    token = undefined
    await expect(signed.fetch({ url: origin })).rejects.toMatchObject({ code: 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE' })
    expect(requests).toEqual([
      { path: '/', authorization: 'Bearer first-secret' }, { path: '/', authorization: 'Bearer second-secret' },
    ])
  })

  it('pins DNS answers and refuses an invalid answer set', async () => {
    const port = new URL(origin).port
    const resolver = vi.fn(async () => [{ address: '127.0.0.1', family: 4 }])
    const dns = new IntranetFetchProvider(limits, [{ origin: `http://knowledge.test:${port}` }], async () => undefined, resolver)
    providers.push(dns)
    await expect(dns.fetch({ url: `http://knowledge.test:${port}/doc` })).resolves.toMatchObject({ statusCode: 200 })
    expect(resolver).toHaveBeenCalledTimes(1)
    resolver.mockResolvedValue([{ address: '169.254.169.254', family: 4 }])
    await expect(dns.fetch({ url: `http://knowledge.test:${port}` })).rejects.toMatchObject({ code: 'WEB_BLOCKED_URL' })
  })

  it('keeps credential failures out of diagnostics and honours caller cancellation', async () => {
    const failed = new IntranetFetchProvider(limits, [{ origin, apiKeyEnv: 'SITE_TOKEN' }], async () => {
      throw new Error('secret-value internal-user certificate-path')
    })
    providers.push(failed)
    const error: unknown = await failed.fetch({ url: origin }).catch((failure: unknown) => failure)
    expect(error).toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
    expect(String(error)).not.toMatch(/secret-value|internal-user|certificate-path/)
    const cancelled = new AbortController()
    cancelled.abort()
    await expect(provider().fetch({ url: origin }, cancelled.signal)).rejects.toMatchObject({ code: 'WEB_ABORTED' })
  })

  it('enforces response limits and classifies the deadline', async () => {
    handle = (_req, res) => { res.setHeader('content-type', 'text/plain'); res.end('0123456789') }
    await expect(provider({ maxBodyChars: 4 }).fetch({ url: origin })).resolves.toMatchObject({ body: { content: '0123' }, truncated: true })
    await expect(provider({ maxResponseBytes: 4 }).fetch({ url: origin })).rejects.toMatchObject({ code: 'WEB_FETCH_TOO_LARGE' })
    handle = () => { /* The provider deadline owns cancellation of this deliberately unanswered request. */ }
    await expect(provider({ timeoutMs: 30 }).fetch({ url: origin })).rejects.toMatchObject({ code: 'WEB_FETCH_TIMEOUT' })
  })

  it('waits for active requests to settle when disposed and stops accepting new work', async () => {
    const received = Promise.withResolvers<undefined>()
    handle = () => { received.resolve(undefined) }
    const active = provider()
    const result = active.fetch({ url: origin }).catch((error: unknown) => error)
    await received.promise
    await active.dispose()
    expect(await result).toMatchObject({ code: 'WEB_ABORTED' })
    expect(active.available()).toBe(false)
    await expect(active.fetch({ url: origin })).rejects.toMatchObject({ code: 'WEB_ABORTED' })
  })

  it('registers through Cordis and unregisters with the plugin context', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    const directory = await mkdtemp(join(tmpdir(), 'dsh-intranet-fetch-'))
    directories.push(directory)
    await ctx.plugin(LocalCredentialProvider, { path: join(directory, 'credentials.yml'), watch: false })
    await ctx.plugin(WebRuntime, { fetchProvider: 'intranet' })
    const fork = await ctx.plugin(plugin, plugin.Config({ origins: [{ origin }] }))
    await expect(ctx.web.fetch({ url: origin })).resolves.toMatchObject({ statusCode: 200 })
    await fork.dispose()
    await expect(ctx.web.fetch({ url: origin })).rejects.toMatchObject({ code: 'WEB_PROVIDER_CONFIGURED_MISSING' })
  })
})
