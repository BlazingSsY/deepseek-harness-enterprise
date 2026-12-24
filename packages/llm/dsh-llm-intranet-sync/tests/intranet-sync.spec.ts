/** Gateway routing, discovery failures, and request metadata through the real adapter. */

import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi, type TestContext } from 'vitest'
import type { EnterpriseModelCapability, SystemPolicy } from '@deepseek-ai/dsh-app-boot'
import { EnterpriseIdentityError, type EnterpriseUserId } from '@deepseek-ai/dsh-identity-enterprise'
import LlmRuntime, { BlockAssembler, createToolResultMessage, createUserMessage, LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { AttachmentId, ImageVariantId } from '@deepseek-ai/dsh-attachment'
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import * as IntranetSync from '../src/index.ts'
import { IntranetDiscoveryError, probeIntranetCatalog, probeIntranetModels } from '../src/discovery.ts'
import { Config, gatewayBase } from '../src/config.ts'
import { gatewayCredentials } from '../src/gateway-credentials.ts'
import { SAFE_USER_ID_RE, UserModelCache } from '../src/model-cache.ts'
import { IntranetSyncController } from '../src/sync-controller.ts'
import type { IntranetCatalogSnapshot, IntranetDiscoveredModel } from '../src/types.ts'
import { gateway, signedIn, textReply, toolReply } from './gateway.ts'

vi.mock('node:fs/promises', async (importOriginal) => {
  const native = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...native,
    readFile: vi.fn((...args: Parameters<typeof native.readFile>) => native.readFile(...args)),
  }
})
vi.mock('node:path', async (importOriginal) => {
  const native = await importOriginal<typeof import('node:path')>()
  return { ...native, dirname: vi.fn((path: string) => native.dirname(path)) }
})
vi.mock('@deepseek-ai/dsh-atomic-write', async (importOriginal) => {
  const native = await importOriginal<typeof import('@deepseek-ai/dsh-atomic-write')>()
  return {
    ...native,
    writeFileAtomic: vi.fn((...args: Parameters<typeof native.writeFileAtomic>) => native.writeFileAtomic(...args)),
  }
})

const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout

let dshHome: string
let previousDshHome: string | undefined
let hadDshHome = false
let testCleanups: Array<() => Promise<void>> = []

beforeEach(async () => {
  testCleanups = []
  hadDshHome = Object.hasOwn(process.env, 'DSH_HOME')
  previousDshHome = process.env.DSH_HOME
  dshHome = await mkdtemp(join(tmpdir(), 'dsh-intranet-sync-'))
  process.env.DSH_HOME = dshHome
})

afterEach(async () => {
  const cleanups = testCleanups.splice(0).reverse()
  for (const cleanup of cleanups) await cleanup()
  vi.unstubAllEnvs()
  if (hadDshHome) process.env.DSH_HOME = previousDshHome
  else delete process.env.DSH_HOME
  await rm(dshHome, { force: true, maxRetries: 10, recursive: true, retryDelay: 20 })
})

async function settleTimed(work: Promise<unknown>): Promise<void> {
  if (!vi.isFakeTimers()) {
    await work
    return
  }
  let settled = false
  void work.then(() => { settled = true }, () => { settled = true })
  while (!settled) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        work.catch(() => undefined),
        new Promise<void>((resolve) => { timer = realSetTimeout(resolve, 1) }),
      ])
    } finally {
      realClearTimeout(timer)
    }
    if (!settled) await vi.advanceTimersByTimeAsync(200)
  }
  await work
}

function registerTestCleanup(test: TestContext, cleanup: () => Promise<void>): void {
  let done: Promise<void> | undefined
  const runOnce = () => {
    if (!done) done = cleanup()
    return done
  }
  testCleanups.push(runOnce)
  test.onTestFinished(runOnce)
}

async function host(
  test: TestContext,
  gatewayBase: string,
  models: readonly EnterpriseModelCapability[] = [],
  identity = signedIn(),
  autoDispose = true,
) {
  const ctx = new Context()
  if (autoDispose) registerTestCleanup(test, () => settleTimed(ctx.fiber.dispose()))
  ctx.provide('enterpriseConfig', { authBase: 'https://auth.intra.test', gatewayBase, clientKey: 'k-fixture', models })
  ctx.provide('enterpriseIdentity', identity)
  await ctx.plugin(LlmRuntime)
  return ctx
}

async function timedGateway(test: TestContext, identity = signedIn()) {
  const endpoint = 'https://gateway.intra.test/v1/models'
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    Response.json({ data: [{ id: 'model' }] }),
  )
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
  const ctx = await host(test, 'https://gateway.intra.test', [], identity, false)
  registerTestCleanup(test, async () => {
    await settleTimed(ctx.fiber.dispose())
    fetchSpy.mockRestore()
    vi.useRealTimers()
  })
  return { ctx, endpoint, fetchSpy }
}

const listing = (...ids: string[]) => Response.json({ data: ids.map(id => ({ id })) })
const modelIds = async (ctx: Context) => (await ctx.llm.listModels('intranet')).map(model => model.id)

/** Capture the mounted controller so an explicit refresh exercises the same owner as its timer. */
async function mountedCatalog(test: TestContext, settings: IntranetSync.IntranetSyncConfig = {}, identity = signedIn()) {
  const { ctx, fetchSpy } = await timedGateway(test, identity)
  fetchSpy.mockResolvedValueOnce(listing('A', 'B'))
  const { controller, dispose } = await mountWithController(ctx, { refreshIntervalMs: 60_000, ...settings })
  const updated = vi.fn()
  ctx.on('llm/models-updated', updated)
  return { ctx, fetchSpy, controller, updated, identity, dispose }
}

it('T16 publishes a removed model at the configured refresh interval', async (test) => {
  const { ctx, fetchSpy, updated } = await mountedCatalog(test)
  fetchSpy.mockResolvedValueOnce(listing('A'))
  await vi.advanceTimersByTimeAsync(59_999)
  expect(await modelIds(ctx)).toEqual(['A', 'B'])
  await vi.advanceTimersByTimeAsync(1)
  expect(await modelIds(ctx)).toEqual(['A'])
  expect(updated.mock.calls).toEqual([['intranet']])
})

it('T60 replaces the catalog and cache when model grants are revoked and added', async (test) => {
  const { ctx, fetchSpy, updated, controller } = await mountedCatalog(test)
  fetchSpy.mockResolvedValueOnce(listing('A', 'C'))
  expect(await controller.sync()).toEqual({ status: 'ok', modelCount: 2 })
  expect(await modelIds(ctx)).toEqual(['A', 'C'])
  expect(updated.mock.calls).toEqual([['intranet']])
  await expect.poll(() => new UserModelCache().read('usr_fixture')).toEqual([{ id: 'A', inputModalities: ['text'] }, { id: 'C', inputModalities: ['text'] }])

  updated.mockClear()
  fetchSpy.mockResolvedValueOnce(listing('D'))
  expect(await ctx.intranetModels.refresh(new AbortController().signal)).toEqual({ modelCount: 1 })
  expect(await modelIds(ctx)).toEqual(['D'])
  expect(updated.mock.calls).toEqual([['intranet']])
  await expect.poll(() => new UserModelCache().read('usr_fixture')).toEqual([{ id: 'D', inputModalities: ['text'] }])
})

it('T61 mounts IntranetModels as a Cordis plugin and removes it with the sync plugin fiber', async (test) => {
  const server = await gateway(test)
  server.listing = { data: [{ id: 'A' }] }
  const ctx = await host(test, server.baseUrl)
  const fiber = await ctx.plugin(IntranetSync, {})
  expect(ctx.get('intranetModels')).toBeInstanceOf(IntranetSync.IntranetModels)
  await fiber.dispose()
  expect(ctx.get('intranetModels')).toBeUndefined()
})

it('T17 keeps quiet when two listings describe the same effective capabilities', async (test) => {
  const { ctx, fetchSpy, updated } = await mountedCatalog(test)
  fetchSpy.mockResolvedValueOnce(Response.json({ data: [
    { id: 'A', displayName: 'A', contextLength: 131072, maxOutputTokens: 16384, capabilities: { reasoning: false, image: false } },
    { id: 'B' },
  ] }))
  await vi.advanceTimersByTimeAsync(60_000)
  expect(await modelIds(ctx)).toEqual(['A', 'B'])
  expect(updated).not.toHaveBeenCalled()
})

it.for([
  { field: 'display name', change: { displayName: 'New name' }, info: { name: 'New name' } },
  { field: 'context', change: { contextLength: 65536 }, info: { context: { contextWindow: 65536 } } },
  { field: 'output', change: { maxOutputTokens: 2048 }, info: { defaultMaxTokens: 2048 } },
  { field: 'image input', change: { capabilities: { image: true } }, info: { inputModalities: ['text', 'image'] } },
  { field: 'image modalities', change: { input_modalities: ['text', 'image'] }, info: { inputModalities: ['text', 'image'] } },
  { field: 'description', change: { description: 'Updated description' }, info: { description: 'Updated description' } },
  { field: 'reasoning', change: { capabilities: { reasoning: true } }, info: { reasoning: { efforts: expect.any(Array) as unknown[] } } },
])('T17 publishes a changed $field for an existing model', async ({ change, info }, test) => {
  const { ctx, fetchSpy, updated } = await mountedCatalog(test)
  fetchSpy.mockResolvedValueOnce(Response.json({ data: [{ id: 'A', ...change }, { id: 'B' }] }))
  await vi.advanceTimersByTimeAsync(60_000)
  expect(await ctx.llm.resolveModelInfo('intranet', 'A')).toMatchObject(info)
  expect(updated.mock.calls).toEqual([['intranet']])
})

it('T18 retains the last listing on timeout, logs safe facts and schedules the first probe', async (test) => {
  const { ctx, fetchSpy, updated } = await mountedCatalog(test)
  const warn = vi.spyOn(ctx.logger, 'warn')
  const deadline = new AbortController()
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
  test.onTestFinished(() => { warn.mockRestore(); timeout.mockRestore() })
  fetchSpy.mockImplementationOnce((_input, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => { reject(new Error('private fixture response')) }, { once: true })
  })).mockResolvedValueOnce(listing('recovered'))
  await vi.advanceTimersByTimeAsync(60_000)
  expect(timeout).toHaveBeenCalledWith(10_000)
  deadline.abort()
  await vi.advanceTimersByTimeAsync(0)
  expect(await modelIds(ctx)).toEqual(['A', 'B'])
  expect(updated).not.toHaveBeenCalled()
  expect(warn).toHaveBeenCalledTimes(1)
  expect(warn.mock.calls.flat().join(' ')).toContain('INTRANET_DISCOVERY_TIMEOUT')
  expect(JSON.stringify(warn.mock.calls)).not.toMatch(/fixture-access|k-fixture|gateway\.intra\.test|private fixture/)
  await vi.advanceTimersByTimeAsync(4999)
  expect(fetchSpy).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(await modelIds(ctx)).toEqual(['recovered'])
})

it('T19 waits a full interval after a slow fetch settles and never overlaps it', async (test) => {
  const { fetchSpy } = await mountedCatalog(test)
  const response = Promise.withResolvers<Response>()
  fetchSpy.mockReturnValueOnce(response.promise)
  await vi.advanceTimersByTimeAsync(121_000)
  const whilePending = fetchSpy.mock.calls.length
  response.resolve(listing('A', 'B'))
  await vi.advanceTimersByTimeAsync(59_999)
  expect(whilePending).toBe(2)
  expect(fetchSpy).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(fetchSpy).toHaveBeenCalledTimes(3)
})

it('T20 shares the timer request with two explicit refreshes and publishes once', async (test) => {
  const { ctx, fetchSpy, controller, updated } = await mountedCatalog(test)
  const response = Promise.withResolvers<Response>()
  fetchSpy.mockReturnValueOnce(response.promise)
  await vi.advanceTimersByTimeAsync(60_000)
  const first = controller.sync()
  const second = controller.sync()
  response.resolve(listing('A', 'C'))
  expect(await first).toEqual({ status: 'ok', modelCount: 2 })
  expect(second).toBe(first)
  expect(await modelIds(ctx)).toEqual(['A', 'C'])
  expect(fetchSpy).toHaveBeenCalledTimes(2)
  expect(updated.mock.calls).toEqual([['intranet']])
})

function gatewayFailure(status: number, code: string): Response {
  return Response.json({ error: { code, message: 'private fixture response' } }, { status })
}

it('T21 adopts the successful recovery GET and returns to the normal interval', async (test) => {
  const { ctx, fetchSpy, updated } = await mountedCatalog(test)
  fetchSpy.mockRejectedValueOnce(new TypeError('fixture network failure'))
    .mockResolvedValueOnce(listing('A', 'B', 'C')).mockResolvedValueOnce(listing('C'))
  await vi.advanceTimersByTimeAsync(60_000)
  expect(await modelIds(ctx)).toEqual(['A', 'B'])
  await vi.advanceTimersByTimeAsync(5000)
  expect(await modelIds(ctx)).toEqual(['A', 'B', 'C'])
  expect(updated.mock.calls).toEqual([['intranet']])
  await vi.advanceTimersByTimeAsync(59_999)
  expect(fetchSpy).toHaveBeenCalledTimes(3)
  await vi.advanceTimersByTimeAsync(1)
  expect(await modelIds(ctx)).toEqual(['C'])
  expect(fetchSpy.mock.calls.map(([url, init]) => [url, init?.method])).toEqual(
    Array(4).fill(['https://gateway.intra.test/v1/models', 'GET']),
  )
})

it.for([
  { cap: 'probe maximum', initial: 120_000, maximum: 300_000, delays: [120_000, 240_000, 300_000, 300_000] },
  { cap: 'refresh interval', initial: 500_000, maximum: 3_600_000, delays: [500_000, 1_000_000, 1_800_000, 1_800_000] },
])('T22 doubles successive waits up to the $cap and resets after recovery', async ({ initial, maximum, delays }, test) => {
  const refreshIntervalMs = 1_800_000
  const { fetchSpy } = await mountedCatalog(test, { refreshIntervalMs, probeInitialBackoffMs: initial, probeMaxBackoffMs: maximum })
  fetchSpy.mockImplementation(async () => gatewayFailure(503, 'service_unavailable'))
  await vi.advanceTimersByTimeAsync(refreshIntervalMs)
  let count = 2
  for (const delay of delays) {
    await vi.advanceTimersByTimeAsync(delay - 1)
    expect(fetchSpy).toHaveBeenCalledTimes(count)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchSpy).toHaveBeenCalledTimes(++count)
  }
  fetchSpy.mockResolvedValueOnce(listing('recovered'))
  await vi.advanceTimersByTimeAsync(Math.min(maximum, refreshIntervalMs))
  await vi.advanceTimersByTimeAsync(refreshIntervalMs + initial - 1)
  expect(fetchSpy).toHaveBeenCalledTimes(count + 2)
  await vi.advanceTimersByTimeAsync(1)
  expect(fetchSpy).toHaveBeenCalledTimes(count + 3)
})

it.for(['token_expired', 'unauthorized'] as const)('T23 renews %s once within the probe and resumes normal scheduling', async (code, test) => {
  const { ctx, fetchSpy, identity, updated } = await mountedCatalog(test)
  identity.invalidateAccessToken.mockImplementation(async () => { identity.accessToken.mockResolvedValue('fixture-renewed') })
  fetchSpy.mockResolvedValueOnce(gatewayFailure(503, 'service_unavailable'))
    .mockResolvedValueOnce(gatewayFailure(401, code)).mockResolvedValueOnce(listing('renewed'))
  await vi.advanceTimersByTimeAsync(65_000)
  expect(identity.invalidateAccessToken.mock.calls).toEqual([['fixture-access', code]])
  expect(fetchSpy.mock.calls.slice(2).map(([, init]) => new Headers(init?.headers).get('authorization')))
    .toEqual(['Bearer fixture-access', 'Bearer fixture-renewed'])
  expect(await modelIds(ctx)).toEqual(['renewed'])
  expect(updated.mock.calls).toEqual([['intranet']])
  await vi.advanceTimersByTimeAsync(59_999)
  expect(fetchSpy).toHaveBeenCalledTimes(4)
  await vi.advanceTimersByTimeAsync(1)
  expect(fetchSpy).toHaveBeenCalledTimes(5)
})

it('T23 respects sign-out from the identity service when the refresh grant expires', async (test) => {
  const { ctx, fetchSpy, identity, updated, controller } = await mountedCatalog(test)
  identity.invalidateAccessToken.mockImplementation(async () => {
    identity.profile = undefined
    ctx.emit('enterprise-identity/signed-out', 'expired')
  })
  fetchSpy.mockResolvedValueOnce(gatewayFailure(503, 'service_unavailable')).mockResolvedValueOnce(gatewayFailure(401, 'token_expired'))
  await vi.advanceTimersByTimeAsync(65_000)
  expect(identity.invalidateAccessToken.mock.calls).toEqual([['fixture-access', 'token_expired']])
  expect(await controller.sync()).toEqual({ status: 'signed-out' })
  expect(controller.catalogStatus()).toBe('signed-out')
  expect(await modelIds(ctx)).toEqual([])
  expect(updated.mock.calls).toEqual([['intranet']])
  await vi.advanceTimersByTimeAsync(120_000)
  expect(fetchSpy).toHaveBeenCalledTimes(3)
})

it('T23 stops after client_key_invalid and reports the configuration error to the Host once', async (test) => {
  const { ctx, fetchSpy, controller, identity, updated } = await mountedCatalog(test)
  expect(controller.catalogStatus()).toBe('ok')
  updated.mockImplementation(() => controller.catalogStatus())
  const warn = vi.spyOn(ctx.logger, 'warn')
  test.onTestFinished(() => { warn.mockRestore() })
  const failure = Promise.withResolvers<Response>()
  fetchSpy.mockResolvedValueOnce(gatewayFailure(503, 'service_unavailable')).mockReturnValueOnce(failure.promise)
  await vi.advanceTimersByTimeAsync(65_000)
  warn.mockClear()
  const pending = controller.sync()
  failure.resolve(gatewayFailure(401, 'client_key_invalid'))
  expect(await pending).toEqual({ status: 'invalid-client-config' })
  expect(identity.invalidateAccessToken).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(180_000)
  expect(await controller.sync()).toEqual({ status: 'invalid-client-config' })
  expect(fetchSpy).toHaveBeenCalledTimes(3)
  expect(updated.mock.calls).toEqual([['intranet']])
  expect(updated.mock.results[0]?.value).toBe('invalid-client-config')
  expect(warn).toHaveBeenCalledTimes(1)
  expect(warn.mock.calls.flat().join(' ')).toMatch(/contact.*administrator/i)
  expect(JSON.stringify(warn.mock.calls)).not.toMatch(/fixture-access|k-fixture|gateway\.intra\.test|private fixture/)
})

it('T24 successive failed timer and manual fetches leave a single probe scheduled from settlement', async (test) => {
  const { ctx, fetchSpy, controller, updated } = await mountedCatalog(test, { probeMaxBackoffMs: 5000 })
  fetchSpy.mockImplementation(async () => gatewayFailure(503, 'service_unavailable'))
  await vi.advanceTimersByTimeAsync(60_000)
  for (let i = 0; i < 2; i++) {
    await vi.advanceTimersByTimeAsync(1000)
    expect(await controller.sync()).toEqual({ status: 'unavailable' })
  }
  expect(updated).not.toHaveBeenCalled()
  expect(await modelIds(ctx)).toEqual(['A', 'B'])
  fetchSpy.mockResolvedValueOnce(listing('after-manual'))
  await vi.advanceTimersByTimeAsync(4999)
  expect(fetchSpy).toHaveBeenCalledTimes(4)
  await vi.advanceTimersByTimeAsync(1)
  expect(fetchSpy).toHaveBeenCalledTimes(5)
  expect(await modelIds(ctx)).toEqual(['after-manual'])
  expect(updated.mock.calls).toEqual([['intranet']])
})

it('T25 drops a successful probe settling during sign-out and stops both schedules', async (test) => {
  const { ctx, fetchSpy, controller, identity, updated } = await mountedCatalog(test)
  const response = Promise.withResolvers<Response>()
  fetchSpy.mockResolvedValueOnce(gatewayFailure(503, 'service_unavailable')).mockReturnValueOnce(response.promise)
  await vi.advanceTimersByTimeAsync(65_000)
  const pending = controller.sync()
  const signal = fetchSpy.mock.calls.at(-1)?.[1]?.signal
  response.resolve(listing('late'))
  identity.profile = undefined
  ctx.emit('enterprise-identity/signed-out', 'user')
  expect(await pending).toEqual({ status: 'superseded' })
  expect(signal?.aborted).toBe(true)
  expect(await modelIds(ctx)).toEqual([])
  expect(updated.mock.calls).toEqual([['intranet']])
  await vi.advanceTimersByTimeAsync(180_000)
  expect(fetchSpy).toHaveBeenCalledTimes(3)
})

it.for([['A', 'B'], []] as string[][])('T6 publishes the first successful startup listing, including an empty grant (%j)', async (ids, test) => {
  const { ctx, fetchSpy } = await timedGateway(test)
  fetchSpy.mockResolvedValueOnce(listing(...ids))
  const published: Promise<string[]>[] = []
  ctx.on('llm/models-updated', (provider) => {
    expect(provider).toBe('intranet')
    published.push(modelIds(ctx))
  })
  await mountWithController(ctx, {})
  expect(fetchSpy).toHaveBeenCalledTimes(1)
  expect(await Promise.all(published)).toEqual([ids])
  expect(await modelIds(ctx)).toEqual(ids)
})

it('T7 exposes an empty registered route while signed out without requesting a token', async (test) => {
  const identity = signedIn()
  identity.profile = undefined
  const { ctx, fetchSpy } = await timedGateway(test, identity)
  await ctx.plugin(IntranetSync, { refreshIntervalMs: 60_000 })
  expect(ctx.llm.listProviders().map(provider => provider.id)).toContain('intranet')
  await expect(modelIds(ctx)).resolves.toEqual([])
  await vi.advanceTimersByTimeAsync(120_000)
  expect(fetchSpy).not.toHaveBeenCalled()
  expect(identity.accessToken).not.toHaveBeenCalled()
})

it('T8 withdraws the catalog on sign-out and cancels its scheduled refresh', async (test) => {
  const identity = signedIn()
  const { ctx, fetchSpy } = await timedGateway(test, identity)
  fetchSpy.mockResolvedValueOnce(listing('A', 'B'))
  await mountWithController(ctx, { refreshIntervalMs: 60_000 })
  expect(await modelIds(ctx)).toEqual(['A', 'B'])
  const updated = vi.fn()
  ctx.on('llm/models-updated', updated)
  identity.profile = undefined
  ctx.emit('enterprise-identity/signed-out', 'user')
  expect(updated.mock.calls).toEqual([['intranet']])
  await expect(modelIds(ctx)).resolves.toEqual([])
  await vi.advanceTimersByTimeAsync(120_000)
  expect(fetchSpy).toHaveBeenCalledTimes(1)
  expect(identity.accessToken).toHaveBeenCalledTimes(1)
})

it('T9 coalesces duplicate sign-in events during and after the first listing', async (test) => {
  const identity = signedIn()
  const profile = identity.profile!
  identity.profile = undefined
  const { ctx, fetchSpy } = await timedGateway(test, identity)
  await ctx.plugin(IntranetSync, {})
  const response = Promise.withResolvers<Response>()
  fetchSpy.mockReturnValueOnce(response.promise)
  const updated = vi.fn()
  ctx.on('llm/models-updated', updated)
  identity.profile = profile
  const signIn = () => ctx.parallel('enterprise-identity/signed-in', profile)
  const pending = Promise.all([signIn(), signIn()])
  await vi.advanceTimersByTimeAsync(0)
  const requests = fetchSpy.mock.calls.length
  response.resolve(listing('B'))
  await pending
  await signIn()
  expect(requests).toBe(1)
  expect(fetchSpy).toHaveBeenCalledTimes(1)
  expect(updated.mock.calls).toEqual([['intranet']])
  expect(await modelIds(ctx)).toEqual(['B'])
})

it.for([false, true])('T10 discards a late startup response across sign-out (same user signs in again: %s)', async (again, test) => {
  const identity = signedIn()
  const profile = identity.profile!
  const { ctx, fetchSpy } = await timedGateway(test, identity)
  const stale = Promise.withResolvers<Response>()
  const fetchStarted = Promise.withResolvers<undefined>()
  fetchSpy.mockImplementationOnce(() => {
    fetchStarted.resolve(undefined)
    return stale.promise
  }).mockResolvedValueOnce(listing('new'))
  const updated = vi.fn()
  ctx.on('llm/models-updated', updated)
  const boot = ctx.plugin(IntranetSync, {})
  await fetchStarted.promise
  const initialSignal = fetchSpy.mock.calls[0]?.[1]?.signal
  identity.profile = undefined
  ctx.emit('enterprise-identity/signed-out', 'user')
  const abortedAtLogout = initialSignal?.aborted
  if (again) identity.profile = profile
  const next = again ? ctx.parallel('enterprise-identity/signed-in', profile) : undefined
  stale.resolve(listing('stale'))
  await Promise.all([boot, next])
  expect(abortedAtLogout).toBe(true)
  expect(await modelIds(ctx)).toEqual(again ? ['new'] : [])
  expect(updated.mock.calls).toEqual(again ? [['intranet'], ['intranet']] : [['intranet']])
  expect(fetchSpy).toHaveBeenCalledTimes(again ? 2 : 1)
})

it('discovers from embedded configuration on activation and defaults to a 3-minute refresh', async (test) => {
  const { ctx, endpoint, fetchSpy } = await timedGateway(test)
  await mountWithController(ctx, {})
  expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(endpoint, expect.objectContaining({ method: 'GET' }))
  expect((await ctx.llm.listModels('intranet')).map(model => model.id)).toEqual(['model'])
  await vi.advanceTimersByTimeAsync(179_999)
  expect(fetchSpy).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(fetchSpy).toHaveBeenCalledTimes(2)
})

it('refreshes at 60000 ms and adopts the new list', async (test) => {
  const { ctx, fetchSpy } = await timedGateway(test)
  await mountWithController(ctx, { refreshIntervalMs: 60_000 })
  fetchSpy.mockResolvedValueOnce(Response.json({ data: [{ id: 'next-model' }] }))
  await vi.advanceTimersByTimeAsync(59_999)
  expect(fetchSpy).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(fetchSpy).toHaveBeenCalledTimes(2)
  expect((await ctx.llm.listModels('intranet')).map(model => model.id)).toEqual(['next-model'])
})

for (const { field, config } of [
  { field: 'fallbackModels', config: { fallbackModels: ['deepseek-r1', 'deepseek-v3'] } },
  { field: 'baseUrl', config: { baseUrl: 'https://legacy.intra.test' } },
  { field: 'apiKey', config: { apiKey: 'k-obsolete' } },
  { field: 'models', config: { models: [] } },
]) {
  it(`rejects the removed field ${field} before discovery`, async (test) => {
    const { ctx, fetchSpy } = await timedGateway(test)
    const input = { refreshIntervalMs: 60_000, ...config }
    expect(() => IntranetSync.Config(input)).toThrow(`unknown field "${field}"`)
    expect(IntranetSync.Config['~standard'].validate(input)).toMatchObject({
      issues: [{ message: expect.stringContaining(`unknown field "${field}"`) as string, path: [field] }],
    })
    await expect(ctx.plugin(IntranetSync, input)).rejects.toThrow(`(at ${field})`)
    expect(ctx.llm.listProviders()).toEqual([])
    expect(fetchSpy).not.toHaveBeenCalled()
  })
}

it('keeps one refresh timer after two reloads and clears it on unload', async (test) => {
  const { ctx, fetchSpy } = await timedGateway(test)
  const config = { refreshIntervalMs: 60_000 }
  let mounted = await mountWithController(ctx, config)
  for (let reload = 0; reload < 2; reload++) {
    await mounted.dispose()
    mounted = await mountWithController(ctx, config)
  }
  expect(fetchSpy).toHaveBeenCalledTimes(3)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(fetchSpy).toHaveBeenCalledTimes(4)
  await mounted.dispose()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(fetchSpy).toHaveBeenCalledTimes(4)
})

/** Consume the same durable block assembler the agent loop uses. */
async function generate(ctx: Context, options: Omit<GenerateOptions, 'provider' | 'model'> & { model?: string }): Promise<BlockAssembler> {
  const assembler = new BlockAssembler()
  for await (const chunk of ctx.llm.stream({ provider: 'intranet', model: 'model', ...options })) assembler.push(chunk)
  return assembler
}

it('streams a tool call and preserves the tool/result relationship on the next request', async (test) => {
  const server = await gateway(test)
  server.replies.push(toolReply)
  const ctx = await host(test, server.baseUrl)
  await mountWithController(ctx, {})
  const user = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Read sample.txt' }] })
  const tools = [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }]
  const first = await generate(ctx, { messages: [user], tools })
  expect(first.finish).toEqual({ kind: 'tool-calls' })
  const assistant = first.message({ provider: 'intranet', model: 'model', ...first.replayState === undefined ? {} : { replayState: first.replayState } })
  const call = assistant.content.find(block => block.type === 'tool-call')
  expect(call).toMatchObject({ name: 'read_file', arguments: '{"path":"sample.txt"}' })
  if (call?.type !== 'tool-call') throw new Error('missing tool call')
  const result = createToolResultMessage({ callId: call.id, content: [{ type: 'text', text: 'file content' }], isError: false })
  const second = await generate(ctx, { messages: [user, assistant, result], tools })
  expect(second.finish).toEqual({ kind: 'stop' })
  expect(second.blocks()).toEqual([{ type: 'text', text: 'done' }])
  expect(server.requests[1]?.body).toMatchObject({ tools: [{ type: 'function', function: { name: 'read_file' } }] })
  const messages: unknown = expect.arrayContaining([
    expect.objectContaining({ role: 'assistant', tool_calls: [expect.objectContaining({ id: call.id, function: { name: 'read_file', arguments: '{"path":"sample.txt"}' } })] }),
    expect.objectContaining({ role: 'tool', tool_call_id: call.id, content: 'file content' }),
  ])
  expect(server.requests[2]?.body).toMatchObject({ messages })
  expect(server.requests.every(request => request.authorization === 'Bearer fixture-access')).toBe(true)
  expect(await ctx.llm.resolveModelInfo('intranet', 'model')).toMatchObject({ context: { contextWindow: 8192 }, defaultMaxTokens: 1024, inputModalities: ['text'] })
})

it('keeps intranet inference direct with its client key when a desktop loopback bridge is online', async (test) => {
  const server = await gateway(test)
  let bridgeHits = 0
  const bridge = createHttpServer((request: IncomingMessage, response: ServerResponse) => {
    bridgeHits += 1
    request.resume()
    response.writeHead(500, { 'content-type': 'application/json' })
    response.end('{}')
  })
  test.onTestFinished(() => new Promise<void>((resolve, reject) => {
    bridge.close((error) => { if (error) reject(error); else resolve() })
    bridge.closeAllConnections()
  }))
  await new Promise<void>(resolve => bridge.listen(0, '127.0.0.1', resolve))
  const address = bridge.address()
  if (address === null || typeof address === 'string') throw new Error('bridge did not bind')
  vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_URL', `http://127.0.0.1:${String(address.port)}/local-llm-forward`)
  vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_TOKEN', 'bridge-token-test')

  const ctx = await host(test, server.baseUrl)
  await mountWithController(ctx, {})
  const result = await generate(ctx, { messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] })] })
  expect(result.finish).toEqual({ kind: 'stop' })
  expect(bridgeHits).toBe(0)
  expect(server.requests.map(request => request.path)).toEqual(['/v1/models', '/v1/chat/completions'])
  expect(server.requests[1]).toMatchObject({ authorization: 'Bearer fixture-access', clientKey: 'k-fixture' })
})

it('uses embedded capacity fallbacks while absent upstream modalities default to text', async (test) => {
  const server = await gateway(test)
  server.listing = { data: [{ id: 'model' }] }
  const ctx = await host(test, `${server.baseUrl}/v1/`, [{
    id: 'model', contextLength: 32768, maxOutputTokens: 2048,
    capabilities: { tools: true, image: true, reasoning: false },
  }])
  const mounted = await mountWithController(ctx, {})
  expect(await ctx.llm.resolveModelInfo('intranet', 'model')).toMatchObject({ context: { contextWindow: 32768 }, defaultMaxTokens: 2048, inputModalities: ['text'] })
  await mounted.dispose()
  expect(ctx.llm.listProviders()).toEqual([])
  await expect(ctx.llm.discoverModels(IntranetSync.name, { provider: 'intranet' })).rejects.toMatchObject({ code: 'NO_DISCOVERY' })
})

it('sends a declared image through the Host attachment service and retains discovered capacity', async (test) => {
  const server = await gateway(test)
  server.listing = { data: [{ id: 'model', context_window: 8192, max_tokens: 1024, description: ' Vision model ', input_modalities: ['text', 'image'] }] }
  const ctx = await host(test, server.baseUrl, [{
    id: 'model', contextLength: 32768,
    capabilities: { tools: true, image: true, reasoning: false },
  }])
  await mountWithController(ctx, {})
  const ref: ImageAttachmentRef = { attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`), mediaType: 'image/png', bytes: 1, width: 1, height: 1 }
  ctx.provide('attachments', {
    imageHostPath: () => undefined,
    readImageRequest: value => Promise.resolve({
      variantId: ImageVariantId(`sha256:${'b'.repeat(64)}`), attachment: value, data: Uint8Array.of(1),
      mediaType: 'image/png', bytes: 1, width: 1, height: 1, depth: 'uchar', space: 'srgb', hasAlpha: false,
    }),
  } satisfies Pick<AttachmentStore, 'imageHostPath' | 'readImageRequest'>)
  const result = await generate(ctx, { messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'image', attachment: ref }] })] })
  expect(result.finish).toEqual({ kind: 'stop' })
  const content: unknown = expect.arrayContaining([
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AQ==' } },
  ])
  expect(server.requests[1]?.body).toMatchObject({ messages: [expect.objectContaining({ content })] })
  expect(await ctx.llm.resolveModelInfo('intranet', 'model')).toMatchObject({ context: { contextWindow: 8192 }, defaultMaxTokens: 1024, inputModalities: ['text', 'image'], description: 'Vision model' })
})

it('reports HTTP failure facts and leaves the initial catalog empty after discovery fails', async (test) => {
  const server = await gateway(test)
  server.status = 401
  const probe = { baseURL: server.baseUrl, accessToken: 'fixture-access', clientKey: 'k-fixture', discoveryTimeoutMs: 3000 }
  await expect(probeIntranetModels(probe)).rejects.toMatchObject({ code: 'DISCOVERY_FAILED', failure: { status: 401 } })
  const ctx = await host(test, server.baseUrl)
  await mountWithController(ctx, {})
  expect((await ctx.llm.listModels('intranet')).map(model => model.id)).toEqual([])
  server.status = 200
  expect((await ctx.llm.discoverModels(IntranetSync.name, { provider: 'intranet' })).map(model => model.id)).toEqual(['model'])
  expect((await ctx.llm.listModels('intranet')).map(model => model.id)).toEqual([])
  await expect(ctx.llm.discoverModels(IntranetSync.name, { baseURL: 'http://other.invalid' })).rejects.toMatchObject({ code: 'INVALID_DISCOVERY' })
  await expect(ctx.llm.discoverModels(IntranetSync.name, { provider: 'other' })).rejects.toMatchObject({ code: 'INVALID_DISCOVERY' })
  await expect(ctx.llm.discoverModels(IntranetSync.name, { provider: 'intranet', api: 'anthropic-messages' })).rejects.toMatchObject({ code: 'INVALID_DISCOVERY' })
  await expect(ctx.llm.discoverModels(IntranetSync.name, { provider: 'intranet', apiKey: 'k-obsolete' })).rejects.toMatchObject({ code: 'INVALID_DISCOVERY' })
})

it('awaits cancellation of an active discovery before plugin disposal finishes', async (test) => {
  const server = await gateway(test)
  const ctx = await host(test, server.baseUrl)
  const mounted = await mountWithController(ctx, {})
  const requested = Promise.withResolvers<undefined>()
  const aborted = Promise.withResolvers<undefined>()
  const response = Promise.withResolvers<Response>()
  const realFetch = globalThis.fetch
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = input instanceof Request ? input.url : input.toString()
    if (url !== `${server.baseUrl}/v1/models`) return realFetch(input, init)
    init?.signal?.addEventListener('abort', () => { aborted.resolve(undefined) }, { once: true })
    requested.resolve(undefined)
    return response.promise
  })
  test.onTestFinished(() => { fetchSpy.mockRestore() })
  const pending = expect(ctx.llm.discoverModels(IntranetSync.name, { provider: 'intranet' }))
    .rejects.toMatchObject({ code: 'ABORTED' })
  await requested.promise
  let disposed = false
  const disposing = mounted.dispose().then(() => { disposed = true })
  await aborted.promise
  expect(disposed).toBe(false)
  response.reject(new Error('fixture cancellation complete'))
  await Promise.all([pending, disposing])
  expect(disposed).toBe(true)
})

it('distinguishes an empty listing and rejects invalid configuration before networking', async (test) => {
  const server = await gateway(test)
  server.listing = { data: [] }
  const probe = { accessToken: 'fixture-access', clientKey: 'k-fixture', discoveryTimeoutMs: 3000 }
  await expect(probeIntranetModels({ ...probe, baseURL: server.baseUrl })).resolves.toEqual([])
  for (const baseURL of ['ftp://host.invalid', 'https://user@host.invalid', 'https://host.invalid?query=fixture']) {
    await expect(probeIntranetModels({ ...probe, baseURL })).rejects.toMatchObject({ code: 'INVALID_CONFIG' })
  }
  expect(server.requests).toHaveLength(1)
})

it('classifies deadline and caller cancellation while the gateway request remains pending', async (test) => {
  const realFetch = globalThis.fetch
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    if ((input instanceof Request ? input.url : input.toString()) !== 'http://gateway.invalid/v1/models') return realFetch(input, init)
    const signal = init?.signal
    if (signal === null || signal === undefined) throw new Error('probe omitted cancellation')
    return new Promise((_resolve, reject) => {
      if (signal.aborted) reject(new Error('fixture request cancelled'))
      else signal.addEventListener('abort', () => { reject(new Error('fixture request cancelled')) }, { once: true })
    })
  })
  test.onTestFinished(() => { fetchSpy.mockRestore() })
  const probe = { baseURL: 'http://gateway.invalid', accessToken: 'fixture-access', clientKey: 'k-fixture', discoveryTimeoutMs: 10 }
  await expect(probeIntranetModels(probe)).rejects.toMatchObject({ code: 'INTRANET_DISCOVERY_TIMEOUT' })
  const controller = new AbortController()
  const pending = probeIntranetModels(probe, controller.signal)
  controller.abort()
  await expect(pending).rejects.toMatchObject({ code: 'ABORTED' })
})

it('normalizes HTTPS domain gateway bases while preserving the portless domain host', () => {
  // The `.jz` custom intranet TLD stays a plain host: no explicit port means the HTTPS default 443.
  const domainGateway = 'https://harness.jz'
  const domainGatewayV1 = 'https://harness.jz/v1'
  expect(gatewayBase(domainGateway)).toBe(domainGatewayV1)
  expect(gatewayBase('https://harness.jz/')).toBe(domainGatewayV1)
  expect(gatewayBase(domainGatewayV1)).toBe(domainGatewayV1)
  expect(gatewayBase('https://harness.jz/v1/')).toBe(domainGatewayV1)
  expect(gatewayBase('https://harness.jz:443')).toBe(domainGatewayV1)
  expect(gatewayBase('https://gw.intra.test:8443/v1')).toBe('https://gw.intra.test:8443/v1')
  expect(() => gatewayBase('not a url')).toThrow(/absolute HTTP\(S\) URL/)
})

it('classifies DNS resolution failures distinctly from refused connections and other transport failures', async (test) => {
  const transportFailure = (message: string, code?: string): TypeError => Object.assign(new TypeError('fetch failed'), {
    ...(code === undefined ? {} : { cause: Object.assign(new Error(message), { code }) }),
  })
  const dnsFetchFailure = (code: string): TypeError => Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error(`getaddrinfo ${code} gateway.invalid`), { code }),
  })
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
  test.onTestFinished(() => { fetchSpy.mockRestore() })
  const probe = { baseURL: 'https://gateway.invalid', accessToken: 'fixture-access', clientKey: 'k-fixture', discoveryTimeoutMs: 3000 }
  for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'EAI_NONAME', 'ERR_NAME_NOT_RESOLVED']) {
    fetchSpy.mockRejectedValueOnce(dnsFetchFailure(code))
    await expect(probeIntranetModels(probe)).rejects.toMatchObject({ code: 'INTRANET_DNS_RESOLUTION_FAILED' })
  }
  // A cause chain whose innermost cause names the getaddrinfo syscall without a code is DNS too.
  fetchSpy.mockRejectedValueOnce(Object.assign(new TypeError('fetch failed'), {
    cause: new Error('getaddrinfo failure without a structured code'),
  }))
  await expect(probeIntranetModels(probe)).rejects.toMatchObject({ code: 'INTRANET_DNS_RESOLUTION_FAILED' })
  // Refused connections and TLS failures keep their own classes and never report DNS.
  for (const [message, code] of [['connect ECONNREFUSED gateway.invalid:443', 'ECONNREFUSED'], ['connect ETIMEDOUT gateway.invalid:443', 'ETIMEDOUT'], ['unable to verify the first certificate', 'DEPTH_ZERO_SELF_SIGNED_CERT']] as const) {
    fetchSpy.mockRejectedValueOnce(transportFailure(message, code))
    await expect(probeIntranetModels(probe)).rejects.toMatchObject({ code: 'DISCOVERY_FAILED' })
  }
})

const domainAuth = 'https://harness.jz/auth'
const domainGateway = 'https://harness.jz'

it('keeps backoff and last-known-good cache fallback while the gateway name fails DNS resolution', async (test) => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(listing('A', 'B'))
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
  const ctx = await host(test, 'https://harness.jz', [], signedIn(), false)
  registerTestCleanup(test, async () => {
    await settleTimed(ctx.fiber.dispose())
    fetchSpy.mockRestore()
    vi.useRealTimers()
  })
  const { controller, dispose } = await mountWithController(ctx, {
    refreshIntervalMs: 60_000, probeInitialBackoffMs: 5_000, probeMaxBackoffMs: 20_000,
  })
  expect(controller.catalogStatus()).toBe('ok')
  expect(fetchSpy.mock.calls.map(([input]) => input as string)).toEqual(['https://harness.jz/v1/models'])

  const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
  test.onTestFinished(() => { warn.mockRestore() })
  const dnsFetchFailure = (code: string): TypeError => Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error(`getaddrinfo ${code} harness.jz`), { code }),
  })
  fetchSpy.mockRejectedValue(dnsFetchFailure('ENOTFOUND'))
  await vi.advanceTimersByTimeAsync(60_000)
  expect(controller.catalogStatus()).toBe('ok')
  expect(warn.mock.calls.flat().join(' ')).toContain('INTRANET_DNS_RESOLUTION_FAILED')
  // The doubled DNS backoff schedules the next probe: 5s, then 10s, then capped at 20s.
  await vi.advanceTimersByTimeAsync(4_999)
  expect(fetchSpy).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(fetchSpy).toHaveBeenCalledTimes(3)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(fetchSpy).toHaveBeenCalledTimes(4)
  await vi.advanceTimersByTimeAsync(20_000)
  expect(fetchSpy).toHaveBeenCalledTimes(5)
  await dispose()

  // A fresh boot on the same home falls back to the last-known-good cached catalog.
  const offlineIdentity = signedIn()
  const offline = new Context()
  registerTestCleanup(test, () => settleTimed(offline.fiber.dispose()))
  offline.provide('enterpriseConfig', { authBase: domainAuth, gatewayBase: domainGateway, clientKey: 'k-fixture', models: [] })
  offline.provide('enterpriseIdentity', offlineIdentity)
  await offline.plugin(LlmRuntime)
  fetchSpy.mockRejectedValueOnce(dnsFetchFailure('EAI_AGAIN')).mockRejectedValueOnce(dnsFetchFailure('EAI_AGAIN'))
  await mountWithController(offline, { refreshIntervalMs: 60_000, probeInitialBackoffMs: 5_000 })
  expect((await offline.llm.listModels('intranet')).map(model => model.id)).toEqual(['A', 'B'])
})

async function route(test: TestContext) {
  const server = await gateway(test)
  const identity = signedIn()
  const ctx = await host(test, server.baseUrl, [], identity)
  await mountWithController(ctx, {})
  const stream = (session = 'one') => generate(ctx, { messages: [], sessionId: session as NonNullable<GenerateOptions['sessionId']> })
  const discover = () => ctx.llm.discoverModels(IntranetSync.name, { provider: 'intranet' })
  const wire = () => server.requests.map(row => [row.path, row.authorization, row.clientKey])
  return { server, identity, ctx, stream, discover, wire }
}

const dual = (path: 'models' | 'chat/completions', token: string) => ['/v1/' + path, 'Bearer ' + token, 'k-fixture']

it('T11–12 sends both credentials on discovery and reads the current token for every inference', async (test) => {
  const { identity, stream, discover, wire } = await route(test)
  await stream()
  identity.accessToken.mockResolvedValue('rotated')
  await discover()
  await stream()
  expect(wire()).toEqual([dual('models', 'fixture-access'), dual('chat/completions', 'fixture-access'),
    dual('models', 'rotated'), dual('chat/completions', 'rotated')])
})

it.for(['models', 'chat/completions'] as const)('T13 refreshes and resends %s exactly once for a rejected user token', async (path, test) => {
  const { identity, server, stream, discover, wire } = await route(test)
  const errors = path === 'models' ? server.listingErrors : server.chatErrors
  errors.push({ status: 401, code: 'token_expired' }, { status: 401, code: 'unauthorized' })
  identity.invalidateAccessToken.mockImplementation(async () => { identity.accessToken.mockResolvedValue('replacement') })
  if (path === 'models') await expect(discover()).rejects.toMatchObject({ serverCode: 'unauthorized', failure: { status: 401 } })
  else expect((await stream()).finish).toMatchObject({ kind: 'error', failure: { code: 'AUTH', status: 401 } })
  expect(identity.invalidateAccessToken.mock.calls).toEqual([['fixture-access', 'token_expired']])
  expect(wire()).toEqual([dual('models', 'fixture-access'), dual(path, 'fixture-access'), dual(path, 'replacement')])
})

it.for(['unchanged', 'switch-user', 'signed-out', 'fresh'] as const)('T13 decides whether to resend after renewal (%s)', async (outcome, test) => {
  const { identity, server, stream, wire } = await route(test)
  server.chatErrors.push({ status: 401, code: 'unauthorized' })
  identity.invalidateAccessToken.mockImplementation(async () => {
    if (outcome !== 'unchanged') identity.accessToken.mockResolvedValue('replacement')
    if (outcome === 'switch-user' && identity.profile) identity.profile = { ...identity.profile, userId: 'usr_other' as typeof identity.profile.userId }
    if (outcome === 'signed-out') identity.profile = undefined
  })
  expect((await stream()).finish.kind).toBe(outcome === 'fresh' ? 'stop' : 'error')
  expect(identity.invalidateAccessToken.mock.calls).toEqual([['fixture-access', 'unauthorized']])
  expect(wire().slice(1)).toEqual([dual('chat/completions', 'fixture-access'), ...(outcome === 'fresh' ? [dual('chat/completions', 'replacement')] : [])])
})

it.for([{ status: 401, code: 'client_key_invalid' }, { status: 403, code: 'account_disabled' }, { status: 403, code: 'password_change_required' }])(
  'T13 handles $code without replaying the request', async ({ status, code }, test) => {
    const { server, identity, stream, wire } = await route(test)
    server.chatErrors.push({ status, code })
    expect((await stream()).finish.kind).toBe('error')
    expect(identity.invalidateAccessToken.mock.calls).toEqual(
      code === 'account_disabled' || code === 'password_change_required' ? [['fixture-access', code]] : [],
    )
    expect(wire().slice(1)).toEqual([dual('chat/completions', 'fixture-access')])
  },
)

it('T14–15 resolves both headers for a later attempt and two concurrent sessions', async (test) => {
  const { server, identity, stream, wire } = await route(test)
  server.chatErrors.push({ status: 503, code: 'service_unavailable' })
  expect((await stream()).finish.kind).toBe('error')
  identity.accessToken.mockResolvedValue('next')
  const calls = await Promise.all([stream('one'), stream('two')])
  expect(calls.map(call => call.finish.kind)).toEqual(['stop', 'stop'])
  expect(wire().slice(1)).toEqual([dual('chat/completions', 'fixture-access'), dual('chat/completions', 'next'), dual('chat/completions', 'next')])
  expect(identity.invalidateAccessToken).not.toHaveBeenCalled()
})

it('T15 renews parallel rejections with the token from each failed request', async (test) => {
  const { server, identity, stream, wire } = await route(test)
  identity.accessToken.mockResolvedValueOnce('first').mockResolvedValueOnce('second').mockResolvedValue('new')
  server.chatErrors.push({ status: 401, code: 'token_expired' }, { status: 401, code: 'token_expired' })
  const bothRejected = Promise.withResolvers<undefined>()
  identity.invalidateAccessToken.mockImplementation(async () => {
    if (identity.invalidateAccessToken.mock.calls.length === 2) bothRejected.resolve(undefined)
    await bothRejected.promise
  })
  const calls = await Promise.all([stream('one'), stream('two')])
  expect(calls.map(call => call.finish.kind)).toEqual(['stop', 'stop'])
  expect(identity.invalidateAccessToken.mock.calls.sort()).toEqual([['first', 'token_expired'], ['second', 'token_expired']])
  const attempts = wire().slice(1)
  expect(attempts.slice(0, 2).sort()).toEqual([dual('chat/completions', 'first'), dual('chat/completions', 'second')])
  expect(attempts.slice(2)).toEqual([dual('chat/completions', 'new'), dual('chat/completions', 'new')])
})

it('T13 checks the initiating account again after awaiting its replacement token', async (test) => {
  const { server, identity, stream, wire } = await route(test)
  const waiting = Promise.withResolvers<undefined>()
  const replacement = Promise.withResolvers<string>()
  identity.accessToken.mockResolvedValueOnce('first').mockImplementationOnce(() => {
    waiting.resolve(undefined)
    return replacement.promise
  })
  server.chatErrors.push({ status: 401, code: 'token_expired' })
  const pending = stream()
  await waiting.promise
  identity.profile = undefined
  replacement.resolve('other-account')
  const result = await pending
  expect(result.finish.kind).toBe('error')
  expect(wire().slice(1)).toEqual([dual('chat/completions', 'first')])
})

it.for(['models', 'chat/completions'] as const)('handles a new gateway 401 code on %s without exposing it', async (path, test) => {
  const { identity, server, discover, stream, wire } = await route(test)
  const errors = path === 'models' ? server.listingErrors : server.chatErrors
  errors.push({ status: 401, code: 'future-fixture-code' }, { status: 401, code: 'future-fixture-code' })
  identity.invalidateAccessToken.mockImplementation(async () => { identity.accessToken.mockResolvedValue('replacement') })
  if (path === 'models') await expect(discover()).rejects.toMatchObject({ failure: { status: 401, serverCode: 'unauthorized' } })
  else {
    const { finish } = await stream()
    expect(finish).toMatchObject({ kind: 'error', failure: { code: 'AUTH', status: 401, serverCode: 'unauthorized' } })
    expect(JSON.stringify(finish)).not.toContain('future-fixture-code')
    expect(JSON.stringify(finish)).not.toContain('private fixture detail')
  }
  expect(identity.invalidateAccessToken.mock.calls).toEqual([['fixture-access', 'unauthorized']])
  expect(wire().slice(1)).toEqual([dual(path, 'fixture-access'), dual(path, 'replacement')])
})

it.for(['early', 'after-text', 'after-tool'] as const)('handles a structured SSE auth error %s', async (when, test) => {
  const { server, identity, stream, wire } = await route(test)
  server.replies.push([...(when === 'early' ? [] : [when === 'after-tool' ? toolReply[0]! : textReply[0]!]),
    JSON.stringify({ error: { code: 'token_expired', message: 'private fixture detail' } }), '[DONE]'])
  identity.invalidateAccessToken.mockImplementation(async () => { identity.accessToken.mockResolvedValue('replacement') })
  const result = await stream()
  expect(result.finish.kind).toBe(when === 'early' ? 'stop' : 'error')
  expect(identity.invalidateAccessToken.mock.calls).toEqual(when === 'early' ? [['fixture-access', 'token_expired']] : [])
  expect(wire().slice(1)).toEqual([dual('chat/completions', 'fixture-access'), ...(when === 'early' ? [dual('chat/completions', 'replacement')] : [])])
  expect(JSON.stringify(result.finish)).not.toContain('private fixture detail')
})

it('T36–39 merges capabilities field by field, keeps the first id and warns only about invalid fields', async (test) => {
  const server = await gateway(test)
  server.listing = { data: [
    { id: 'A', displayName: 'Gateway A', contextLength: 32768, maxOutputTokens: 512, capabilities: { image: false, reasoning: false } },
    { id: 'A', contextLength: 65536 }, { id: 'B' },
    { id: 'C', contextLength: -1, maxOutputTokens: 'bad', capabilities: { image: 'bad', reasoning: null } },
    { id: 'R1', capabilities: { reasoning: false } }, { id: 'think', capabilities: { reasoning: true, image: true } },
  ] }
  const identity = signedIn()
  const embedded = { displayName: 'Embedded', contextLength: 65536, maxOutputTokens: 4096, capabilities: { tools: true, image: true, reasoning: true } }
  const ctx = await host(test, server.baseUrl, ['A', 'C', 'hidden'].map(id => ({ ...embedded, id })), identity)
  const warn = vi.spyOn(ctx.logger, 'warn')
  test.onTestFinished(() => { warn.mockRestore() })
  await mountWithController(ctx, {})
  expect(identity.accessToken).toHaveBeenCalledTimes(1)
  expect((await ctx.llm.listModels('intranet')).map(m => m.id)).toEqual(['A', 'B', 'C', 'R1', 'think'])
  expect(identity.accessToken).toHaveBeenCalledTimes(1)
  const model = (id: string) => ctx.llm.resolveModelInfo('intranet', id)
  await expect(model('A')).resolves.toMatchObject({ name: 'Gateway A', context: { contextWindow: 32768 }, defaultMaxTokens: 512, inputModalities: ['text'] })
  expect((await model('A')).reasoning).toBeUndefined()
  expect((await model('R1')).reasoning).toBeUndefined()
  await expect(model('B')).resolves.toMatchObject({ name: 'B', context: { contextWindow: 131072 }, defaultMaxTokens: 16384, inputModalities: ['text'] })
  await expect(model('C')).resolves.toMatchObject({ name: 'Embedded', context: { contextWindow: 65536 }, defaultMaxTokens: 4096, inputModalities: ['text'] })
  expect((await model('C')).reasoning).toBeDefined()
  for (const field of ['contextLength', 'maxOutputTokens', 'image', 'reasoning']) {
    expect(warn.mock.calls.some(args => args.join(' ').includes('intranet.capability.invalid') && args.join(' ').includes(field))).toBe(true)
  }
  const found = await ctx.llm.discoverModels(IntranetSync.name, { provider: 'intranet' })
  expect(found).toContainEqual(expect.objectContaining({ id: 'think', reasoning: true, inputModalities: ['text', 'image'] }))
  identity.profile = undefined
  await expect(ctx.llm.listModels('intranet')).resolves.toEqual([])
})

it('normalizes discovery image capabilities, input modalities, and bounded descriptions', async (test) => {
  const server = await gateway(test)
  server.listing = { data: [
    { id: 'caps-true', capabilities: { image: true }, description: '  Caps description  ' },
    { id: 'caps-false', capabilities: { image: false }, input_modalities: ['text', 'image'], description: '   ' },
    { id: 'snake', input_modalities: ['text', 'image'], description: 42 },
    { id: 'camel', inputModalities: ['image'] },
    { id: 'plain' },
    { id: 'invalid-cap', capabilities: { image: 'yes' }, description: 'x'.repeat(600) },
    null,
    'ignored',
    { id: 123 },
  ] }
  const onInvalidCapability = vi.fn()
  const models = await probeIntranetModels({
    baseURL: server.baseUrl, accessToken: 'fixture-access', clientKey: 'k-fixture',
    discoveryTimeoutMs: 3000, onInvalidCapability,
  })
  expect(models).toEqual([
    { id: 'caps-true', inputModalities: ['text', 'image'], description: 'Caps description' },
    { id: 'caps-false', inputModalities: ['text'] },
    { id: 'snake', inputModalities: ['text', 'image'] },
    { id: 'camel', inputModalities: ['text', 'image'] },
    { id: 'plain', inputModalities: ['text'] },
    { id: 'invalid-cap', inputModalities: ['text'], description: 'x'.repeat(500) },
  ])
  expect(onInvalidCapability).toHaveBeenCalledWith('invalid-cap', 'image')
})

it('parses enriched models-map listings with stable key and id alignment', async (test) => {
  const server = await gateway(test)
  server.listing = { models: {
    alias: { id: 'canonical', description: 'Alias description', input_modalities: ['text', 'image'] },
    primitive: 'ignored',
    '': { id: 'fallback', description: 'Fallback description' },
  } }
  const models = await probeIntranetModels({
    baseURL: server.baseUrl, accessToken: 'fixture-access', clientKey: 'k-fixture',
    discoveryTimeoutMs: 3000,
  })
  expect(models).toEqual([
    { id: 'alias', inputModalities: ['text', 'image'], description: 'Alias description' },
    { id: 'fallback', inputModalities: ['text'], description: 'Fallback description' },
  ])
})

it('republishes and rewrites the cache when only model metadata changes', async (test) => {
  const { ctx, fetchSpy, controller, updated } = await mountedCatalog(test)
  fetchSpy.mockResolvedValueOnce(Response.json({ data: [
    { id: 'A', description: 'Old description', input_modalities: ['text', 'image'] },
    { id: 'B' },
  ] }))
  expect(await controller.sync()).toEqual({ status: 'ok', modelCount: 2 })
  expect(updated.mock.calls).toEqual([['intranet']])
  expect(await ctx.llm.resolveModelInfo('intranet', 'A')).toMatchObject({
    inputModalities: ['text', 'image'], description: 'Old description',
  })
  expect((await ctx.llm.listModels('intranet')).find(model => model.id === 'A')).toMatchObject({
    inputModalities: ['text', 'image'], description: 'Old description',
  })
  await expect.poll(() => new UserModelCache().read('usr_fixture')).toMatchObject([
    { id: 'A', inputModalities: ['text', 'image'], description: 'Old description' },
    { id: 'B', inputModalities: ['text'] },
  ])

  updated.mockClear()
  fetchSpy.mockResolvedValueOnce(Response.json({ data: [
    { id: 'A', description: 'New description', input_modalities: ['text', 'image'] },
    { id: 'B' },
  ] }))
  expect(await controller.sync()).toEqual({ status: 'ok', modelCount: 2 })
  expect(updated.mock.calls).toEqual([['intranet']])
  expect(await ctx.llm.resolveModelInfo('intranet', 'A')).toMatchObject({ description: 'New description' })
  expect((await ctx.llm.listModels('intranet')).find(model => model.id === 'A')).toMatchObject({ description: 'New description' })

  updated.mockClear()
  fetchSpy.mockResolvedValueOnce(listing('A', 'B'))
  expect(await controller.sync()).toEqual({ status: 'ok', modelCount: 2 })
  expect(updated.mock.calls).toEqual([['intranet']])
  expect(await ctx.llm.resolveModelInfo('intranet', 'A')).toMatchObject({ inputModalities: ['text'] })
  expect(await ctx.llm.resolveModelInfo('intranet', 'A')).not.toHaveProperty('description')
  await expect.poll(() => new UserModelCache().read('usr_fixture')).toEqual([
    { id: 'A', inputModalities: ['text'] },
    { id: 'B', inputModalities: ['text'] },
  ])
})

it.for(['signed-out', 'expired', 'disabled'] as const)('maps explicit discovery identity %s to an authentication failure', async (reason, test) => {
  const { server, identity, discover } = await route(test)
  identity.accessToken.mockRejectedValue(new EnterpriseIdentityError(reason))
  await expect(discover()).rejects.toMatchObject({ code: reason === 'signed-out' ? 'MISSING_CREDENTIAL' : 'INVALID_CREDENTIAL' })
  expect(server.requests).toHaveLength(1)
})

async function catalogWithModels(test: TestContext, ids: readonly string[], refreshIntervalMs = 60_000) {
  const server = await gateway(test)
  server.listing = { data: ids.map(id => ({ id })) }
  const identity = signedIn()
  const ctx = await host(test, server.baseUrl, [], identity)
  await mountWithController(ctx, { refreshIntervalMs })
  const updated = vi.fn()
  ctx.on('llm/models-updated', updated)
  return { server, identity, ctx, updated }
}

function holdRefreshFetch(test: TestContext, baseUrl: string) {
  const realFetch = globalThis.fetch
  const started = Promise.withResolvers<undefined>()
  const response = Promise.withResolvers<Response>()
  let calls = 0
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = input instanceof Request ? input.url : input.toString()
    if (url !== `${baseUrl}/v1/models`) return realFetch(input, init)
    calls += 1
    started.resolve(undefined)
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    signal?.addEventListener('abort', () => { response.reject(new Error('aborted')) }, { once: true })
    return response.promise
  })
  test.onTestFinished(() => { fetchSpy.mockRestore() })
  return { started: started.promise, response, get calls() { return calls } }
}

type TestGateway = Awaited<ReturnType<typeof gateway>>

function nextModelUpdate(ctx: Context): Promise<void> {
  const refreshed = Promise.withResolvers<undefined>()
  ctx.on('llm/models-updated', () => { refreshed.resolve(undefined) })
  return refreshed.promise
}

async function settleHeldRefresh(
  ctx: Context,
  held: ReturnType<typeof holdRefreshFetch>,
  updated: ReturnType<typeof vi.fn>,
) {
  await held.started
  expect(held.calls).toBe(1)
  const refreshed = nextModelUpdate(ctx)
  held.response.resolve(listing('B'))
  await refreshed
  expect(held.calls).toBe(1)
  expect(updated.mock.calls).toEqual([['intranet']])
  await expect(modelIds(ctx)).resolves.toEqual(['B'])
}

it.for([
  {
    kind: 'http',
    setup: (server: TestGateway) => { server.chatErrors.push({ status: 403, code: 'model_not_permitted' }) },
  },
  {
    kind: 'sse',
    setup: (server: TestGateway) => {
      server.replies.push([
        JSON.stringify({ error: { code: 'model_not_permitted', message: 'private detail' } }),
        '[DONE]',
      ])
    },
  },
])('T26 immediately re-fetches and drops the rejected model on 403 model_not_permitted ($kind)', async ({ setup }, test) => {
  const { server, ctx, updated } = await catalogWithModels(test, ['A', 'B'])
  const refreshed = nextModelUpdate(ctx)
  server.listing = { data: [{ id: 'B' }] }
  setup(server)

  const result = await generate(ctx, { model: 'A', messages: [] })
  expect(result.finish).toMatchObject({
    kind: 'error',
    failure: { code: 'MODEL_NOT_FOUND', status: 403, serverCode: 'model_not_permitted' },
  })
  await refreshed
  expect(updated.mock.calls).toEqual([['intranet']])
  await expect(modelIds(ctx)).resolves.toEqual(['B'])
  expect(server.requests.map(request => request.path)).toEqual([
    '/v1/models',
    '/v1/chat/completions',
    '/v1/models',
  ])
})

it('T27 immediately re-fetches on 404 model_not_found including through prepareCall', async (test) => {
  const { server, ctx, updated } = await catalogWithModels(test, ['A', 'B'])
  const refreshed = nextModelUpdate(ctx)
  server.listing = { data: [{ id: 'B' }] }
  server.chatErrors.push({ status: 404, code: 'model_not_found' })

  const prepared = await ctx.llm.prepareCall({ provider: 'intranet', model: 'A' })
  const assembler = new BlockAssembler()
  for await (const chunk of prepared.stream({ ...prepared.config, messages: [] })) assembler.push(chunk)
  expect(assembler.finish).toMatchObject({
    kind: 'error',
    failure: { code: 'MODEL_NOT_FOUND', status: 404, serverCode: 'model_not_found' },
  })
  await refreshed
  expect(updated.mock.calls).toEqual([['intranet']])
  await expect(modelIds(ctx)).resolves.toEqual(['B'])
})

it('T28 does not re-fetch on 5xx, timeout or non-model 403 responses', async (test) => {
  const { server, identity, ctx, updated } = await catalogWithModels(test, ['A', 'B'], 1_800_000)
  server.chatErrors.push(
    { status: 502, code: 'upstream_error' },
    { status: 408, code: 'timeout' },
    { status: 403, code: 'account_disabled' },
  )

  const badGateway = await generate(ctx, { model: 'A', messages: [] })
  expect(badGateway.finish).toMatchObject({
    kind: 'error',
    failure: { code: 'SERVER', status: 502, serverCode: 'upstream_error' },
  })

  const timedOutHttp = await generate(ctx, { model: 'A', messages: [] })
  expect(timedOutHttp.finish).toMatchObject({ kind: 'error', failure: { code: 'TIMEOUT', status: 408 } })

  const disabled = await generate(ctx, { model: 'A', messages: [] })
  expect(disabled.finish).toMatchObject({
    kind: 'error',
    failure: { code: 'AUTH', status: 403, serverCode: 'account_disabled' },
  })
  expect(identity.invalidateAccessToken.mock.calls).toEqual([['fixture-access', 'account_disabled']])

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const realFetch = globalThis.fetch
  const requested = Promise.withResolvers<undefined>()
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = input instanceof Request ? input.url : input.toString()
    if (url !== `${server.baseUrl}/v1/chat/completions`) return realFetch(input, init)
    requested.resolve(undefined)
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    return new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener('abort', () => { reject(new Error('fixture idle timeout')) }, { once: true })
    })
  })
  test.onTestFinished(() => {
    fetchSpy.mockRestore()
    vi.useRealTimers()
  })
  const pendingTimeout = generate(ctx, { model: 'A', messages: [] })
  await requested.promise
  await vi.advanceTimersByTimeAsync(300_000)
  const idleTimedOut = await pendingTimeout
  expect(idleTimedOut.finish).toMatchObject({ kind: 'error', failure: { code: 'TIMEOUT' } })
  vi.useRealTimers()
  fetchSpy.mockRestore()

  await new Promise(resolve => setTimeout(resolve, 20))
  expect(updated).not.toHaveBeenCalled()
  await expect(modelIds(ctx)).resolves.toEqual(['A', 'B'])
  expect(server.requests.filter(request => request.path === '/v1/models')).toHaveLength(1)
})

it('T29 reuses the pending rejection re-fetch when the same model is rejected again mid-flight', async (test) => {
  const { server, ctx, updated } = await catalogWithModels(test, ['A', 'B'])
  const held = holdRefreshFetch(test, server.baseUrl)
  server.chatErrors.push(
    { status: 403, code: 'model_not_permitted' },
    { status: 403, code: 'model_not_permitted' },
  )

  const first = await generate(ctx, { model: 'A', messages: [] })
  expect(first.finish).toMatchObject({
    kind: 'error',
    failure: { code: 'MODEL_NOT_FOUND', status: 403, serverCode: 'model_not_permitted' },
  })
  await held.started
  expect(held.calls).toBe(1)

  const second = await generate(ctx, { model: 'A', messages: [] })
  expect(second.finish).toMatchObject({
    kind: 'error',
    failure: { code: 'MODEL_NOT_FOUND', status: 403, serverCode: 'model_not_permitted' },
  })
  await settleHeldRefresh(ctx, held, updated)
})

it('T30 triggers a single GET /v1/models when two concurrent sessions are rejected with 403', async (test) => {
  const { server, ctx, updated } = await catalogWithModels(test, ['A', 'B'])
  const held = holdRefreshFetch(test, server.baseUrl)
  server.chatErrors.push(
    { status: 403, code: 'model_not_permitted' },
    { status: 403, code: 'model_not_permitted' },
  )

  const [one, two] = await Promise.all([
    generate(ctx, { model: 'A', messages: [], sessionId: 'one' as NonNullable<GenerateOptions['sessionId']> }),
    generate(ctx, { model: 'A', messages: [], sessionId: 'two' as NonNullable<GenerateOptions['sessionId']> }),
  ])
  expect(one.finish).toMatchObject({
    kind: 'error',
    failure: { code: 'MODEL_NOT_FOUND', status: 403, serverCode: 'model_not_permitted' },
  })
  expect(two.finish).toMatchObject({
    kind: 'error',
    failure: { code: 'MODEL_NOT_FOUND', status: 403, serverCode: 'model_not_permitted' },
  })
  await settleHeldRefresh(ctx, held, updated)
})

it('T64 catches a rejected model-rejected refresh, logs a warning, and keeps the stream intact', async (test) => {
  const { server, identity, ctx } = await catalogWithModels(test, ['A', 'B'])
  const warn = vi.spyOn(ctx.logger, 'warn')
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  test.onTestFinished(() => {
    process.off('unhandledRejection', onUnhandled)
    warn.mockRestore()
  })
  let tokenReads = 0
  identity.accessToken.mockImplementation(async () => {
    tokenReads += 1
    if (tokenReads > 1) throw new Error('fixture identity backend unavailable')
    return 'fixture-access'
  })
  server.replies.push([
    JSON.stringify({ error: { code: 'model_not_permitted', message: 'private detail' } }),
    '[DONE]',
  ])

  const result = await generate(ctx, { model: 'A', messages: [] })
  expect(result.finish).toMatchObject({
    kind: 'error',
    failure: { code: 'MODEL_NOT_FOUND', status: 403, serverCode: 'model_not_permitted' },
  })
  await expect.poll(() =>
    warn.mock.calls.some(args => args[0] === 'intranet.sync.model-rejected.failed'),
  ).toBe(true)
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(unhandled).toEqual([])
  const rejectionWarnings = warn.mock.calls.filter(args => args[0] === 'intranet.sync.model-rejected.failed')
  expect(rejectionWarnings).toHaveLength(1)
  expect(rejectionWarnings[0]?.[1]).toMatchObject({ message: 'fixture identity backend unavailable' })
  expect(tokenReads).toBe(2)
})

async function mountWithController(
  ctx: Context,
  settings: IntranetSync.IntranetSyncConfig = {},
  waitForInitial = true,
): Promise<{ controller: IntranetSyncController; dispose: () => Promise<void> }> {
  const start = vi.spyOn(IntranetSyncController.prototype, 'start')
  let controller: unknown
  try {
    const fiber = await ctx.plugin(IntranetSync, settings)
    controller = start.mock.contexts[0]
    if (!(controller instanceof IntranetSyncController)) throw new Error('catalog controller did not start')
    if (waitForInitial) await controller.waitForInitialSync()
    return { controller, dispose: () => fiber.dispose() }
  } finally {
    start.mockRestore()
  }
}

it('T31 falls back to the user cache on offline startup with full capabilities and 0600 permissions', async (test) => {
  const server = await gateway(test)
  server.listing = {
    data: [
      {
        id: 'A',
        displayName: 'Model A',
        description: ' Multimodal description ',
        contextLength: 32768,
        maxOutputTokens: 2048,
        capabilities: { image: true, reasoning: true },
      },
      { id: 'B' },
    ],
  }
  const identity1 = signedIn()
  const ctx1 = await host(test, server.baseUrl, [], identity1)
  const mounted1 = await mountWithController(ctx1)
  expect(mounted1.controller.catalogStatus()).toBe('ok')
  expect(await modelIds(ctx1)).toEqual(['A', 'B'])
  await mounted1.dispose()

  const cacheDir = join(dshHome, 'cache', 'intranet-models')
  const cacheFile = join(cacheDir, 'usr_fixture.json')
  const rawCache = await readFile(cacheFile, 'utf8')
  const parsedCache: unknown = JSON.parse(rawCache)
  expect(parsedCache).toEqual({
    schema: 1,
    models: [
      {
        id: 'A',
        name: 'Model A',
        contextWindow: 32768,
        maxTokens: 2048,
        inputModalities: ['text', 'image'],
        description: 'Multimodal description',
        reasoning: true,
      },
      { id: 'B', inputModalities: ['text'] },
    ],
  })
  expect(rawCache).not.toContain('fixture-access')
  expect(rawCache).not.toContain('k-fixture')
  expect(rawCache).not.toContain(server.baseUrl)
  if (process.platform !== 'win32') {
    expect((await stat(cacheDir)).mode & 0o777).toBe(0o700)
    expect((await stat(cacheFile)).mode & 0o777).toBe(0o600)
  }

  server.status = 503
  const identity2 = signedIn()
  const ctx2 = await host(test, server.baseUrl, [], identity2)
  const mounted2 = await mountWithController(ctx2, { refreshIntervalMs: 60_000 })
  expect(mounted2.controller.catalogStatus()).toBe('cached')
  expect(identity2.accessToken).toHaveBeenCalledTimes(1)
  const offlineModels = await ctx2.llm.listModels('intranet')
  expect(offlineModels.map(model => model.id)).toEqual(['A', 'B'])
  expect(offlineModels.map(model => model.name)).toEqual(['Model A', 'B'])
  expect(offlineModels.every(model => !model.name.includes('离线兜底'))).toBe(true)
  expect(offlineModels.map(model => model.id)).not.toContain('deepseek-r1')
  expect(offlineModels.map(model => model.id)).not.toContain('deepseek-v3')
  expect(await ctx2.llm.resolveModelInfo('intranet', 'A')).toMatchObject({
    name: 'Model A',
    context: { contextWindow: 32768 },
    defaultMaxTokens: 2048,
    inputModalities: ['text', 'image'],
    description: 'Multimodal description',
    reasoning: { efforts: expect.any(Array) as unknown[] },
  })
  expect((await ctx2.llm.listModels('intranet')).find(model => model.id === 'A')).toMatchObject({
    inputModalities: ['text', 'image'], description: 'Multimodal description',
  })
  expect(identity2.accessToken).toHaveBeenCalledTimes(1)

  const updated = vi.fn()
  ctx2.on('llm/models-updated', updated)
  server.status = 200
  server.listing = { data: [{ id: 'A' }, { id: 'B' }, { id: 'C' }] }
  expect(await mounted2.controller.sync()).toEqual({ status: 'ok', modelCount: 3 })
  expect(mounted2.controller.catalogStatus()).toBe('ok')
  expect(await modelIds(ctx2)).toEqual(['A', 'B', 'C'])
  expect(updated.mock.calls).toEqual([['intranet']])
})

it('T32 leaves the catalog empty and sets never-fetched when offline without prior cache', async (test) => {
  const { ctx, fetchSpy } = await timedGateway(test)
  fetchSpy.mockRejectedValue(new TypeError('offline fixture failure'))
  const warn = vi.spyOn(ctx.logger, 'warn')
  test.onTestFinished(() => { warn.mockRestore() })

  const { controller } = await mountWithController(ctx)
  expect(await modelIds(ctx)).toEqual([])
  expect(controller.catalogStatus()).toBe('never-fetched')
  expect(warn.mock.calls.flat().join(' ')).not.toContain('intranet.cache.corrupted')
})

it.for([
  { kind: 'invalid json', raw: '{"broken":"secret-sentinel-body"' },
  { kind: 'unsupported schema', raw: JSON.stringify({ schema: 2, models: [{ id: 'secret-sentinel-body' }] }) },
  { kind: 'invalid model entry', raw: JSON.stringify({ schema: 1, models: [{ id: 123, name: 'secret-sentinel-body' }] }) },
])('T33 treats corrupted cache ($kind) as absent, logs corruption and overwrites on recovery', async ({ raw }, test) => {
  const cacheDir = join(dshHome, 'cache', 'intranet-models')
  const cacheFile = join(cacheDir, 'usr_fixture.json')
  await mkdir(cacheDir, { recursive: true, mode: 0o700 })
  await writeFile(cacheFile, raw, 'utf8')

  const { ctx, fetchSpy } = await timedGateway(test)
  fetchSpy.mockRejectedValueOnce(new TypeError('offline fixture failure')).mockResolvedValueOnce(listing('recovered'))
  const warn = vi.spyOn(ctx.logger, 'warn')
  test.onTestFinished(() => { warn.mockRestore() })

  const { controller, dispose } = await mountWithController(ctx)
  expect(await modelIds(ctx)).toEqual([])
  expect(controller.catalogStatus()).toBe('never-fetched')
  const logs = warn.mock.calls.flat().join(' ')
  expect(logs).toContain('intranet.cache.corrupted')
  expect(logs).not.toContain('usr_fixture')
  expect(logs).not.toContain('secret-sentinel-body')
  expect(logs).not.toContain(dshHome)
  expect(logs).not.toMatch(/fixture-access|k-fixture|gateway\.intra\.test/)

  await vi.advanceTimersByTimeAsync(5000)
  expect(await modelIds(ctx)).toEqual(['recovered'])
  expect(controller.catalogStatus()).toBe('ok')
  await settleTimed(dispose())
  const overwritten: unknown = JSON.parse(await readFile(cacheFile, 'utf8'))
  expect(overwritten).toEqual({ schema: 1, models: [{ id: 'recovered', inputModalities: ['text'] }] })
})

it('loads legacy cache entries without modalities or description as text-only models', async (test) => {
  const cacheDir = join(dshHome, 'cache', 'intranet-models')
  const cacheFile = join(cacheDir, 'usr_legacy.json')
  await mkdir(cacheDir, { recursive: true, mode: 0o700 })
  await writeFile(cacheFile, JSON.stringify({ schema: 1, models: [{ id: 'legacy', name: 'Legacy' }] }), 'utf8')
  const identity = signedIn()
  if (identity.profile === undefined) throw new Error('missing fixture profile')
  identity.profile = { ...identity.profile, userId: 'usr_legacy' as EnterpriseUserId }
  const { ctx, fetchSpy } = await timedGateway(test, identity)
  fetchSpy.mockRejectedValueOnce(new TypeError('offline fixture failure'))
  const { controller } = await mountWithController(ctx)
  expect(controller.catalogStatus()).toBe('cached')
  const resolved = await ctx.llm.resolveModelInfo('intranet', 'legacy')
  expect(resolved).toMatchObject({ name: 'Legacy', inputModalities: ['text'] })
  expect(resolved).not.toHaveProperty('description')
  expect((await ctx.llm.listModels('intranet'))[0]).not.toHaveProperty('description')
})

it('normalizes cached descriptions and rejects malformed cache metadata', async () => {
  const cacheDir = join(dshHome, 'cache', 'intranet-models')
  await mkdir(cacheDir, { recursive: true, mode: 0o700 })
  const cache = new UserModelCache()
  await cache.write('usr_meta', [
    { id: 'A', inputModalities: ['text', 'image'], description: '  Trimmed  ' },
    { id: 'B', inputModalities: ['text'], description: '   ' },
    { id: 'C' },
    { id: 'A', name: 'Duplicate' },
  ])
  expect(await cache.read('usr_meta')).toEqual([
    { id: 'A', inputModalities: ['text', 'image'], description: 'Trimmed' },
    { id: 'B', inputModalities: ['text'] },
    { id: 'C', inputModalities: ['text'] },
  ])
  await cache.write('usr_long', [{ id: 'L', inputModalities: ['text'], description: 'x'.repeat(600) }])
  expect((await cache.read('usr_long'))?.[0]?.description).toHaveLength(500)
  const warn = vi.fn()
  const reader = new UserModelCache({ warn })
  const invalid = [
    { schema: 1, models: [{ id: 'A', inputModalities: 'text' }] },
    { schema: 1, models: [{ id: 'A', inputModalities: [42] }] },
    { schema: 1, models: [{ id: 'A', inputModalities: ['audio'] }] },
    { schema: 1, models: [{ id: 'A', description: 42 }] },
    { schema: 1, models: { id: 'A' } },
  ]
  for (const [index, payload] of invalid.entries()) {
    const userId = `usr_invalid_${String(index)}`
    await writeFile(join(cacheDir, `${userId}.json`), JSON.stringify(payload), 'utf8')
    expect(await reader.read(userId)).toBeUndefined()
  }
  expect(warn).toHaveBeenCalled()
})

it('T34 keeps the cache consistent and avoids duplicate broadcasts or rewrites when unchanged', async (test) => {
  const writeSpy = vi.spyOn(UserModelCache.prototype, 'write')
  test.onTestFinished(() => { writeSpy.mockRestore() })

  const { fetchSpy, controller, updated, dispose } = await mountedCatalog(test)
  expect(writeSpy).toHaveBeenCalledTimes(1)
  writeSpy.mockClear()
  updated.mockClear()

  fetchSpy.mockResolvedValueOnce(listing('A', 'B')).mockResolvedValueOnce(listing('A', 'B'))
  await vi.advanceTimersByTimeAsync(60_000)
  expect(await controller.sync()).toEqual({ status: 'ok', modelCount: 2 })

  expect(updated).not.toHaveBeenCalled()
  expect(writeSpy).not.toHaveBeenCalled()
  await settleTimed(dispose())
  const cached: unknown = JSON.parse(await readFile(join(dshHome, 'cache', 'intranet-models', 'usr_fixture.json'), 'utf8'))
  expect(cached).toEqual({ schema: 1, models: [{ id: 'A', inputModalities: ['text'] }, { id: 'B', inputModalities: ['text'] }] })
})

it('T35 isolates per-user caches when sign-out and another user sign-in overlap cache writes', async (test) => {
  const u1 = 'usr_one' as EnterpriseUserId
  const u2 = 'usr_two' as EnterpriseUserId
  const identity = signedIn()
  if (identity.profile === undefined) throw new Error('missing fixture profile')
  const profile1 = { ...identity.profile, userId: u1, username: 'u1' }
  const profile2 = { ...identity.profile, userId: u2, username: 'u2' }
  identity.profile = profile1

  const fallbackCache = new UserModelCache()
  // Capture the real method before the spy replaces it; bound to the same receiver the original used.
  const realWrite = UserModelCache.prototype.write.bind(fallbackCache)
  const u1WriteStarted = Promise.withResolvers<undefined>()
  const releaseU1Write = Promise.withResolvers<undefined>()
  const u1WriteFinished = Promise.withResolvers<undefined>()
  const u2WriteFinished = Promise.withResolvers<undefined>()
  const writeSpy = vi.spyOn(UserModelCache.prototype, 'write').mockImplementation(async (userId, models) => {
    if (userId === u1) {
      u1WriteStarted.resolve(undefined)
      await releaseU1Write.promise
      try {
        await realWrite(userId, models)
      } finally {
        u1WriteFinished.resolve(undefined)
      }
      return
    }
    await realWrite(userId, models)
    u2WriteFinished.resolve(undefined)
  })
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(listing('A'))
    .mockResolvedValueOnce(listing('B'))
  test.onTestFinished(() => {
    writeSpy.mockRestore()
    fetchSpy.mockRestore()
  })

  const ctx = await host(test, 'https://gateway.intra.test', [], identity)
  const boot = ctx.plugin(IntranetSync, {})
  await u1WriteStarted.promise

  identity.profile = undefined
  ctx.emit('enterprise-identity/signed-out', 'user')
  identity.profile = profile2
  await ctx.parallel('enterprise-identity/signed-in', profile2)
  await u2WriteFinished.promise

  releaseU1Write.resolve(undefined)
  await Promise.all([boot, u1WriteFinished.promise])

  const file1: unknown = JSON.parse(await readFile(join(dshHome, 'cache', 'intranet-models', 'usr_one.json'), 'utf8'))
  const file2: unknown = JSON.parse(await readFile(join(dshHome, 'cache', 'intranet-models', 'usr_two.json'), 'utf8'))
  expect(file1).toEqual({ schema: 1, models: [{ id: 'A', inputModalities: ['text'] }] })
  expect(file2).toEqual({ schema: 1, models: [{ id: 'B', inputModalities: ['text'] }] })

  const offlineIdentity = signedIn()
  offlineIdentity.profile = profile2
  const offlineCtx = await host(test, 'https://gateway.intra.test', [], offlineIdentity)
  fetchSpy.mockRejectedValue(new TypeError('offline fixture failure'))
  const { controller: offlineController } = await mountWithController(offlineCtx)
  expect(offlineController.catalogStatus()).toBe('cached')
  expect(await modelIds(offlineCtx)).toEqual(['B'])

  offlineIdentity.profile = undefined
  offlineCtx.emit('enterprise-identity/signed-out', 'user')
  offlineIdentity.profile = profile1
  await offlineCtx.parallel('enterprise-identity/signed-in', profile1)
  expect(offlineController.catalogStatus()).toBe('cached')
  expect(await modelIds(offlineCtx)).toEqual(['A'])
})

it('RL-37 rejects unsafe userId values in UserModelCache and serializes same-user writes', async () => {
  expect(SAFE_USER_ID_RE.source).toBe('^[A-Za-z0-9._-]{1,64}$')
  const cache = new UserModelCache()

  for (const unsafe of ['', '.', '..', '../evil', '..\\evil', 'a/b', 'a\\b', 'usr\0x', 'usr x', 'a'.repeat(65)]) {
    await expect(cache.read(unsafe)).rejects.toThrow(/invalid userId/i)
    await expect(cache.write(unsafe, [{ id: 'A' }])).rejects.toThrow(/invalid userId/i)
  }
  expect(await readdir(dshHome)).toEqual([])

  for (const valid of ['usr_01', 'user.name-1_2', 'a'.repeat(64)]) {
    await cache.write(valid, [{ id: 'M' }])
    expect(await cache.read(valid)).toEqual([{ id: 'M', inputModalities: ['text'] }])
  }

  await Promise.all([
    cache.write('usr_seq', [{ id: 'first' }]),
    cache.write('usr_seq', [{ id: 'second' }]),
  ])
  expect(await cache.read('usr_seq')).toEqual([{ id: 'second', inputModalities: ['text'] }])
})

async function captureRejection(work: Promise<unknown>): Promise<unknown> {
  try {
    await work
  } catch (error) {
    return error
  }
  throw new Error('expected promise to reject')
}

it('T41 refreshes via intranetModels.refresh, exposes newly added models, and emits llm/models-updated', async (test) => {
  const server = await gateway(test)
  server.listing = { data: [{ id: 'A' }] }
  const ctx = await host(test, server.baseUrl)
  await mountWithController(ctx, { refreshIntervalMs: 60_000 })

  expect(ctx.intranetModels.catalogStatus()).toBe('ok')
  expect(await modelIds(ctx)).toEqual(['A'])

  const updated = vi.fn()
  ctx.on('llm/models-updated', updated)
  server.listing = { data: [{ id: 'A' }, { id: 'B' }] }

  const result = await ctx.intranetModels.refresh(new AbortController().signal)
  expect(result).toEqual({ modelCount: 2 })
  expect(await modelIds(ctx)).toEqual(['A', 'B'])
  expect(updated.mock.calls).toEqual([['intranet']])
  expect(server.requests.filter(req => req.path === '/v1/models')).toHaveLength(2)
})

it('T42 rejects with intranet/not-signed-in and sends no gateway request when signed out', async (test) => {
  const server = await gateway(test)
  const identity = signedIn()
  identity.profile = undefined
  const ctx = await host(test, server.baseUrl, [], identity)
  await ctx.plugin(IntranetSync, {})

  expect(ctx.intranetModels.catalogStatus()).toBe('signed-out')
  const signedOutError = remoteErrorOf(await captureRejection(ctx.intranetModels.refresh(new AbortController().signal)))
  expect(signedOutError?.code).toBe('intranet/not-signed-in')
  expect(signedOutError?.details).toEqual({})
  expect(server.requests).toEqual([])
  expect(identity.accessToken).not.toHaveBeenCalled()

  const activeIdentity = signedIn()
  server.listing = { data: [{ id: 'A' }] }
  const activeCtx = await host(test, server.baseUrl, [], activeIdentity)
  await mountWithController(activeCtx, { refreshIntervalMs: 60_000 })
  expect(await modelIds(activeCtx)).toEqual(['A'])
  const requestsBeforeSignOut = server.requests.length

  activeIdentity.profile = undefined
  activeCtx.emit('enterprise-identity/signed-out', 'user')
  expect(activeCtx.intranetModels.catalogStatus()).toBe('signed-out')
  const afterSignOutError = remoteErrorOf(await captureRejection(activeCtx.intranetModels.refresh(new AbortController().signal)))
  expect(afterSignOutError?.code).toBe('intranet/not-signed-in')
  expect(server.requests).toHaveLength(requestsBeforeSignOut)
})

it('T43 rejects with redacted intranet/refresh-failed and retains current catalog when gateway fails', async (test) => {
  const server = await gateway(test)
  server.listing = { data: [{ id: 'A' }] }
  const ctx = await host(test, server.baseUrl)
  await mountWithController(ctx, { refreshIntervalMs: 60_000 })
  expect(await modelIds(ctx)).toEqual(['A'])

  server.status = 503
  const unavailableErr = remoteErrorOf(await captureRejection(ctx.intranetModels.refresh(new AbortController().signal)))
  expect(unavailableErr?.code).toBe('intranet/refresh-failed')
  if (unavailableErr?.code !== 'intranet/refresh-failed') throw new Error('expected intranet/refresh-failed')
  expect(unavailableErr.details).toEqual({ reason: 'unavailable' })
  const serializedUnavailable = JSON.stringify({ message: unavailableErr.message, details: unavailableErr.details })
  expect(serializedUnavailable).not.toContain(server.baseUrl)
  expect(serializedUnavailable).not.toContain('127.0.0.1')
  expect(serializedUnavailable).not.toContain('fixture-access')
  expect(serializedUnavailable).not.toContain('k-fixture')
  expect(serializedUnavailable).not.toContain('private fixture')
  expect(await modelIds(ctx)).toEqual(['A'])
  expect(ctx.intranetModels.catalogStatus()).toBe('ok')

  server.status = 200
  server.listingErrors.push({ status: 401, code: 'client_key_invalid' })
  const configErr = remoteErrorOf(await captureRejection(ctx.intranetModels.refresh(new AbortController().signal)))
  expect(configErr?.code).toBe('intranet/refresh-failed')
  if (configErr?.code !== 'intranet/refresh-failed') throw new Error('expected intranet/refresh-failed')
  expect(configErr.details).toEqual({ reason: 'invalid-client-config' })
  const serializedConfig = JSON.stringify({ message: configErr.message, details: configErr.details })
  expect(serializedConfig).not.toContain(server.baseUrl)
  expect(serializedConfig).not.toContain('fixture-access')
  expect(serializedConfig).not.toContain('k-fixture')
  expect(serializedConfig).not.toContain('private fixture')
  expect(await modelIds(ctx)).toEqual(['A'])
  expect(ctx.intranetModels.catalogStatus()).toBe('invalid-client-config')

  const requestsAtInvalidConfig = server.requests.length
  const repeatedConfigErr = remoteErrorOf(await captureRejection(ctx.intranetModels.refresh(new AbortController().signal)))
  expect(repeatedConfigErr?.code).toBe('intranet/refresh-failed')
  expect(server.requests).toHaveLength(requestsAtInvalidConfig)
})

it('T44 deduplicates concurrent intranetModels.refresh calls onto a single GET /v1/models request', async (test) => {
  const { ctx, fetchSpy, updated } = await mountedCatalog(test)
  const started = Promise.withResolvers<undefined>()
  const deferred = Promise.withResolvers<Response>()
  fetchSpy.mockImplementationOnce(() => {
    started.resolve(undefined)
    return deferred.promise
  })

  const first = ctx.intranetModels.refresh(new AbortController().signal)
  await started.promise
  const second = ctx.intranetModels.refresh(new AbortController().signal)
  expect(fetchSpy).toHaveBeenCalledTimes(2)

  deferred.resolve(listing('A', 'B', 'C'))
  expect(await Promise.all([first, second])).toEqual([{ modelCount: 3 }, { modelCount: 3 }])
  expect(fetchSpy).toHaveBeenCalledTimes(2)
  expect(await modelIds(ctx)).toEqual(['A', 'B', 'C'])
  expect(updated.mock.calls).toEqual([['intranet']])

  updated.mockClear()
  const failureStarted = Promise.withResolvers<undefined>()
  const failureDeferred = Promise.withResolvers<Response>()
  fetchSpy.mockImplementationOnce(() => {
    failureStarted.resolve(undefined)
    return failureDeferred.promise
  })

  const failFirst = captureRejection(ctx.intranetModels.refresh(new AbortController().signal))
  await failureStarted.promise
  const failSecond = captureRejection(ctx.intranetModels.refresh(new AbortController().signal))
  expect(fetchSpy).toHaveBeenCalledTimes(3)

  failureDeferred.resolve(gatewayFailure(503, 'service_unavailable'))
  const [err1, err2] = await Promise.all([failFirst, failSecond])
  expect(remoteErrorOf(err1)?.code).toBe('intranet/refresh-failed')
  expect(remoteErrorOf(err2)?.code).toBe('intranet/refresh-failed')
  expect(fetchSpy).toHaveBeenCalledTimes(3)
  expect(await modelIds(ctx)).toEqual(['A', 'B', 'C'])
})

it('T45 serves concurrent callers sharing one GET /v1/models and isolates caller cancellation', async (test) => {
  const { ctx, fetchSpy, updated } = await mountedCatalog(test)
  const warn = vi.spyOn(ctx.logger, 'warn')
  test.onTestFinished(() => { warn.mockRestore() })

  const firstStarted = Promise.withResolvers<undefined>()
  const firstBatch = Promise.withResolvers<Response>()
  fetchSpy.mockImplementationOnce(() => {
    firstStarted.resolve(undefined)
    return firstBatch.promise
  })

  const windowOne = new AbortController()
  const windowTwo = new AbortController()
  const refreshOne = ctx.intranetModels.refresh(windowOne.signal)
  const refreshTwo = ctx.intranetModels.refresh(windowTwo.signal)
  await firstStarted.promise
  expect(fetchSpy).toHaveBeenCalledTimes(2)

  firstBatch.resolve(listing('A', 'B', 'C'))
  expect(await Promise.all([refreshOne, refreshTwo])).toEqual([{ modelCount: 3 }, { modelCount: 3 }])
  expect(fetchSpy).toHaveBeenCalledTimes(2)
  expect(await modelIds(ctx)).toEqual(['A', 'B', 'C'])
  expect(updated.mock.calls).toEqual([['intranet']])

  updated.mockClear()
  let sharedSignal: AbortSignal | undefined
  const secondStarted = Promise.withResolvers<undefined>()
  const secondBatch = Promise.withResolvers<Response>()
  fetchSpy.mockImplementationOnce((_input, init) => {
    sharedSignal = init?.signal ?? undefined
    secondStarted.resolve(undefined)
    return secondBatch.promise
  })

  const abortingWindow = new AbortController()
  const stayingWindow = new AbortController()
  const cancelledCall = captureRejection(ctx.intranetModels.refresh(abortingWindow.signal))
  const completedCall = ctx.intranetModels.refresh(stayingWindow.signal)
  await secondStarted.promise
  expect(fetchSpy).toHaveBeenCalledTimes(3)

  abortingWindow.abort()
  const cancelledErr = remoteErrorOf(await cancelledCall)
  expect(cancelledErr?.code).toBe('gateway/cancelled')
  expect(sharedSignal?.aborted).toBe(false)

  secondBatch.resolve(listing('A', 'B', 'C', 'D'))
  expect(await completedCall).toEqual({ modelCount: 4 })
  expect(await modelIds(ctx)).toEqual(['A', 'B', 'C', 'D'])
  expect(updated.mock.calls).toEqual([['intranet']])

  let lonelySignal: AbortSignal | undefined
  const thirdStarted = Promise.withResolvers<undefined>()
  const thirdSettled = Promise.withResolvers<undefined>()
  fetchSpy.mockImplementationOnce((_input, init) => {
    lonelySignal = init?.signal ?? undefined
    thirdStarted.resolve(undefined)
    return new Promise<Response>((_resolve, reject) => {
      if (init?.signal?.aborted) {
        thirdSettled.resolve(undefined)
        reject(new DOMException('Aborted', 'AbortError'))
        return
      }
      init?.signal?.addEventListener('abort', () => {
        thirdSettled.resolve(undefined)
        reject(new DOMException('Aborted', 'AbortError'))
      }, { once: true })
    })
  })

  warn.mockClear()
  const soloWindow = new AbortController()
  const soloCall = captureRejection(ctx.intranetModels.refresh(soloWindow.signal))
  await thirdStarted.promise
  soloWindow.abort()
  expect(remoteErrorOf(await soloCall)?.code).toBe('gateway/cancelled')
  expect(lonelySignal?.aborted).toBe(true)
  await thirdSettled.promise
  await vi.advanceTimersByTimeAsync(0)
  expect(ctx.intranetModels.catalogStatus()).toBe('ok')
  expect(await modelIds(ctx)).toEqual(['A', 'B', 'C', 'D'])
  expect(warn).not.toHaveBeenCalled()
})

it('model-access-T17: isolates per-user catalogs on account switch without leaking the previous user cache', async (test) => {
  const identity = signedIn()
  if (identity.profile === undefined) throw new Error('missing fixture profile')
  const profile1 = { ...identity.profile, userId: 'usr_t17_u1' as EnterpriseUserId, username: 'u1' }
  const profile2 = { ...identity.profile, userId: 'usr_t17_u2' as EnterpriseUserId, username: 'u2' }
  identity.profile = profile1

  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(listing('A'))
  test.onTestFinished(() => { fetchSpy.mockRestore() })

  const ctx = await host(test, 'https://gateway.intra.test', [], identity)
  await mountWithController(ctx, {})

  expect(ctx.intranetModels.catalogStatus()).toBe('ok')
  expect(await modelIds(ctx)).toEqual(['A'])
  await expect.poll(() => new UserModelCache().read(profile1.userId)).toEqual([{ id: 'A', inputModalities: ['text'] }])

  identity.profile = undefined
  ctx.emit('enterprise-identity/signed-out', 'user')
  expect(ctx.intranetModels.catalogStatus()).toBe('signed-out')
  expect(await modelIds(ctx)).toEqual([])

  identity.profile = profile2
  fetchSpy.mockResolvedValueOnce(listing('B', 'C'))
  await ctx.parallel('enterprise-identity/signed-in', profile2)

  expect(ctx.intranetModels.catalogStatus()).toBe('ok')
  expect(await modelIds(ctx)).toEqual(['B', 'C'])
})

it('model-access-T18: keeps the catalog empty when the newly signed-in user has zero visible models', async (test) => {
  const identity = signedIn()
  if (identity.profile === undefined) throw new Error('missing fixture profile')
  const profile1 = { ...identity.profile, userId: 'usr_t18_u1' as EnterpriseUserId, username: 'u1' }
  const profile2 = { ...identity.profile, userId: 'usr_t18_u2' as EnterpriseUserId, username: 'u2' }
  identity.profile = profile1

  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(listing('A'))
  test.onTestFinished(() => { fetchSpy.mockRestore() })

  const ctx = await host(test, 'https://gateway.intra.test', [], identity)
  await mountWithController(ctx, {})
  expect(await modelIds(ctx)).toEqual(['A'])

  identity.profile = undefined
  ctx.emit('enterprise-identity/signed-out', 'user')

  identity.profile = profile2
  fetchSpy.mockResolvedValueOnce(listing())
  await ctx.parallel('enterprise-identity/signed-in', profile2)

  expect(ctx.intranetModels.catalogStatus()).toBe('ok')
  expect(await modelIds(ctx)).toEqual([])
})

it('model-access-T19: stays never-fetched with empty models when new user initial fetch fails after logout', async (test) => {
  const identity = signedIn()
  if (identity.profile === undefined) throw new Error('missing fixture profile')
  const profile1 = { ...identity.profile, userId: 'usr_t19_u1' as EnterpriseUserId, username: 'u1' }
  const profile2 = { ...identity.profile, userId: 'usr_t19_u2' as EnterpriseUserId, username: 'u2' }
  identity.profile = profile1

  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(listing('A'))
  test.onTestFinished(() => { fetchSpy.mockRestore() })

  const ctx = await host(test, 'https://gateway.intra.test', [], identity)
  await mountWithController(ctx, {})
  expect(await modelIds(ctx)).toEqual(['A'])
  await expect.poll(() => new UserModelCache().read(profile1.userId)).toEqual([{ id: 'A', inputModalities: ['text'] }])

  identity.profile = undefined
  ctx.emit('enterprise-identity/signed-out', 'user')
  expect(ctx.intranetModels.catalogStatus()).toBe('signed-out')

  const updated = vi.fn()
  ctx.on('llm/models-updated', updated)

  identity.profile = profile2
  fetchSpy.mockRejectedValueOnce(new TypeError('gateway unreachable'))
  await ctx.parallel('enterprise-identity/signed-in', profile2)

  expect(ctx.intranetModels.catalogStatus()).toBe('never-fetched')
  expect(await modelIds(ctx)).toEqual([])
  expect(updated.mock.calls).toEqual([['intranet']])
})

it('model-access-T20: clears catalog on sign-out and restores non-duplicated models when same user re-signs in', async (test) => {
  const identity = signedIn()
  if (identity.profile === undefined) throw new Error('missing fixture profile')
  const profile1 = { ...identity.profile, userId: 'usr_t20_u1' as EnterpriseUserId, username: 'u1' }
  identity.profile = profile1

  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(listing('A', 'B'))
  test.onTestFinished(() => { fetchSpy.mockRestore() })

  const ctx = await host(test, 'https://gateway.intra.test', [], identity)
  await mountWithController(ctx, {})
  expect(await modelIds(ctx)).toEqual(['A', 'B'])

  identity.profile = undefined
  ctx.emit('enterprise-identity/signed-out', 'user')
  expect(ctx.intranetModels.catalogStatus()).toBe('signed-out')
  expect(await modelIds(ctx)).toEqual([])

  identity.profile = profile1
  fetchSpy.mockResolvedValueOnce(listing('A', 'B'))
  await ctx.parallel('enterprise-identity/signed-in', profile1)

  expect(ctx.intranetModels.catalogStatus()).toBe('ok')
  expect(await modelIds(ctx)).toEqual(['A', 'B'])
})

it('model-access-T21: discards a late previous-user response even when fetch ignores AbortSignal across account switch', async (test) => {
  const identity = signedIn()
  if (identity.profile === undefined) throw new Error('missing fixture profile')
  const profile1 = { ...identity.profile, userId: 'usr_t21_u1' as EnterpriseUserId, username: 'u1' }
  const profile2 = { ...identity.profile, userId: 'usr_t21_u2' as EnterpriseUserId, username: 'u2' }
  identity.profile = profile1

  const staleU1 = Promise.withResolvers<Response>()
  const fetchStarted = Promise.withResolvers<undefined>()
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => {
    fetchStarted.resolve(undefined)
    return staleU1.promise
  })
  test.onTestFinished(() => { fetchSpy.mockRestore() })

  const ctx = await host(test, 'https://gateway.intra.test', [], identity)
  const boot = ctx.plugin(IntranetSync, {})
  await fetchStarted.promise

  identity.profile = undefined
  ctx.emit('enterprise-identity/signed-out', 'user')

  identity.profile = profile2
  fetchSpy.mockResolvedValueOnce(listing('B'))
  await ctx.parallel('enterprise-identity/signed-in', profile2)
  expect(await modelIds(ctx)).toEqual(['B'])

  staleU1.resolve(listing('A'))
  await boot

  expect(ctx.intranetModels.catalogStatus()).toBe('ok')
  expect(await modelIds(ctx)).toEqual(['B'])
  await expect.poll(() => new UserModelCache().read(profile2.userId)).toEqual([{ id: 'B', inputModalities: ['text'] }])
})

function systemPolicyFixture(
  overrides: Partial<Pick<SystemPolicy, 'lockedGatewayBase' | 'allowedModelIds'>>,
): SystemPolicy {
  return {
    source: 'override',
    sourcePath: '/etc/dsh-kylin/policy.yml',
    patches: [],
    lockedPlugins: [],
    lockedConfigPaths: {},
    allowedPermissionPresets: undefined,
    lockedApprovalPolicy: undefined,
    lockedGatewayBase: overrides.lockedGatewayBase,
    allowedModelIds: overrides.allowedModelIds,
    isPluginLocked: () => undefined,
    isConfigPathLocked: () => false,
  }
}

it('T56 routes discovery and inference through lockedGatewayBase and filters catalog by allowedModelIds', async (test) => {
  const embeddedServer = await gateway(test)
  const policyServer = await gateway(test)
  policyServer.listing = { data: [{ id: 'model-a' }, { id: 'model-b' }] }
  const identity = signedIn()
  const ctx = await host(test, embeddedServer.baseUrl, [
    { id: 'model-a', contextLength: 32768, capabilities: { tools: true, image: false, reasoning: false } },
    { id: 'model-b', contextLength: 65536, capabilities: { tools: true, image: true, reasoning: true } },
  ], identity)
  ctx.provide('systemPolicy', systemPolicyFixture({
    lockedGatewayBase: `${policyServer.baseUrl}/v1`,
    allowedModelIds: ['model-a'],
  }))

  await mountWithController(ctx, {})

  expect(embeddedServer.requests).toEqual([])
  expect(policyServer.requests.map(request => request.path)).toEqual(['/v1/models'])
  expect(await modelIds(ctx)).toEqual(['model-a'])
  await expect(ctx.llm.resolveModelInfo('intranet', 'model-b')).rejects.toMatchObject({ code: 'UNKNOWN_MODEL' })

  const reply = await generate(ctx, { model: 'model-a', messages: [] })
  expect(reply.finish).toEqual({ kind: 'stop' })
  expect(embeddedServer.requests).toEqual([])
  expect(policyServer.requests.map(request => request.path)).toEqual(['/v1/models', '/v1/chat/completions'])

  await expect(ctx.llm.discoverModels(IntranetSync.name, { provider: 'intranet', baseURL: embeddedServer.baseUrl }))
    .rejects.toMatchObject({ code: 'INVALID_DISCOVERY' })
  expect((await ctx.llm.discoverModels(IntranetSync.name, { provider: 'intranet' })).map(model => model.id))
    .toEqual(['model-a', 'model-b'])
  expect(embeddedServer.requests).toEqual([])
  expect(policyServer.requests.map(request => request.path)).toEqual([
    '/v1/models',
    '/v1/chat/completions',
    '/v1/models',
  ])

  await expect.poll(() => new UserModelCache().read('usr_fixture')).toEqual([{ id: 'model-a', inputModalities: ['text'] }, { id: 'model-b', inputModalities: ['text'] }])
})

it('T57 exposes an empty catalog without NO_ADAPTER when offline user cache has zero overlap with allowedModelIds', async (test) => {
  await new UserModelCache().write('usr_fixture', [{ id: 'model-b' }])

  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline fixture failure'))
  test.onTestFinished(() => { fetchSpy.mockRestore() })

  const ctx = await host(test, 'https://gateway.intra.test')
  ctx.provide('systemPolicy', systemPolicyFixture({ allowedModelIds: ['model-a'] }))

  const { controller, dispose } = await mountWithController(ctx)
  expect(controller.catalogStatus()).toBe('cached')
  expect(ctx.llm.listProviders().map(provider => provider.id)).toContain('intranet')
  await expect(ctx.llm.listModels('intranet')).resolves.toEqual([])
  expect(await new UserModelCache().read('usr_fixture')).toEqual([{ id: 'model-b', inputModalities: ['text'] }])
  await dispose()

  // Relaxing systemPolicy.allowedModelIds on a later restart immediately exposes the preserved cache entry.
  const relaxedCtx = await host(test, 'https://gateway.intra.test')
  relaxedCtx.provide('systemPolicy', systemPolicyFixture({ allowedModelIds: ['model-b'] }))
  const relaxed = await mountWithController(relaxedCtx)
  expect(relaxed.controller.catalogStatus()).toBe('cached')
  await expect(modelIds(relaxedCtx)).resolves.toEqual(['model-b'])
})

it('T58 immediately rejects prepareCall and stream for models disallowed by systemPolicy without gateway HTTP requests', async (test) => {
  const server = await gateway(test)
  server.listing = { data: [{ id: 'model-a' }, { id: 'model-b' }] }
  const ctx = await host(test, server.baseUrl)
  ctx.provide('systemPolicy', systemPolicyFixture({ allowedModelIds: ['model-a'] }))
  const registerAdapterSpy = vi.spyOn(ctx.llm, 'registerAdapter')
  test.onTestFinished(() => { registerAdapterSpy.mockRestore() })

  await mountWithController(ctx, {})
  const registeredAdapter = registerAdapterSpy.mock.calls[0]?.[1]
  if (registeredAdapter === undefined) throw new Error('missing registered intranet adapter')
  const requestsAfterStartup = server.requests.length
  expect(requestsAfterStartup).toBe(1)

  const runtimePrepareError = await captureRejection(ctx.llm.prepareCall({ provider: 'intranet', model: 'model-b' }))
  expect(runtimePrepareError).toBeInstanceOf(LlmError)
  expect(runtimePrepareError).toMatchObject({ code: 'MODEL_NOT_FOUND' })

  const runtimeStream = await generate(ctx, { model: 'model-b', messages: [] })
  expect(runtimeStream.finish).toMatchObject({ kind: 'error', failure: { code: 'MODEL_NOT_FOUND' } })

  const adapterPrepareError = await captureRejection(registeredAdapter.prepareCall('intranet', 'model-b'))
  expect(adapterPrepareError).toBeInstanceOf(LlmError)
  expect(adapterPrepareError).toMatchObject({ code: 'MODEL_NOT_FOUND' })

  let adapterStreamError: unknown
  try {
    registeredAdapter.stream({ provider: 'intranet', model: 'model-b', messages: [] })
  } catch (error) {
    adapterStreamError = error
  }
  expect(adapterStreamError).toBeInstanceOf(LlmError)
  expect(adapterStreamError).toMatchObject({ code: 'MODEL_NOT_FOUND' })

  await new Promise(resolve => setTimeout(resolve, 20))
  expect(server.requests).toHaveLength(requestsAfterStartup)

  // An explicit empty allowedModelIds list denies all models locally without contacting the gateway.
  const emptyPolicyServer = await gateway(test)
  emptyPolicyServer.listing = { data: [{ id: 'model-a' }] }
  const emptyCtx = await host(test, emptyPolicyServer.baseUrl)
  emptyCtx.provide('systemPolicy', systemPolicyFixture({ allowedModelIds: [] }))
  await mountWithController(emptyCtx, {})
  expect(await modelIds(emptyCtx)).toEqual([])
  const emptyPrepareError = await captureRejection(emptyCtx.llm.prepareCall({ provider: 'intranet', model: 'model-a' }))
  expect(emptyPrepareError).toBeInstanceOf(LlmError)
  expect(emptyPrepareError).toMatchObject({ code: 'MODEL_NOT_FOUND' })
  const emptyStream = await generate(emptyCtx, { model: 'model-a', messages: [] })
  expect(emptyStream.finish).toMatchObject({ kind: 'error', failure: { code: 'MODEL_NOT_FOUND' } })
  expect(emptyPolicyServer.requests).toHaveLength(1)
})

it('T59 keeps the filtered catalog consistent across consecutive refreshes without duplicate llm/models-updated events', async (test) => {
  const server = await gateway(test)
  server.listing = { data: [{ id: 'model-b' }] }
  const ctx = await host(test, server.baseUrl)
  ctx.provide('systemPolicy', systemPolicyFixture({ allowedModelIds: ['model-a'] }))
  await mountWithController(ctx, { refreshIntervalMs: 60_000 })
  expect(await modelIds(ctx)).toEqual([])

  const updated = vi.fn()
  ctx.on('llm/models-updated', updated)
  server.listing = { data: [{ id: 'model-a' }, { id: 'model-b' }] }

  expect(await ctx.intranetModels.refresh(new AbortController().signal)).toEqual({ modelCount: 1 })
  expect(await modelIds(ctx)).toEqual(['model-a'])
  expect(updated.mock.calls).toEqual([['intranet']])

  expect(await ctx.intranetModels.refresh(new AbortController().signal)).toEqual({ modelCount: 1 })
  expect(await modelIds(ctx)).toEqual(['model-a'])
  expect(updated.mock.calls).toEqual([['intranet']])
})


it('defaults the intranet provider display name to 机载', async (test) => {
  expect(IntranetSync.Config({}).displayName).toBe('机载')
  expect(IntranetSync.Config({}).discoveryTimeoutMs).toBe(10_000)
  const server = await gateway(test)
  server.listing = { data: [{ id: 'A' }] }
  const ctx = await host(test, server.baseUrl)
  await mountWithController(ctx, {})
  expect(ctx.llm.listProviders().find(provider => provider.id === 'intranet')?.name).toBe('机载')
})

it('parses providerDisplayName from /v1/models trimmed and bounded, ignoring blank and non-string values', async (test) => {
  const server = await gateway(test)
  server.listing = { providerDisplayName: '  机载研发大模型  ', data: [{ id: 'A' }] }
  const probe = { baseURL: server.baseUrl, accessToken: 'fixture-access', clientKey: 'k-fixture', discoveryTimeoutMs: 3000 }
  await expect(probeIntranetCatalog(probe)).resolves.toEqual({
    providerDisplayName: '机载研发大模型',
    models: [{ id: 'A', inputModalities: ['text'] }],
  })
  server.listing = { providerDisplayName: 'x'.repeat(60), data: [{ id: 'A' }] }
  expect((await probeIntranetCatalog(probe)).providerDisplayName).toHaveLength(40)
  server.listing = { providerDisplayName: '   ', data: [{ id: 'A' }] }
  expect(await probeIntranetCatalog(probe)).toEqual({ models: [{ id: 'A', inputModalities: ['text'] }] })
  server.listing = { providerDisplayName: 42, data: [{ id: 'A' }] }
  expect(await probeIntranetCatalog(probe)).toEqual({ models: [{ id: 'A', inputModalities: ['text'] }] })
  expect(await probeIntranetModels(probe)).toEqual([{ id: 'A', inputModalities: ['text'] }])
})

it('republishes, updates the registered provider name, and rewrites cache when only providerDisplayName changes', async (test) => {
  const server = await gateway(test)
  server.listing = { providerDisplayName: '机载', data: [{ id: 'A' }] }
  const ctx = await host(test, server.baseUrl)
  await mountWithController(ctx, { refreshIntervalMs: 60_000 })
  expect(ctx.llm.listProviders().find(provider => provider.id === 'intranet')?.name).toBe('机载')
  const updated = vi.fn()
  ctx.on('llm/models-updated', updated)

  server.listing = { providerDisplayName: '机载研发大模型', data: [{ id: 'A' }] }
  expect(await ctx.intranetModels.refresh(new AbortController().signal)).toEqual({ modelCount: 1 })
  expect(updated.mock.calls).toEqual([['intranet']])
  expect(ctx.llm.listProviders().find(provider => provider.id === 'intranet')?.name).toBe('机载研发大模型')
  await expect.poll(async () => (await new UserModelCache().readCatalog('usr_fixture'))?.providerDisplayName)
    .toBe('机载研发大模型')
  await expect.poll(() => new UserModelCache().read('usr_fixture'))
    .toEqual([{ id: 'A', inputModalities: ['text'] }])

  updated.mockClear()
  expect(await ctx.intranetModels.refresh(new AbortController().signal)).toEqual({ modelCount: 1 })
  expect(updated).not.toHaveBeenCalled()

  server.listing = { data: [{ id: 'A' }] }
  expect(await ctx.intranetModels.refresh(new AbortController().signal)).toEqual({ modelCount: 1 })
  expect(updated.mock.calls).toEqual([['intranet']])
  expect(ctx.llm.listProviders().find(provider => provider.id === 'intranet')?.name).toBe('机载')
  await expect.poll(async () => await readFile(join(dshHome, 'cache', 'intranet-models', 'usr_fixture.json'), 'utf8'))
    .toBe('{"schema":1,"models":[{"id":"A","inputModalities":["text"]}]}\n')
})

it('restores cached providerDisplayName on offline startup and falls back to config default when absent', async (test) => {
  const server = await gateway(test)
  server.listing = { providerDisplayName: 'Cached Enterprise Provider', data: [{ id: 'A' }] }
  const ctx1 = await host(test, server.baseUrl)
  const first = await mountWithController(ctx1)
  expect(ctx1.llm.listProviders().find(provider => provider.id === 'intranet')?.name).toBe('Cached Enterprise Provider')
  await first.dispose()
  await expect.poll(async () => (await new UserModelCache().readCatalog('usr_fixture'))?.providerDisplayName)
    .toBe('Cached Enterprise Provider')

  server.status = 503
  const ctx2 = await host(test, server.baseUrl)
  const second = await mountWithController(ctx2)
  expect(second.controller.catalogStatus()).toBe('cached')
  expect(ctx2.llm.listProviders().find(provider => provider.id === 'intranet')?.name).toBe('Cached Enterprise Provider')
  expect(await modelIds(ctx2)).toEqual(['A'])
  await second.dispose()

  await new UserModelCache().write('usr_fixture', [{ id: 'A' }])
  const ctx3 = await host(test, server.baseUrl)
  const third = await mountWithController(ctx3)
  expect(third.controller.catalogStatus()).toBe('cached')
  expect(ctx3.llm.listProviders().find(provider => provider.id === 'intranet')?.name).toBe('机载')
  await third.dispose()
})

it('normalizes and validates cached providerDisplayName metadata', async () => {
  const cacheDir = join(dshHome, 'cache', 'intranet-models')
  await mkdir(cacheDir, { recursive: true, mode: 0o700 })
  const cache = new UserModelCache()
  await cache.write('usr_named', [{ id: 'A' }], `  ${'N'.repeat(60)}  `)
  expect(await cache.readCatalog('usr_named')).toEqual({
    providerDisplayName: 'N'.repeat(40),
    models: [{ id: 'A', inputModalities: ['text'] }],
  })
  await cache.write('usr_blank_name', [{ id: 'A' }], '   ')
  expect(await cache.readCatalog('usr_blank_name')).toEqual({ models: [{ id: 'A', inputModalities: ['text'] }] })
  await writeFile(join(cacheDir, 'usr_bad_name.json'), JSON.stringify({
    schema: 1, providerDisplayName: 42, models: [{ id: 'A' }],
  }), 'utf8')
  await writeFile(join(cacheDir, 'usr_empty_name.json'), JSON.stringify({
    schema: 1, providerDisplayName: '   ', models: [{ id: 'A' }],
  }), 'utf8')
  const warn = vi.fn()
  const reader = new UserModelCache({ warn })
  expect(await reader.readCatalog('usr_bad_name')).toBeUndefined()
  expect(await reader.readCatalog('usr_empty_name')).toBeUndefined()
  expect(warn).toHaveBeenCalled()
})

it('L5 returns from apply immediately with cached models during a 10s network blackout and backs off cleanly', async (test) => {
  await new UserModelCache().write('usr_fixture', [{ id: 'cached-a' }])
  const { ctx, fetchSpy } = await timedGateway(test)
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
    const ac = new AbortController()
    const timer = setTimeout(() => { ac.abort(new DOMException('Timeout', 'TimeoutError')) }, ms)
    timer.unref()
    return ac.signal
  })
  test.onTestFinished(() => {
    process.off('unhandledRejection', onUnhandled)
    timeoutSpy.mockRestore()
  })

  const firstStarted = Promise.withResolvers<undefined>()
  fetchSpy.mockImplementation((_input, init) => {
    firstStarted.resolve(undefined)
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => { reject(new DOMException('Aborted', 'AbortError')) }, { once: true })
    })
  })

  const { controller, dispose } = await mountWithController(ctx, {
    discoveryTimeoutMs: 10_000,
    refreshIntervalMs: 60_000,
    probeInitialBackoffMs: 5_000,
  }, false)
  expect(controller.catalogStatus()).toBe('cached')
  expect(await modelIds(ctx)).toEqual(['cached-a'])
  await firstStarted.promise
  expect(fetchSpy).toHaveBeenCalledTimes(1)
  expect(timeoutSpy).toHaveBeenCalledWith(10_000)

  let initialSettled = false
  const initialSync = controller.waitForInitialSync().then((outcome) => {
    initialSettled = true
    return outcome
  })
  await vi.advanceTimersByTimeAsync(9_999)
  expect(initialSettled).toBe(false)
  expect(fetchSpy).toHaveBeenCalledTimes(1)

  await vi.advanceTimersByTimeAsync(1)
  await expect(initialSync).resolves.toEqual({ status: 'unavailable' })
  expect(controller.catalogStatus()).toBe('cached')
  expect(await modelIds(ctx)).toEqual(['cached-a'])

  await vi.advanceTimersByTimeAsync(5_000)
  expect(fetchSpy).toHaveBeenCalledTimes(2)
  expect(unhandled).toEqual([])
  await settleTimed(dispose())
})

it('L5 keeps manual sync awaiting the full 10s timeout against a network blackout', async (test) => {
  const { ctx, fetchSpy } = await timedGateway(test)
  const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
    const ac = new AbortController()
    const timer = setTimeout(() => { ac.abort(new DOMException('Timeout', 'TimeoutError')) }, ms)
    timer.unref()
    return ac.signal
  })
  test.onTestFinished(() => { timeoutSpy.mockRestore() })

  const manualStarted = Promise.withResolvers<undefined>()
  let callCount = 0
  fetchSpy.mockImplementation((_input, init) => {
    callCount += 1
    if (callCount === 2) manualStarted.resolve(undefined)
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => { reject(new DOMException('Aborted', 'AbortError')) }, { once: true })
    })
  })

  const { controller, dispose } = await mountWithController(ctx, {
    discoveryTimeoutMs: 10_000,
    refreshIntervalMs: 60_000,
    probeInitialBackoffMs: 60_000,
  }, false)
  const initialSync = controller.waitForInitialSync()
  await vi.advanceTimersByTimeAsync(10_000)
  await expect(initialSync).resolves.toEqual({ status: 'unavailable' })

  let manualSettled = false
  const manual = controller.sync('manual').then((outcome) => {
    manualSettled = true
    return outcome
  })
  await manualStarted.promise
  await vi.advanceTimersByTimeAsync(9_999)
  expect(manualSettled).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  await expect(manual).resolves.toEqual({ status: 'unavailable' })
  await settleTimed(dispose())
})

it('L5 clears preloaded cache when startup discovery fails with client_key_invalid or invalid credentials', async (test) => {
  await new UserModelCache().write('usr_fixture', [{ id: 'cached-a' }])
  const { ctx: keyCtx, fetchSpy } = await timedGateway(test)
  const keyGate = Promise.withResolvers<Response>()
  fetchSpy.mockReturnValueOnce(keyGate.promise)
  const keyMounted = await mountWithController(keyCtx, { refreshIntervalMs: 60_000 }, false)
  expect(keyMounted.controller.catalogStatus()).toBe('cached')
  expect(await modelIds(keyCtx)).toEqual(['cached-a'])
  keyGate.resolve(gatewayFailure(401, 'client_key_invalid'))
  await expect(keyMounted.controller.waitForInitialSync()).resolves.toEqual({ status: 'invalid-client-config' })
  expect(keyMounted.controller.catalogStatus()).toBe('invalid-client-config')
  expect(await modelIds(keyCtx)).toEqual([])
  await settleTimed(keyMounted.dispose())

  const credIdentity = signedIn()
  const credCtx = await host(test, 'https://gateway.intra.test', [], credIdentity)
  const credGate = Promise.withResolvers<string>()
  credIdentity.accessToken.mockReturnValueOnce(credGate.promise)
  const credMounted = await mountWithController(credCtx, { refreshIntervalMs: 60_000 }, false)
  expect(credMounted.controller.catalogStatus()).toBe('cached')
  expect(await modelIds(credCtx)).toEqual(['cached-a'])
  credGate.reject(new EnterpriseIdentityError('expired'))
  await expect(credMounted.controller.waitForInitialSync()).resolves.toEqual({ status: 'unavailable' })
  expect(credMounted.controller.catalogStatus()).toBe('never-fetched')
  expect(await modelIds(credCtx)).toEqual([])
  await settleTimed(credMounted.dispose())
})

describe('lane D coverage hardening', () => {
  async function directController(
    test: TestContext,
    probe: (signal: AbortSignal) => Promise<IntranetCatalogSnapshot>,
    options: {
      config?: IntranetSync.IntranetSyncConfig
      cache?: UserModelCache
      onCatalogChanged?: () => void
      identity?: ReturnType<typeof signedIn>
    } = {},
  ) {
    const identity = options.identity ?? signedIn()
    const ctx = await host(test, 'https://gateway.intra.test', [], identity)
    const controller = new IntranetSyncController(
      ctx,
      Config({ refreshIntervalMs: 60_000, ...options.config }),
      probe,
      () => new Map(),
      options.cache ?? new UserModelCache(ctx.logger),
      options.onCatalogChanged,
    )
    registerTestCleanup(test, () => controller.dispose())
    return { ctx, identity, controller }
  }

  it('binds gateway credentials to the initiating account and maps every failure class', async () => {
    const identity = signedIn()
    const credentials = gatewayCredentials(identity as never)
    await expect(credentials.accessToken()).resolves.toBe('fixture-access')

    await expect(credentials.discover(async () => 'ok', AbortSignal.abort())).rejects.toMatchObject({ code: 'ABORTED' })

    const aborting = new AbortController()
    identity.accessToken.mockImplementationOnce(async () => { aborting.abort(); return 'late-token' })
    await expect(credentials.discover(async () => 'ok', aborting.signal)).rejects.toMatchObject({ code: 'ABORTED' })

    identity.accessToken.mockRejectedValueOnce(new EnterpriseIdentityError('network'))
    await expect(credentials.discover(async () => 'ok', new AbortController().signal)).rejects.toMatchObject({ code: 'DISCOVERY_FAILED' })

    const profile = identity.profile
    identity.profile = undefined
    await expect(credentials.discover(async () => 'ok', new AbortController().signal)).rejects.toMatchObject({ code: 'MISSING_CREDENTIAL' })
    identity.profile = profile

    identity.accessToken.mockResolvedValueOnce('')
    await expect(credentials.accessToken()).rejects.toMatchObject({ code: 'MISSING_CREDENTIAL' })

    identity.accessToken.mockImplementationOnce(async () => {
      identity.profile = undefined
      return 'detached-token'
    })
    await expect(credentials.accessToken()).rejects.toMatchObject({ code: 'MISSING_CREDENTIAL' })
    identity.profile = profile

    const abortDuringSend = new AbortController()
    await expect(credentials.discover(async () => {
      abortDuringSend.abort()
      throw new IntranetDiscoveryError(401, 'unauthorized')
    }, abortDuringSend.signal)).rejects.toBeInstanceOf(IntranetDiscoveryError)

    identity.accessToken.mockResolvedValueOnce('fixture-access')
    await expect(credentials.discover(async () => {
      identity.profile = undefined
      throw new IntranetDiscoveryError(401, 'unauthorized')
    }, new AbortController().signal)).rejects.toBeInstanceOf(IntranetDiscoveryError)
  })

  it('reads a non-record listing payload through its raw models map without a provider display name', async (test) => {
    const server = await gateway(test)
    server.listing = []
    Reflect.defineProperty(Array.prototype, 'models', { configurable: true, value: { A: { id: 'A' } } })
    test.onTestFinished(() => { Reflect.deleteProperty(Array.prototype, 'models') })
    const snapshot = await probeIntranetCatalog({
      baseURL: server.baseUrl, accessToken: 'fixture-access', clientKey: 'k-fixture', discoveryTimeoutMs: 3000,
    })
    expect(snapshot).toEqual({ models: [{ id: 'A', inputModalities: ['text'] }] })
  })

  it('maps pre-aborted and rejected manual refreshes into redacted RemoteErrors', async (test) => {
    const { ctx, identity } = await catalogWithModels(test, ['A', 'B'])
    const aborted = remoteErrorOf(await captureRejection(ctx.intranetModels.refresh(AbortSignal.abort())))
    expect(aborted?.code).toBe('gateway/cancelled')

    identity.accessToken.mockRejectedValueOnce(new Error('identity backend down'))
    const failed = remoteErrorOf(await captureRejection(ctx.intranetModels.refresh(new AbortController().signal)))
    expect(failed?.code).toBe('intranet/refresh-failed')
    if (failed?.code !== 'intranet/refresh-failed') throw new Error('expected refresh failure')
    expect(failed.details).toEqual({ reason: 'unavailable' })

    identity.accessToken.mockRejectedValueOnce('plain string failure')
    const nonError = remoteErrorOf(await captureRejection(ctx.intranetModels.refresh(new AbortController().signal)))
    expect(nonError?.code).toBe('intranet/refresh-failed')
    if (nonError?.code !== 'intranet/refresh-failed') throw new Error('expected refresh failure')
    expect(nonError.details).toEqual({ reason: 'unavailable' })
  })

  it('maps a superseded signed-out manual refresh to intranet/not-signed-in', async (test) => {
    const { ctx, identity, fetchSpy } = await mountedCatalog(test, { refreshIntervalMs: 60_000 })
    const started = Promise.withResolvers<undefined>()
    fetchSpy.mockImplementationOnce((_input, init) => {
      started.resolve(undefined)
      const signal = init?.signal
      return new Promise<Response>((_resolve, reject) => {
        const abort = () => { reject(new Error('aborted')) }
        if (signal?.aborted) abort()
        else signal?.addEventListener('abort', abort, { once: true })
      })
    })
    const refreshed = captureRejection(ctx.intranetModels.refresh(new AbortController().signal))
    await started.promise
    identity.profile = undefined
    ctx.emit('enterprise-identity/signed-out', 'user')
    const error = remoteErrorOf(await refreshed)
    expect(error?.code).toBe('intranet/not-signed-in')
  })

  it('maps a superseded refresh on an active account to intranet/refresh-failed reason superseded', async (test) => {
    const { ctx, controller, fetchSpy } = await mountedCatalog(test, { refreshIntervalMs: 60_000 })
    const started = Promise.withResolvers<undefined>()
    const pending = Promise.withResolvers<Response>()
    fetchSpy.mockImplementationOnce(() => { started.resolve(undefined); return pending.promise })
    const refreshed = captureRejection(ctx.intranetModels.refresh(new AbortController().signal))
    await started.promise
    const account = Reflect.get(controller, 'account') as { lifetime: AbortController }
    account.lifetime.abort()
    pending.resolve(listing('A', 'B'))
    const error = remoteErrorOf(await refreshed)
    expect(error?.code).toBe('intranet/refresh-failed')
    if (error?.code !== 'intranet/refresh-failed') throw new Error('expected refresh failure')
    expect(error.details).toEqual({ reason: 'superseded' })
  })

  it('skips provider re-registration when the adapter registration handle is unavailable', async (test) => {
    const server = await gateway(test)
    const ctx = await host(test, server.baseUrl)
    const registerSpy = vi.spyOn(ctx.llm, 'registerAdapter').mockReturnValueOnce(undefined as never)
    test.onTestFinished(() => { registerSpy.mockRestore() })
    await mountWithController(ctx, { refreshIntervalMs: 60_000 })
    expect(ctx.intranetModels.catalogStatus()).toBe('ok')
  })

  it('derives model input and reasoning fallbacks for cached models missing modalities', async (test) => {
    const embedded: EnterpriseModelCapability[] = [
      { id: 'img', contextLength: 4096, maxOutputTokens: 1024, capabilities: { tools: true, image: true, reasoning: true } },
      { id: 'noimg', contextLength: 4096, maxOutputTokens: 1024, capabilities: { tools: true, image: false, reasoning: false } },
    ]
    const identity = signedIn()
    const ctx = await host(test, 'https://gateway.intra.test', embedded, identity)
    const cachedModels: IntranetDiscoveredModel[] = [
      { id: 'plain' },
      { id: 'r1' },
      { id: 'img' },
      { id: 'noimg' },
      { id: 'explicit', inputModalities: ['text'], reasoning: false },
    ]
    const readSpy = vi.spyOn(UserModelCache.prototype, 'readCatalog').mockResolvedValue({ models: cachedModels })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('offline fixture failure'))
    test.onTestFinished(() => {
      readSpy.mockRestore()
      fetchSpy.mockRestore()
    })
    const { controller, dispose } = await mountWithController(ctx, { refreshIntervalMs: 60_000 })
    expect(controller.catalogStatus()).toBe('cached')
    expect(await ctx.llm.resolveModelInfo('intranet', 'plain')).toMatchObject({ name: 'plain', inputModalities: ['text'] })
    expect((await ctx.llm.resolveModelInfo('intranet', 'r1')).reasoning).toBeDefined()
    expect(await ctx.llm.resolveModelInfo('intranet', 'img')).toMatchObject({ inputModalities: ['text', 'image'] })
    expect((await ctx.llm.resolveModelInfo('intranet', 'img')).reasoning).toBeDefined()
    expect(await ctx.llm.resolveModelInfo('intranet', 'noimg')).toMatchObject({ inputModalities: ['text'] })
    expect((await ctx.llm.resolveModelInfo('intranet', 'noimg')).reasoning).toBeUndefined()
    expect(await ctx.llm.resolveModelInfo('intranet', 'explicit')).toMatchObject({ inputModalities: ['text'] })
    await dispose()
  })

  it('logs a rejected scheduled refresh without leaking an unhandled rejection', async (test) => {
    const identity = signedIn()
    let failing = false
    const { ctx, controller } = await directController(test, async () => {
      if (failing) throw new Error('timer probe failure')
      return { models: [{ id: 'A' }] }
    }, { identity, config: { refreshIntervalMs: 20 } })
    const error = vi.spyOn(ctx.logger, 'error')
    test.onTestFinished(() => { error.mockRestore() })
    await controller.start()
    await controller.waitForInitialSync()
    failing = true
    await expect.poll(() => error.mock.calls.length, { timeout: 2000 }).toBeGreaterThan(0)
    expect(error.mock.calls.some(args => args[0] === 'intranet model refresh failed')).toBe(true)
    await controller.dispose()
  })

  it('redacts every cache write failure shape in the controller warning', async (test) => {
    const cases: Array<{ failure: string | Error | { code?: string | number } | null; suffix: string }> = [
      { failure: Object.assign(new Error('disk full'), { code: 'ENOSPC' }), suffix: 'code=ENOSPC' },
      { failure: 'raw string failure', suffix: 'code=WRITE_FAILED' },
      { failure: null, suffix: 'code=WRITE_FAILED' },
      { failure: {}, suffix: 'code=WRITE_FAILED' },
      { failure: { code: 42 }, suffix: 'code=WRITE_FAILED' },
      { failure: { code: '' }, suffix: 'code=WRITE_FAILED' },
    ]
    for (const { failure, suffix } of cases) {
      const ctx = await host(test, 'https://gateway.intra.test', [], signedIn())
      const warn = vi.spyOn(ctx.logger, 'warn')
      const cache = new UserModelCache(ctx.logger)
      vi.spyOn(cache, 'writeCatalog').mockImplementationOnce(async () => { throw failure })
      const controller = new IntranetSyncController(
        ctx, Config({ refreshIntervalMs: 60_000 }),
        async () => ({ models: [{ id: 'A' }] }),
        () => new Map(),
        cache,
      )
      await controller.start()
      await controller.waitForInitialSync()
      await controller.dispose()
      const logs = warn.mock.calls.flat().join(' ')
      expect(logs).toContain('intranet.cache.write_failed')
      expect(logs).toContain(suffix)
      warn.mockRestore()
    }
  })

  it('warns with INVALID_USER_ID when cache read fails and keeps syncing unavailable', async (test) => {
    const identity = signedIn()
    if (identity.profile === undefined) throw new Error('missing profile')
    identity.profile = { ...identity.profile, userId: 'bad/user' as EnterpriseUserId }
    const { ctx, controller } = await directController(test, async () => {
      throw new LlmError('offline', 'DISCOVERY_FAILED')
    }, { identity })
    const warn = vi.spyOn(ctx.logger, 'warn')
    test.onTestFinished(() => { warn.mockRestore() })
    await controller.start()
    await controller.waitForInitialSync()
    expect(controller.catalogStatus()).toBe('never-fetched')
    const logs = warn.mock.calls.flat().join(' ')
    expect(logs).toContain('intranet.cache.corrupted')
    expect(logs).toContain('code=INVALID_USER_ID')
  })

  it('covers sign-in guards, account replacement notification, and pre-aborted sync signals', async (test) => {
    const { ctx, identity, controller } = await directController(test, async () => ({ models: [{ id: 'A' }] }))
    const updated = vi.fn()
    ctx.on('llm/models-updated', updated)
    await controller.start()
    await controller.waitForInitialSync()
    expect(controller.catalogStatus()).toBe('ok')

    if (identity.profile === undefined) throw new Error('missing profile')
    ctx.emit('enterprise-identity/signed-in', { ...identity.profile, userId: 'usr_other' as EnterpriseUserId })
    expect(controller.catalogStatus()).toBe('ok')

    updated.mockClear()
    const nextProfile = { ...identity.profile, userId: 'usr_second' as EnterpriseUserId }
    identity.profile = nextProfile
    await ctx.parallel('enterprise-identity/signed-in', nextProfile)
    expect(updated).toHaveBeenCalled()

    await expect(controller.sync('manual', AbortSignal.abort())).resolves.toEqual({ status: 'cancelled' })

    let checks = 0
    const flakySignal = new AbortController().signal
    Object.defineProperty(flakySignal, 'aborted', { get: () => { checks += 1; return checks > 1 } })
    await expect(controller.sync('manual', flakySignal)).resolves.toEqual({ status: 'cancelled' })
    expect(checks).toBeGreaterThanOrEqual(2)
    await controller.dispose()
  })

  it('discards a successful probe when the current account changed mid-flight', async (test) => {
    const identity = signedIn()
    let immediate = true
    const deferred = Promise.withResolvers<IntranetCatalogSnapshot>()
    const started = Promise.withResolvers<undefined>()
    const { controller } = await directController(test, () => {
      if (immediate) return Promise.resolve({ models: [{ id: 'A' }] })
      started.resolve(undefined)
      return deferred.promise
    }, { identity })
    await controller.start()
    await controller.waitForInitialSync()
    immediate = false
    const syncing = controller.sync()
    await started.promise
    if (identity.profile === undefined) throw new Error('missing profile')
    identity.profile = { ...identity.profile, userId: 'usr_changed' as EnterpriseUserId }
    deferred.resolve({ models: [{ id: 'B' }] })
    await expect(syncing).resolves.toEqual({ status: 'superseded' })
  })

  it('discards an aborted account probe as superseded when the account is still current', async (test) => {
    const identity = signedIn()
    let immediate = true
    const deferred = Promise.withResolvers<IntranetCatalogSnapshot>()
    const started = Promise.withResolvers<undefined>()
    const { controller } = await directController(test, () => {
      if (immediate) return Promise.resolve({ models: [{ id: 'A' }] })
      started.resolve(undefined)
      return deferred.promise
    }, { identity })
    await controller.start()
    await controller.waitForInitialSync()
    immediate = false
    const syncing = controller.sync()
    await started.promise
    const account = Reflect.get(controller, 'account') as { lifetime: AbortController }
    account.lifetime.abort()
    deferred.resolve({ models: [{ id: 'B' }] })
    await expect(syncing).resolves.toEqual({ status: 'superseded' })
  })

  it('propagates manual-refresh rejections as Errors and handles non-Error rejections', async (test) => {
    const identity = signedIn()
    let failure: string | Error | undefined
    const { controller } = await directController(test, async () => {
      if (failure !== undefined) throw failure
      return { models: [{ id: 'A' }] }
    }, { identity })
    await controller.start()
    await controller.waitForInitialSync()
    failure = new Error('probe explosion')
    await expect(controller.sync('manual', new AbortController().signal)).rejects.toThrow('probe explosion')
    failure = 'plain failure'
    await expect(controller.sync('manual', new AbortController().signal)).rejects.toThrow('plain failure')
  })

  it('discards a cache read that settles after sign-out', async (test) => {
    const identity = signedIn()
    const cacheReadStarted = Promise.withResolvers<undefined>()
    const releaseCacheRead = Promise.withResolvers<undefined>()
    const cache = new UserModelCache()
    vi.spyOn(cache, 'readCatalog').mockImplementation(async () => {
      cacheReadStarted.resolve(undefined)
      await releaseCacheRead.promise
      return undefined
    })
    const ctx = await host(test, 'https://gateway.intra.test', [], identity)
    const controller = new IntranetSyncController(
      ctx, Config({ refreshIntervalMs: 60_000 }),
      async () => { throw new LlmError('offline', 'DISCOVERY_FAILED') },
      () => new Map(),
      cache,
    )
    registerTestCleanup(test, () => controller.dispose())
    const starting = controller.start()
    await cacheReadStarted.promise
    ctx.emit('enterprise-identity/signed-out', 'user')
    releaseCacheRead.resolve(undefined)
    await starting
    expect(controller.catalogStatus()).toBe('signed-out')
    await controller.dispose()
  })

  it('logs notify callback and listener failures without breaking sync', async (test) => {
    const { ctx, controller } = await directController(test, async () => ({ models: [{ id: 'A' }] }), {
      onCatalogChanged: () => { throw new Error('registration update failed') },
    })
    const warn = vi.spyOn(ctx.logger, 'warn')
    test.onTestFinished(() => { warn.mockRestore() })
    await controller.start()
    await controller.waitForInitialSync()
    expect(warn.mock.calls.flat().join(' ')).toContain('intranet provider registration update failed')

    const emitCtx = await host(test, 'https://gateway.intra.test', [], signedIn())
    const emitWarn = vi.spyOn(emitCtx.logger, 'warn')
    const emitSpy = vi.spyOn(emitCtx, 'emit').mockImplementation(() => { throw new Error('catalog listener failed') })
    const emitController = new IntranetSyncController(
      emitCtx, Config({ refreshIntervalMs: 60_000 }),
      async () => ({ models: [{ id: 'A' }] }),
      () => new Map(),
      new UserModelCache(emitCtx.logger),
    )
    registerTestCleanup(test, () => emitController.dispose())
    await emitController.start()
    await emitController.waitForInitialSync()
    expect(emitWarn.mock.calls.flat().join(' ')).toContain('intranet catalog update listener failed')
    emitSpy.mockRestore()
    emitWarn.mockRestore()
  })

  it('rejects activation without enterpriseConfig before registering a route', async () => {
    const ctx = new Context()
    await expect(IntranetSync.apply(ctx, {})).rejects.toMatchObject({ code: 'INVALID_CONFIG' })
  })

  it('leaves request headers untouched for providers other than the configured intranet route', async (test) => {
    const server = await gateway(test)
    const ctx = await host(test, server.baseUrl)
    await mountWithController(ctx, { refreshIntervalMs: 60_000 })
    const headers = new Headers()
    const result = ctx.waterfall('llm-pi-ai/request-headers', {
      provider: 'other', model: 'm', baseURL: 'https://example.test',
    } as never, headers, () => headers)
    expect(result).toBe(headers)
    expect(headers.get('x-dsh-client-key')).toBeNull()
  })

  it('ignores sign-out without an account and treats spurious abort codes as unavailable', async (test) => {
    const signedOutIdentity = signedIn()
    signedOutIdentity.profile = undefined
    const signedOut = await directController(test, async () => ({ models: [{ id: 'A' }] }), { identity: signedOutIdentity })
    await signedOut.controller.start()
    signedOut.ctx.emit('enterprise-identity/signed-out', 'user')
    expect(signedOut.controller.catalogStatus()).toBe('signed-out')
    await expect(signedOut.controller.discover()).resolves.toEqual([{ id: 'A' }])

    const identity = signedIn()
    let failure: LlmError | undefined
    const active = await directController(test, async () => {
      if (failure !== undefined) throw failure
      return { models: [{ id: 'A' }] }
    }, { identity })
    await active.controller.start()
    await active.controller.waitForInitialSync()
    failure = new LlmError('spurious abort', 'ABORTED')
    await expect(active.controller.sync('manual', new AbortController().signal)).resolves.toEqual({ status: 'unavailable' })
    failure = new LlmError('missing credential', 'MISSING_CREDENTIAL')
    await expect(active.controller.sync('manual', new AbortController().signal)).resolves.toEqual({ status: 'unavailable' })
  })

  it('keeps cached status transitions quiet when refreshed data is unchanged', async (test) => {
    const identity = signedIn()
    let offline = true
    const snapshot: IntranetCatalogSnapshot = { models: [{ id: 'A' }] }
    const cache = new UserModelCache()
    const readSpy = vi.spyOn(cache, 'readCatalog').mockResolvedValue({ models: [{ id: 'A' }] })
    const writeSpy = vi.spyOn(cache, 'writeCatalog')
    test.onTestFinished(() => {
      readSpy.mockRestore()
      writeSpy.mockRestore()
    })
    const { controller } = await directController(test, async () => {
      if (offline) throw new LlmError('offline', 'DISCOVERY_FAILED')
      return snapshot
    }, { identity, cache })
    await controller.start()
    await controller.waitForInitialSync()
    expect(controller.catalogStatus()).toBe('cached')
    offline = false
    expect(await controller.sync()).toEqual({ status: 'ok', modelCount: 1 })
    expect(writeSpy).not.toHaveBeenCalled()
    expect(controller.catalogStatus()).toBe('ok')
  })

  it('covers model-cache read error mapping, path validation, and write recovery branches', async () => {
    const warn = vi.fn()
    const cache = new UserModelCache({ warn })
    vi.mocked(readFile).mockRejectedValueOnce(new Error('raw read failure'))
    expect(await cache.read('usr_read_fail')).toBeUndefined()
    expect(warn.mock.calls.flat().join(' ')).toContain('code=READ_ERROR')

    warn.mockClear()
    vi.mocked(readFile).mockRejectedValueOnce(Object.assign(new Error('permission denied'), { code: 'EACCES' }))
    expect(await cache.read('usr_read_code')).toBeUndefined()
    expect(warn.mock.calls.flat().join(' ')).toContain('code=EACCES')

    vi.mocked(dirname).mockReturnValueOnce('/tampered-cache-path')
    await expect(cache.read('usr_dir_mismatch')).rejects.toThrow(/invalid cache path/i)

    const scoped = new UserModelCache(undefined, dshHome)
    await scoped.write('usr_scoped', [{ id: 'A' }])
    expect(await scoped.read('usr_scoped')).toEqual([{ id: 'A', inputModalities: ['text'] }])

    const file = join(dshHome, 'cache', 'intranet-models', 'usr_chain.json')
    const writes = Reflect.get(cache, 'writes') as Map<string, Promise<void>>
    writes.set(file, Promise.reject(new Error('previous write failed')))
    await cache.write('usr_chain', [{ id: 'A' }])
    expect(await cache.read('usr_chain')).toEqual([{ id: 'A', inputModalities: ['text'] }])

    vi.mocked(writeFileAtomic).mockRejectedValueOnce(Object.assign(new Error('disk full'), { code: 'ENOSPC' }))
    await expect(cache.write('usr_atomic_fail', [{ id: 'A' }])).rejects.toThrow('disk full')
    expect(writes.has(join(dshHome, 'cache', 'intranet-models', 'usr_atomic_fail.json'))).toBe(false)
    await cache.write('usr_atomic_fail', [{ id: 'A' }])
    expect(await cache.read('usr_atomic_fail')).toEqual([{ id: 'A', inputModalities: ['text'] }])

    vi.mocked(writeFileAtomic).mockRejectedValueOnce(Object.assign(new Error('first failed'), { code: 'ENOSPC' }))
    const firstWrite = cache.write('usr_race', [{ id: 'A' }])
    const secondWrite = cache.write('usr_race', [{ id: 'B' }])
    await expect(firstWrite).rejects.toThrow('first failed')
    await secondWrite
    expect(await cache.read('usr_race')).toEqual([{ id: 'B', inputModalities: ['text'] }])
  })

  it('rejects malformed cached model entries across every sanitizer branch', async () => {
    const cacheDir = join(dshHome, 'cache', 'intranet-models')
    await mkdir(cacheDir, { recursive: true, mode: 0o700 })
    const warn = vi.fn()
    const reader = new UserModelCache({ warn })
    const payloads = [
      { schema: 1, models: [null] },
      { schema: 1, models: [{ id: 'A', name: 42 }] },
      { schema: 1, models: [{ id: 'A', name: '' }] },
      { schema: 1, models: [{ id: 'A', contextWindow: 0 }] },
      { schema: 1, models: [{ id: 'A', contextWindow: 'bad' }] },
      { schema: 1, models: [{ id: 'A', maxTokens: -5 }] },
      { schema: 1, models: [{ id: 'A', reasoning: 'yes' }] },
      null,
      [],
    ]
    for (const [index, payload] of payloads.entries()) {
      const userId = `usr_malformed_${String(index)}`
      await writeFile(join(cacheDir, `${userId}.json`), JSON.stringify(payload), 'utf8')
      expect(await reader.read(userId)).toBeUndefined()
    }
    expect(warn).toHaveBeenCalled()
  })
})
