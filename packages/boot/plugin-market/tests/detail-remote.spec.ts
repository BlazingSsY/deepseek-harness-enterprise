/** The detail Remote methods and the image route of the plugin market service. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { DetailReader } from '../src/detail.ts'
import PluginMarket, { defaultEnterpriseIndexUrl } from '../src/index.ts'
import { RepositoryCache } from '../src/repository-cache.ts'
import { parseIndexBody } from '../src/parse.ts'

vi.mock('../src/parse-thread.ts', () => ({
  parseIndexInWorker: async (body: Uint8Array, url: string) => await Promise.resolve(parseIndexBody(body, url)),
}))

const INDEX = 'https://market.example/index.json'
const COMMIT = 'b'.repeat(40)
let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dsh-plugin-market-detail-remote-'))
  // Every repository of these tests is public; no test runs Git against a network host.
  vi.spyOn(RepositoryCache.prototype, 'isPublic').mockResolvedValue(true)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  rmSync(home, { recursive: true, force: true })
})

/** Serve fixed bodies by URL; any other URL answers 404. */
function serve(routes: Record<string, unknown>) {
  const fetch = vi.fn((url: string) => {
    const body = routes[url]
    if (body instanceof Error) return Promise.reject(body)
    if (body === undefined) return Promise.resolve(new Response('missing', { status: 404 }))
    return Promise.resolve(new Response(typeof body === 'string' ? body : JSON.stringify(body)))
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

const index = {
  format: 1, title: 'Market', plugins: [
    {
      name: 'from-git', repository: { url: 'https://github.com/o/mono', directory: 'other' },
      versions: [{ version: '1.0.0', publishTimestamp: 1, source: { type: 'git', url: 'https://github.com/o/r', commit: COMMIT, path: 'pkg' }, engines: { dsh: '*' } }],
    },
    {
      name: 'from-git-root', repository: { url: 'https://example.com/only' },
      versions: [{ version: '1.0.0', publishTimestamp: 1, source: { type: 'git', url: 'https://github.com/o/root', commit: COMMIT }, engines: { dsh: '*' } }],
    },
    {
      name: 'from-git-self', repository: { url: 'https://github.com/o/self', directory: 'pkg' },
      versions: [{ version: '1.0.0', publishTimestamp: 1, source: { type: 'git', url: 'https://github.com/o/self', commit: COMMIT, path: 'pkg' }, engines: { dsh: '*' } }],
    },
    { name: 'bare', versions: [{ version: '1.0.0', publishTimestamp: 1, source: { type: 'npm' }, engines: { dsh: '*' } }] },
    {
      name: 'from-npm', versions: [
        { version: '2.0.0', publishTimestamp: 1, source: { type: 'npm' }, engines: { dsh: '*' } },
        { version: '1.0.0', publishTimestamp: 1, source: { type: 'npm', registry: 'https://npm.corp.example/' }, engines: { dsh: '*' } },
        { version: '0.9.0', publishTimestamp: 1, source: { type: 'npm', registry: 'https://registry.npmmirror.com/' }, engines: { dsh: '*' } },
      ],
      repository: { url: 'https://github.com/o/npm' },
    },
  ],
}

async function mount(options: { profile?: boolean; connection?: boolean; indexes?: string[]; enterpriseAuthBase?: string } = {}) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  class Manager extends Service {
    constructor(inner: Context) { super(inner, 'pluginManager') }
    listBundles() { return Promise.resolve([]) }
    listVersionExemptions() { return { exemptions: {}, warnings: [] } }
  }
  await ctx.plugin(Manager)
  if (options.profile === true) {
    ctx.provide('profileContext', {
      name: 'test', startedBundles: [], dir: join(home, 'profile'), patchPath: join(home, 'profile', 'cordis.patch.yml'),
      installAnchor: join(home, 'package.json'), cwd: home, home, overlayPaths: [], telemetryDisabledEnv: undefined,
    })
  }
  const routes = new Map<string, (request: Request) => Promise<Response>>()
  if (options.connection === true) {
    class Connection extends Service {
      readonly fetch = {
        register: (route: { path: string; fetch: (request: Request) => Promise<Response> }) => {
          routes.set(route.path, route.fetch)
          return () => Promise.resolve(void routes.delete(route.path))
        },
      }

      constructor(inner: Context) { super(inner, 'connection') }
    }
    await ctx.plugin(Connection)
  }
  if (options.enterpriseAuthBase !== undefined) {
    ctx.provide('enterpriseConfig', {
      authBase: options.enterpriseAuthBase,
      gatewayBase: options.enterpriseAuthBase,
      clientKey: '<REDACTED>',
      models: [],
    })
  }
  await ctx.plugin(PluginMarket, { indexes: options.indexes ?? [INDEX], ...options.profile === true ? {} : { detailCacheDir: join(home, 'cache') } })
  return { market: ctx.pluginMarket, routes }
}

const failureOf = async (promise: Promise<unknown>) => remoteErrorOf(await promise.catch((error: unknown) => error))

it('requires a clone cache directory outside a profile', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  class Manager extends Service {
    constructor(inner: Context) { super(inner, 'pluginManager') }
  }
  await ctx.plugin(Manager)
  await expect(ctx.plugin(PluginMarket, { indexes: [] })).rejects.toThrow('detailCacheDir must be an absolute path')
})

it('reads market entries from their version source and the entry repository', async () => {
  const requests = serve({
    [INDEX]: index,
    [`https://raw.githubusercontent.com/o/r/${COMMIT}/pkg/README.md`]: '# Git',
    [`https://raw.githubusercontent.com/o/root/${COMMIT}/README.md`]: '# Root',
    'https://cdn.jsdelivr.net/npm/from-npm@2.0.0/README.md': '# Npm',
    'https://raw.githubusercontent.com/o/npm/HEAD/README.md': '# Npm repository',
  })
  const { market } = await mount({ profile: true })
  expect(await market.readEntryDetail(INDEX, 'from-git', '1.0.0', 'en')).toMatchObject({ origin: 'readme', markdown: '# Git' })
  expect(await market.readEntryDetail(INDEX, 'from-git-root', '1.0.0', 'en')).toMatchObject({ origin: 'readme', markdown: '# Root' })
  expect(await market.readEntryDetail(INDEX, 'bare', '1.0.0', 'en')).toEqual({ status: 'none' })
  // The entry's repository is the source directory just read, so its default branch is not read again.
  expect(await market.readEntryDetail(INDEX, 'from-git-self', '1.0.0', 'en')).toEqual({ status: 'none' })
  expect(requests.mock.calls.map(([url]) => url).filter(url => url.includes('/o/self/HEAD/'))).toEqual([])
  expect(await market.readEntryDetail(INDEX, 'from-npm', '2.0.0', 'en')).toMatchObject({ origin: 'readme', markdown: '# Npm' })
  // A private registry's package files are not on the public CDNs; only the entry's repository is read.
  expect(await market.readEntryDetail(INDEX, 'from-npm', '1.0.0', 'en')).toMatchObject({ origin: 'repository', markdown: '# Npm repository' })
  expect(await market.readEntryDetail(INDEX, 'from-npm', '0.9.0', 'en')).toMatchObject({ origin: 'repository' })
  expect(await failureOf(market.readEntryDetail(INDEX, 'from-npm', '3.0.0', 'en')))
    .toMatchObject({ code: 'plugin-market/unknown-plugin', details: { name: 'from-npm', version: '3.0.0' } })
  expect(await failureOf(market.readEntryDetail(INDEX, 'absent', '1.0.0', 'en'))).toMatchObject({ code: 'plugin-market/unknown-plugin' })
  expect(await failureOf(market.readEntryDetail(INDEX, 'absent', '1.0.0', '!'))).toMatchObject({ code: 'plugin-market/invalid-query' })
  serve({ [INDEX]: index, 'https://registry.npmmirror.com/from-npm/2.0.0/files/README.md': '# Mirror' })
  const { market: mirrored } = await mount()
  expect(await mirrored.readEntryDetail(INDEX, 'from-npm', '2.0.0', 'en', { npmFileSources: ['npmmirror'] })).toMatchObject({ markdown: '# Mirror' })
})

it('reports unreadable sources as detail-unavailable and keeps other failures', async () => {
  serve({ [INDEX]: index, 'https://cdn.jsdelivr.net/npm/from-npm@2.0.0/locale/en.json': new Error('offline') })
  const { market } = await mount()
  await market.search(INDEX, { sort: { kind: 'index' }, offset: 0, limit: 1 })
  vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))))
  expect(await failureOf(market.readEntryDetail(INDEX, 'from-npm', '2.0.0', 'en')))
    .toMatchObject({ code: 'plugin-market/detail-unavailable', details: { reason: 'network' } })
  const read = vi.spyOn(DetailReader.prototype, 'read').mockRejectedValueOnce(new TypeError('bug'))
  try {
    await expect(market.readEntryDetail(INDEX, 'from-npm', '2.0.0', 'en')).rejects.toThrow('bug')
  } finally {
    read.mockRestore()
  }
})

it('serves images beside a read document and maps failures to statuses', async () => {
  serve({
    [INDEX]: index,
    [`https://raw.githubusercontent.com/o/r/${COMMIT}/pkg/README.md`]: '# Git ![a](a.png)',
    [`https://raw.githubusercontent.com/o/r/${COMMIT}/pkg/a.png`]: 'png',
  })
  const { market, routes } = await mount({ connection: true })
  const detail = await market.readEntryDetail(INDEX, 'from-git', '1.0.0', 'en')
  if (detail.status !== 'found') throw new Error('expected a document')
  const route = routes.get('/api/plugin-market/detail-file')!
  const get = (query: string) => route(new Request(`http://dsh.local/api/plugin-market/detail-file${query}`))
  const ok = await get(`?document=${detail.document}&path=a.png`)
  expect([ok.status, ok.headers.get('content-type'), ok.headers.get('x-content-type-options'), await ok.text()])
    .toEqual([200, 'image/png', 'nosniff', 'png'])
  expect((await get(`?document=${detail.document}`)).status).toBe(400)
  expect((await get(`?document=${detail.document}&path=missing.png`)).status).toBe(404)
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('x'.repeat(10), { headers: { 'content-length': String(6 * 1024 * 1024) } }))))
  expect((await get(`?document=${detail.document}&path=large.png`)).status).toBe(413)
  vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))))
  expect((await get(`?document=${detail.document}&path=b.png`)).status).toBe(502)
  const image = vi.spyOn(DetailReader.prototype, 'image').mockRejectedValueOnce(new TypeError('bug'))
  try {
    await expect(get(`?document=${detail.document}&path=c.png`)).rejects.toThrow('bug')
  } finally {
    image.mockRestore()
  }
})

it('prepends and deduplicates the default enterprise market index from enterpriseConfig.authBase', async () => {
  expect(defaultEnterpriseIndexUrl(undefined)).toBeUndefined()
  expect(defaultEnterpriseIndexUrl('   ')).toBeUndefined()
  expect(defaultEnterpriseIndexUrl('https://portal.internal.local/auth')).toBe('https://portal.internal.local/plugin-market/index.json')
  expect(defaultEnterpriseIndexUrl('ftp://portal.internal.local')).toBeUndefined()

  const enterpriseUrl = 'https://portal.internal.local/plugin-market/index.json'
  const extraUrl = 'https://extra.internal.local/index.json'
  const { market } = await mount({
    enterpriseAuthBase: 'https://portal.internal.local/api',
    indexes: [enterpriseUrl, extraUrl],
  })
  expect(market.listIndexes().map(item => item.url)).toEqual([enterpriseUrl])

  await expect(market.setIndexes([extraUrl])).rejects.toMatchObject({
    code: 'plugin-market/invalid-index-url',
    details: { url: extraUrl, reason: 'enterprise-restricted' },
  })

  const zeroConfig = await mount({
    enterpriseAuthBase: 'https://portal.internal.local/api',
    indexes: [],
  })
  expect(zeroConfig.market.listIndexes().map(item => item.url)).toEqual([enterpriseUrl])
})

it('blocks public CDN and git repository detail fallbacks in enterprise mode', async () => {
  const enterpriseOrigin = 'https://portal.internal.local'
  const enterpriseIndexUrl = `${enterpriseOrigin}/plugin-market/index.json`
  const fetchMock = vi.fn((url: string) => {
    if (url === enterpriseIndexUrl) {
      return Promise.resolve(new Response(JSON.stringify({
        format: 1,
        title: 'Enterprise Market',
        plugins: [
          {
            name: 'ext-npm',
            repository: { url: 'https://github.com/o/ext-npm' },
            versions: [{ version: '1.0.0', publishTimestamp: 1, source: { type: 'npm' }, engines: { dsh: '*' } }],
          },
          {
            name: 'ext-git',
            versions: [{ version: '1.0.0', publishTimestamp: 1, source: { type: 'git', url: 'https://github.com/o/r', commit: COMMIT }, engines: { dsh: '*' } }],
          },
          {
            name: 'other-reg',
            repository: { url: 'https://github.com/o/other' },
            versions: [{ version: '1.0.0', publishTimestamp: 1, source: { type: 'npm', registry: 'https://other.example/npm/' }, engines: { dsh: '*' } }],
          },
        ],
      })))
    }
    return Promise.resolve(new Response('unexpected', { status: 404 }))
  })
  vi.stubGlobal('fetch', fetchMock)

  const { market } = await mount({
    enterpriseAuthBase: enterpriseOrigin,
    indexes: [],
  })
  expect(await market.readEntryDetail(enterpriseIndexUrl, 'ext-npm', '1.0.0', 'en')).toEqual({ status: 'none' })
  expect(await market.readEntryDetail(enterpriseIndexUrl, 'ext-git', '1.0.0', 'en')).toEqual({ status: 'none' })
  expect(await market.readEntryDetail(enterpriseIndexUrl, 'other-reg', '1.0.0', 'en')).toEqual({ status: 'none' })
  const calledUrls = fetchMock.mock.calls.map(([url]) => url)
  expect(calledUrls.every(url => url.startsWith(enterpriseOrigin))).toBe(true)
})

it('reads private enterprise npm details, prefers Chinese README, and streams same-origin assets', async () => {
  const enterpriseOrigin = 'https://portal.internal.local'
  const enterpriseIndexUrl = `${enterpriseOrigin}/plugin-market/index.json`
  const encodedName = encodeURIComponent('@corp/demo')
  const detailUrl = `${enterpriseOrigin}/plugin-market/packages/${encodedName}/1.2.3/detail.json`
  const assetUrl = `${enterpriseOrigin}/plugin-market/assets/${encodedName}/1.2.3/assets/shot.png`
  const pngBytes = new Uint8Array([137, 80, 78, 71])
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    expect(init?.redirect).toBe('error')
    if (url === enterpriseIndexUrl) {
      return Promise.resolve(new Response(JSON.stringify({
        format: 1,
        title: 'Enterprise Market',
        plugins: [{
          name: '@corp/demo',
          versions: [{
            version: '1.2.3',
            publishTimestamp: 1,
            source: { type: 'npm', registry: `${enterpriseOrigin}/npm/` },
            engines: { dsh: '*' },
          }],
        }],
      })))
    }
    if (url === detailUrl) {
      return Promise.resolve(new Response(JSON.stringify({
        name: '@corp/demo',
        version: '1.2.3',
        files: {
          'README.zh-CN.md': '# 中文说明\n\n![截图](assets/shot.png)',
          'README.md': '# English\n\n![shot](assets/shot.png)',
        },
        assets: ['assets/shot.png'],
      })))
    }
    if (url === assetUrl) {
      return Promise.resolve(new Response(pngBytes, { headers: { 'content-type': 'image/png' } }))
    }
    return Promise.resolve(new Response('unexpected', { status: 404 }))
  })
  vi.stubGlobal('fetch', fetchMock)

  const { market, routes } = await mount({
    connection: true,
    enterpriseAuthBase: enterpriseOrigin,
    indexes: [],
  })
  const zhDetail = await market.readEntryDetail(enterpriseIndexUrl, '@corp/demo', '1.2.3', 'zh-CN')
  expect(zhDetail).toMatchObject({ status: 'found', origin: 'readme', markdown: '# 中文说明\n\n![截图](assets/shot.png)' })
  if (zhDetail.status !== 'found') throw new Error('expected detail document')
  const enDetail = await market.readEntryDetail(enterpriseIndexUrl, '@corp/demo', '1.2.3', 'en-US')
  expect(enDetail).toMatchObject({ status: 'found', origin: 'readme', markdown: '# English\n\n![shot](assets/shot.png)' })

  const serve = routes.get('/api/plugin-market/detail-file')!
  const imageResponse = await serve(new Request(`http://dsh.local/api/plugin-market/detail-file?document=${zhDetail.document}&path=assets%2Fshot.png`))
  expect(imageResponse.status).toBe(200)
  expect(imageResponse.headers.get('content-type')).toBe('image/png')
  expect(new Uint8Array(await imageResponse.arrayBuffer())).toEqual(pngBytes)

  // Every request stayed on the enterprise origin (no public CDN or GitHub requests).
  const calledUrls = fetchMock.mock.calls.map(([url]) => url)
  expect(calledUrls.every(url => url.startsWith(enterpriseOrigin))).toBe(true)
})

it('reads locale meta.detail docs from enterprise market and never falls back to public repository URLs', async () => {
  const enterpriseOrigin = 'https://portal.internal.local'
  const enterpriseIndexUrl = `${enterpriseOrigin}/plugin-market/index.json`
  const docEncoded = encodeURIComponent('@corp/doc-plugin')
  const noReadmeEncoded = encodeURIComponent('@corp/no-readme')
  const pngBytes = new Uint8Array([137, 80, 78, 71])
  const fetchMock = vi.fn((url: string) => {
    if (url === enterpriseIndexUrl) {
      return Promise.resolve(new Response(JSON.stringify({
        format: 1,
        title: 'Enterprise Market',
        plugins: [
          {
            name: '@corp/doc-plugin',
            repository: { url: 'https://github.com/example/private-doc' },
            versions: [{
              version: '1.0.0',
              publishTimestamp: 1,
              source: { type: 'npm', registry: `${enterpriseOrigin}/npm/` },
              engines: { dsh: '*' },
            }],
          },
          {
            name: '@corp/no-readme',
            repository: { url: 'https://github.com/example/private-repo' },
            versions: [{
              version: '1.0.0',
              publishTimestamp: 1,
              source: { type: 'npm', registry: `${enterpriseOrigin}/npm/` },
              engines: { dsh: '*' },
            }],
          },
        ],
      })))
    }
    if (url === `${enterpriseOrigin}/plugin-market/packages/${docEncoded}/1.0.0/detail.json`) {
      return Promise.resolve(new Response(JSON.stringify({
        name: '@corp/doc-plugin',
        version: '1.0.0',
        files: {
          'locale/zh.json': JSON.stringify({ meta: { detail: 'guides/DETAIL.zh.md' } }),
          'guides/DETAIL.zh.md': '# 子目录详情\n\n![架构](./arch.png)',
        },
        assets: ['guides/arch.png'],
      })))
    }
    if (url === `${enterpriseOrigin}/plugin-market/assets/${docEncoded}/1.0.0/guides/arch.png`) {
      return Promise.resolve(new Response(pngBytes, { headers: { 'content-type': 'image/png' } }))
    }
    if (url === `${enterpriseOrigin}/plugin-market/packages/${noReadmeEncoded}/1.0.0/detail.json`) {
      return Promise.resolve(new Response(JSON.stringify({
        name: '@corp/no-readme',
        version: '1.0.0',
        files: {},
        assets: [],
      })))
    }
    return Promise.resolve(new Response('unexpected', { status: 404 }))
  })
  vi.stubGlobal('fetch', fetchMock)

  const { market, routes } = await mount({
    connection: true,
    enterpriseAuthBase: enterpriseOrigin,
    indexes: [],
  })

  const detail = await market.readEntryDetail(enterpriseIndexUrl, '@corp/doc-plugin', '1.0.0', 'zh-CN')
  expect(detail).toMatchObject({ status: 'found', origin: 'locale', markdown: '# 子目录详情\n\n![架构](./arch.png)' })
  if (detail.status !== 'found') throw new Error('expected locale detail')
  const serve = routes.get('/api/plugin-market/detail-file')!
  const imgResp = await serve(new Request(`http://dsh.local/api/plugin-market/detail-file?document=${detail.document}&path=.%2Farch.png`))
  expect(imgResp.status).toBe(200)
  expect(new Uint8Array(await imgResp.arrayBuffer())).toEqual(pngBytes)

  // Private source without README must return none and never contact GitHub.
  const missing = await market.readEntryDetail(enterpriseIndexUrl, '@corp/no-readme', '1.0.0', 'zh-CN')
  expect(missing).toEqual({ status: 'none' })
  const calledUrls = fetchMock.mock.calls.map(([url]) => url)
  expect(calledUrls.some(url => url.includes('github.com') || url.includes('raw.githubusercontent.com'))).toBe(false)
})
