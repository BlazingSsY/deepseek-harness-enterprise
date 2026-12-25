/** Authenticated notification pull validation and enterprise identity orchestration. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local'
import EnterpriseIdentity, { EnterpriseIdentityError } from '../src/index.ts'
import { fetchEnterpriseNotifications } from '../src/notifications.ts'

const AUTH_BASE = 'https://auth.intra.test/auth'
const KEY = credentialKey('identity-enterprise', 'default')
const LOGIN = { username: 'E10001', password: 'fixture-password' }
const COMPANY_OPTIONS = [{ id: 'cmp_fixture', name: '示例公司' }]
const PROFILE = {
  userId: 'usr_0123456789abcdef0123456789abcdef',
  username: LOGIN.username,
  employeeNo: '009527',
  displayName: '张三',
  company: '示例公司',
  department: '研发部',
}
const ACCESS = { accessToken: 'fixture-access', accessExpiresAt: 4_100_000_000_000 }
const FULL = {
  ...PROFILE,
  ...ACCESS,
  refreshToken: 'fixture-refresh',
  refreshExpiresAt: 4_102_000_000_000,
  mustChangePassword: false,
}
const ROTATED = { ...FULL, accessToken: 'fixture-renewed-access', refreshToken: 'fixture-renewed-refresh' }
const ITEM = {
  id: 'ntf_fixture_notification',
  title: 'Release notes',
  versionTag: 'V0.1.1',
  content: 'Line one\nLine two',
  publishedAt: 1_765_880_000_000,
  updatedAt: 1_765_880_000_000,
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()!()
})

async function boot(): Promise<Context> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-enterprise-notifications-'))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  const ctx = new Context()
  ctx.provide('enterpriseConfig', {
    authBase: AUTH_BASE,
    gatewayBase: 'https://gateway.intra.test/v1',
    clientKey: 'k-fixture-client-key',
    models: [],
  })
  const credentials = ctx.plugin(LocalCredentialProvider, { path: join(home, '.credentials.yaml'), watch: false })
  cleanups.push(() => credentials.dispose())
  await credentials
  const identity = ctx.plugin(EnterpriseIdentity, { persistSession: true })
  cleanups.push(() => identity.dispose())
  await identity
  return ctx
}

async function signedInContext() {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ companies: COMPANY_OPTIONS }))
    .mockResolvedValueOnce(Response.json(FULL))
  const ctx = await boot()
  await ctx.enterpriseIdentity.startSignIn(LOGIN)
  fetcher.mockClear()
  return { ctx, fetcher }
}

function notificationResponse(items: unknown[] = [ITEM]): Response {
  return Response.json({ notifications: items })
}

describe('fetchEnterpriseNotifications', () => {
  it('sends client-key and bearer headers, validates items, and joins optional callers', async () => {
    const fetcher = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(notificationResponse())
      .mockResolvedValueOnce(notificationResponse([ITEM]))
    await expect(fetchEnterpriseNotifications(AUTH_BASE, 'k-fixture-client-key', 'fixture-access')).resolves.toEqual([ITEM])
    const [url, init] = fetcher.mock.calls[0]!
    expect(url).toBe(AUTH_BASE + '/notifications')
    expect(init).toMatchObject({ method: 'GET', redirect: 'error' })
    const headers = new Headers(init?.headers)
    expect(headers.get('x-dsh-client-key')).toBe('k-fixture-client-key')
    expect(headers.get('authorization')).toBe('Bearer fixture-access')
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    const lifetime = new AbortController()
    await expect(fetchEnterpriseNotifications(AUTH_BASE, 'k-fixture-client-key', 'fixture-access', lifetime.signal))
      .resolves.toEqual([ITEM])
    expect(fetcher.mock.calls[1]?.[1]?.signal).toBeInstanceOf(AbortSignal)
  })

  it.each([
    ['unauthorized', 401],
    ['token_expired', 401],
    ['account_disabled', 403],
    ['password_change_required', 403],
    ['client_key_invalid', 401],
  ] as const)('maps the %s error envelope to its stable failure category', async (code, status) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ error: { code } }, { status }))
    const expected = code === 'client_key_invalid' ? 'protocol' : code
    await expect(fetchEnterpriseNotifications(AUTH_BASE, 'k', 't')).rejects.toMatchObject({
      name: 'Error',
      code: expected,
      status,
    })
  })

  it('rejects malformed success bodies and non-envelope failures as protocol errors', async () => {
    const fetcher = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(notificationResponse([{ id: 'bad' }]))
      .mockResolvedValueOnce(new Response('not json', { status: 200 }))
      .mockResolvedValueOnce(new Response('not json', { status: 500 }))
    for (let index = 0; index < 3; index++) {
      await expect(fetchEnterpriseNotifications(AUTH_BASE, 'k', 't')).rejects.toMatchObject({
        code: 'protocol',
      })
    }
    expect(fetcher).toHaveBeenCalledTimes(3)
  })

  it('maps transport failures to network and caller aborts to AbortError', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('fetch failed'))
    await expect(fetchEnterpriseNotifications(AUTH_BASE, 'k', 't')).rejects.toMatchObject({ code: 'network' })

    const preAborted = new AbortController()
    preAborted.abort()
    const fetcher = vi.spyOn(globalThis, 'fetch')
    fetcher.mockClear()
    await expect(fetchEnterpriseNotifications(AUTH_BASE, 'k', 't', preAborted.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetcher).not.toHaveBeenCalled()

    const controller = new AbortController()
    fetcher.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => { reject(new DOMException('aborted', 'AbortError')) })
    }))
    const pending = fetchEnterpriseNotifications(AUTH_BASE, 'k', 't', controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('EnterpriseIdentity.listNotifications', () => {
  it('returns an empty list while signed out and fetches with signal when signed in', async () => {
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ companies: COMPANY_OPTIONS }))
    const ctx = await boot()
    await expect(ctx.enterpriseIdentity.listNotifications()).resolves.toEqual([])
    expect(fetcher).toHaveBeenCalledTimes(1)

    fetcher.mockResolvedValueOnce(Response.json(FULL)).mockResolvedValueOnce(notificationResponse())
    await ctx.enterpriseIdentity.startSignIn(LOGIN)
    fetcher.mockClear()
    fetcher.mockResolvedValueOnce(notificationResponse())
    const signal = new AbortController().signal
    await expect(ctx.enterpriseIdentity.listNotifications(signal)).resolves.toEqual([ITEM])
    expect(fetcher.mock.calls[0]?.[0]).toBe(AUTH_BASE + '/notifications')
    const headers = new Headers(fetcher.mock.calls[0]?.[1]?.headers)
    expect(headers.get('x-dsh-client-key')).toBe('k-fixture-client-key')
    expect(headers.get('authorization')).toBe('Bearer fixture-access')
    expect(fetcher.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal)
  })

  it('rejects an already-aborted caller before any notification request', async () => {
    const { ctx, fetcher } = await signedInContext()
    const signal = new AbortController()
    signal.abort()
    await expect(ctx.enterpriseIdentity.listNotifications(signal.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it.each(['unauthorized', 'token_expired'] as const)('refreshes once after a %s refusal and retries', async (code) => {
    const { ctx, fetcher } = await signedInContext()
    fetcher
      .mockResolvedValueOnce(Response.json({ error: { code } }, { status: 401 }))
      .mockResolvedValueOnce(Response.json(ROTATED))
      .mockResolvedValueOnce(notificationResponse())
    await expect(ctx.enterpriseIdentity.listNotifications()).resolves.toEqual([ITEM])
    expect(fetcher.mock.calls.map(call => call[0])).toEqual([
      AUTH_BASE + '/notifications',
      AUTH_BASE + '/refresh',
      AUTH_BASE + '/notifications',
    ])
    expect(new Headers(fetcher.mock.calls[2]?.[1]?.headers).get('authorization')).toBe('Bearer fixture-renewed-access')
    expect(await ctx.credentials.readRecord(KEY)).toMatchObject({ payload: { refreshToken: 'fixture-renewed-refresh' } })
  })

  it('fails with a network identity error after a second refusal and for protocol or transport failures', async () => {
    const { ctx, fetcher } = await signedInContext()
    fetcher
      .mockResolvedValueOnce(Response.json({ error: { code: 'token_expired' } }, { status: 401 }))
      .mockResolvedValueOnce(Response.json(ROTATED))
      .mockResolvedValueOnce(Response.json({ error: { code: 'unauthorized' } }, { status: 401 }))
    await expect(ctx.enterpriseIdentity.listNotifications()).rejects.toEqual(new EnterpriseIdentityError('network'))
    fetcher.mockResolvedValueOnce(notificationResponse([{ id: 'bad' }]))
    await expect(ctx.enterpriseIdentity.listNotifications()).rejects.toEqual(new EnterpriseIdentityError('network'))
    fetcher.mockRejectedValueOnce(new TypeError('fetch failed'))
    await expect(ctx.enterpriseIdentity.listNotifications()).rejects.toEqual(new EnterpriseIdentityError('network'))
  })

  it('removes the local grant and returns empty on an account_disabled refusal', async () => {
    const { ctx, fetcher } = await signedInContext()
    fetcher.mockResolvedValueOnce(Response.json({ error: { code: 'account_disabled' } }, { status: 403 }))
    await expect(ctx.enterpriseIdentity.listNotifications()).resolves.toEqual([])
    expect(await ctx.credentials.readRecord(KEY)).toBeUndefined()
  })

  it('removes the local grant and returns empty on a password_change_required refusal', async () => {
    const { ctx, fetcher } = await signedInContext()
    fetcher.mockResolvedValueOnce(Response.json({ error: { code: 'password_change_required' } }, { status: 403 }))
    await expect(ctx.enterpriseIdentity.listNotifications()).resolves.toEqual([])
    expect(await ctx.credentials.readRecord(KEY)).toBeUndefined()
    expect(ctx.enterpriseIdentity.getState()).toMatchObject({
      status: 'signed-out', profile: null, attempt: { phase: 'failed', errorCode: 'session-expired' },
    })
  })

  it('returns empty when the account signs out while a notification request is in flight', async () => {
    const { ctx, fetcher } = await signedInContext()
    const pending = deferred<Response>()
    fetcher.mockImplementation((url) => {
      if (url === AUTH_BASE + '/logout') return Promise.resolve(new Response(null, { status: 204 }))
      return pending.promise
    })
    const listing = ctx.enterpriseIdentity.listNotifications()
    await vi.waitFor(() => { expect(fetcher).toHaveBeenCalledTimes(1) })
    await ctx.enterpriseIdentity.signOut()
    pending.resolve(notificationResponse())
    await expect(listing).resolves.toEqual([])
  })

  it('returns empty while sign-out is removing credentials and when a refresh loses the session', async () => {
    const { ctx, fetcher } = await signedInContext()
    const deletion = deferred<undefined>()
    vi.spyOn(ctx.credentials, 'deleteRecord').mockImplementationOnce(() => deletion.promise)
    const signingOut = ctx.enterpriseIdentity.signOut()
    await expect(ctx.enterpriseIdentity.listNotifications()).resolves.toEqual([])
    expect(fetcher).not.toHaveBeenCalled()
    deletion.resolve(undefined)
    await signingOut

    fetcher.mockReset()
    fetcher
      .mockResolvedValueOnce(Response.json({ companies: COMPANY_OPTIONS }))
      .mockResolvedValueOnce(Response.json({ ...FULL, accessExpiresAt: Date.now() + 1_000 }))
    const near = await boot()
    await near.enterpriseIdentity.startSignIn(LOGIN)
    fetcher.mockReset()
    fetcher.mockImplementation((url, init) => {
      if (url === AUTH_BASE + '/logout') return Promise.resolve(Response.json({}))
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => { reject(new DOMException('aborted', 'AbortError')) })
      })
    })
    const listing = near.enterpriseIdentity.listNotifications()
    await vi.waitFor(() => { expect(fetcher.mock.calls.some(call => call[0] === AUTH_BASE + '/refresh')).toBe(true) })
    await near.enterpriseIdentity.signOut()
    await expect(listing).resolves.toEqual([])
  })

  it('rethrows a non-notification abort and returns empty when sign-out wins a refusal refresh', async () => {
    const { ctx, fetcher } = await signedInContext()
    fetcher.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => { reject(new DOMException('aborted', 'AbortError')) })
    }))
    const controller = new AbortController()
    const pending = ctx.enterpriseIdentity.listNotifications(controller.signal)
    await vi.waitFor(() => { expect(fetcher).toHaveBeenCalledTimes(1) })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })

    const refusal = await signedInContext()
    refusal.fetcher.mockImplementation((url, init) => {
      if (url === AUTH_BASE + '/logout') return Promise.resolve(new Response(null, { status: 204 }))
      if (url === AUTH_BASE + '/notifications') return Promise.resolve(Response.json({ error: { code: 'unauthorized' } }, { status: 401 }))
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => { reject(new DOMException('aborted', 'AbortError')) })
      })
    })
    const listing = refusal.ctx.enterpriseIdentity.listNotifications()
    await vi.waitFor(() => { expect(refusal.fetcher.mock.calls.some(call => call[0] === AUTH_BASE + '/refresh')).toBe(true) })
    await refusal.ctx.enterpriseIdentity.signOut()
    await expect(listing).resolves.toEqual([])
  })

  it('propagates a non-signed-out token failure while reading notifications', async () => {
    const fetcher = vi.spyOn(globalThis, 'fetch')
    fetcher
      .mockResolvedValueOnce(Response.json({ companies: COMPANY_OPTIONS }))
      .mockResolvedValueOnce(Response.json({ ...FULL, accessExpiresAt: Date.now() + 1_000 }))
      .mockRejectedValueOnce(new TypeError('refresh offline'))
    const ctx = await boot()
    await ctx.enterpriseIdentity.startSignIn(LOGIN)
    fetcher.mockClear()
    fetcher.mockRejectedValueOnce(new TypeError('refresh offline'))
    await expect(ctx.enterpriseIdentity.listNotifications()).rejects.toEqual(new EnterpriseIdentityError('network'))
  })
})
