import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local'
import EnterpriseIdentity from '../src/index.ts'
import { revokeOnceBounded } from '../src/logout.ts'

const AUTH_BASE = 'https://auth.intra.test/auth'
const KEY = credentialKey('identity-enterprise', 'default')
const FIRST_PROFILE = {
  userId: 'usr_0123456789abcdef0123456789abcdef',
  username: 'fixture-first-user',
  employeeNo: '009527',
  displayName: 'First test user',
  company: 'Test company',
  department: 'Test department',
}
const FIRST = {
  ...FIRST_PROFILE,
  accessToken: 'fixture-first-access',
  accessExpiresAt: 4_100_000_000_000,
  refreshToken: 'fixture-first-refresh',
  refreshExpiresAt: 4_102_000_000_000,
  mustChangePassword: false,
}
const SECOND = {
  ...FIRST,
  userId: 'usr_fedcba9876543210fedcba9876543210',
  username: 'fixture-second-user',
  displayName: 'Second test user',
  accessToken: 'fixture-second-access',
  refreshToken: 'fixture-second-refresh',
}
const LOGIN = { username: FIRST.username, password: 'fixture-login-password' }
const COMPANY_OPTIONS = [{ id: 'cmp_fixture', name: 'Test company' }]
const companiesResponse = (): Response => Response.json({ companies: COMPANY_OPTIONS })
const CANCELLATION = { kind: 'hook', reason: 'enterprise-identity/signed-out' }
const FIRST_LOGOUT = {
  method: 'POST',
  body: '{"refreshToken":"fixture-first-refresh"}',
  redirect: 'error',
}

function task(status: 'running' | 'idle', provider?: string) {
  return {
    status,
    session: { requestContext: () => provider === undefined ? undefined : { provider } },
    cancel: vi.fn(),
  }
}

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  try {
    while (cleanups.length) await cleanups.pop()!()
  } finally {
    vi.useRealTimers()
    vi.restoreAllMocks()
  }
})

async function boot(tasks: ReturnType<typeof task>[] = [], options: { persistSession?: boolean } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-enterprise-signout-'))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  const path = join(home, '.credentials.yaml')
  const ctx = new Context()
  ctx.provide('enterpriseConfig', {
    authBase: AUTH_BASE,
    gatewayBase: 'https://gateway.intra.test/v1',
    clientKey: 'k-signout-fixture',
    models: [],
  })
  ctx.provide('agents', { list: () => tasks } as never)
  const credentials = ctx.plugin(LocalCredentialProvider, { path, watch: false })
  cleanups.push(() => credentials.dispose())
  await credentials

  const notices: unknown[][] = []
  ctx.on('credentials/record-updated', (key) => { if (key === KEY) notices.push(['stored']) })
  ctx.on('enterprise-identity/signed-out', (reason, username) => { notices.push(['signed-out', reason, username]) })
  ctx.on('enterprise-identity/session-expired', () => { notices.push(['session-expired']) })
  const identity = ctx.plugin(EnterpriseIdentity, { persistSession: options.persistSession ?? true })
  cleanups.push(() => identity.dispose())
  await identity
  await expect(ctx.enterpriseIdentity.startSignIn(LOGIN)).resolves.toMatchObject({ status: 'signed-in' })
  notices.length = 0
  return { ctx, identity, path, notices }
}

it('account-T23 signs out locally and account-T24 cancels running turns before remote revocation settles', async () => {
  const reply = Promise.withResolvers<Response>()
  const requested = Promise.withResolvers<undefined>()
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json(FIRST))
    .mockImplementationOnce((_url, init) => {
      const signal = init?.signal
      signal?.addEventListener('abort', () => { reply.reject(signal.reason) }, { once: true })
      requested.resolve(undefined)
      return reply.promise
    })
  const intranet = task('running', 'intranet')
  const other = task('running', 'another-test-route')
  const idle = task('idle', 'intranet')
  const { ctx, path, notices } = await boot([intranet, other, idle])

  try {
    await expect(ctx.enterpriseIdentity.signOut()).resolves.toMatchObject({
      status: 'signed-out', profile: null,
    })
    expect(notices).toEqual([['stored'], ['signed-out', 'user', FIRST_PROFILE.username]])
    await expect(ctx.enterpriseIdentity.accessToken()).rejects.toMatchObject({ code: 'signed-out' })
    expect(intranet.cancel).toHaveBeenCalledExactlyOnceWith(CANCELLATION, { keepInbox: true })
    expect(other.cancel).toHaveBeenCalledExactlyOnceWith(CANCELLATION, { keepInbox: true })
    expect(idle.cancel).not.toHaveBeenCalled()
    await requested.promise
    expect(fetcher).toHaveBeenCalledTimes(3)
    expect(fetcher).toHaveBeenNthCalledWith(3, AUTH_BASE + '/logout', expect.objectContaining(FIRST_LOGOUT))

    const reopened = new Context()
    const credentials = reopened.plugin(LocalCredentialProvider, { path, watch: false })
    cleanups.push(() => credentials.dispose())
    await credentials
    expect(await reopened.credentials.readRecord(KEY)).toBeUndefined()
  } finally {
    reply.resolve(new Response(null, { status: 204 }))
  }
})

it('account-T25 leaves idle agents alone when there is no running work', async () => {
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json(FIRST))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  const idle = task('idle', 'intranet')
  const { ctx, notices } = await boot([idle])

  await expect(ctx.enterpriseIdentity.signOut()).resolves.toMatchObject({ status: 'signed-out' })

  expect(idle.cancel).not.toHaveBeenCalled()
  expect(notices).toEqual([['stored'], ['signed-out', 'user', FIRST_PROFILE.username]])
})

it('account-T26 retries network and HTTP 5xx failures with capped backoff and stops on 204', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json(FIRST))
    .mockRejectedValueOnce(new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') }))
  for (let attempt = 0; attempt < 7; attempt += 1) {
    fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }))
  }
  fetcher.mockResolvedValueOnce(new Response(null, { status: 204 }))
  const { ctx, notices } = await boot()
  vi.useFakeTimers()

  await expect(ctx.enterpriseIdentity.signOut()).resolves.toMatchObject({ status: 'signed-out' })
  expect(await ctx.credentials.readRecord(KEY)).toBeUndefined()
  await vi.advanceTimersByTimeAsync(0)
  expect(fetcher).toHaveBeenCalledTimes(3)

  const delays = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]
  for (const [index, delay] of delays.entries()) {
    await vi.advanceTimersByTimeAsync(delay - 1)
    expect(fetcher).toHaveBeenCalledTimes(3 + index)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetcher).toHaveBeenCalledTimes(4 + index)
    expect(fetcher).toHaveBeenLastCalledWith(AUTH_BASE + '/logout', expect.objectContaining(FIRST_LOGOUT))
  }

  await vi.advanceTimersByTimeAsync(120_000)
  expect(fetcher).toHaveBeenCalledTimes(11)
  expect(await ctx.credentials.readRecord(KEY)).toBeUndefined()
  expect(notices).toEqual([['stored'], ['signed-out', 'user', FIRST_PROFILE.username]])
})

it('stops retrying a permanent HTTP failure', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json(FIRST))
    .mockResolvedValueOnce(Response.json({ error: { code: 'invalid_request' } }, { status: 400 }))
  const { ctx } = await boot()
  vi.useFakeTimers()

  await ctx.enterpriseIdentity.signOut()
  await vi.advanceTimersByTimeAsync(120_000)

  expect(fetcher).toHaveBeenCalledTimes(3)
  expect(await ctx.credentials.readRecord(KEY)).toBeUndefined()
})

it('account-T27 concurrent and repeated sign-out calls share one deletion and one revocation', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json(FIRST))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  const remove = vi.spyOn(LocalCredentialProvider.prototype, 'deleteRecord')
  const running = task('running', 'intranet')
  const { ctx, notices } = await boot([running])

  const views = await Promise.all([
    ctx.enterpriseIdentity.signOut(),
    ctx.enterpriseIdentity.signOut(),
  ])
  expect(views).toMatchObject([{ status: 'signed-out' }, { status: 'signed-out' }])
  await expect(ctx.enterpriseIdentity.signOut()).resolves.toMatchObject({ status: 'signed-out' })

  expect(remove).toHaveBeenCalledExactlyOnceWith(KEY)
  expect(fetcher).toHaveBeenCalledTimes(3)
  expect(fetcher).toHaveBeenLastCalledWith(AUTH_BASE + '/logout', expect.objectContaining(FIRST_LOGOUT))
  expect(running.cancel).toHaveBeenCalledExactlyOnceWith(CANCELLATION, { keepInbox: true })
  expect(notices).toEqual([['stored'], ['signed-out', 'user', FIRST_PROFILE.username]])
})

it('account-T28 a retry for the old account never revokes or changes the new login', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json(FIRST))
    .mockRejectedValueOnce(new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') }))
    .mockResolvedValueOnce(Response.json(SECOND))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  const { ctx, notices } = await boot()
  vi.useFakeTimers()

  await expect(ctx.enterpriseIdentity.signOut()).resolves.toMatchObject({ status: 'signed-out' })
  await vi.advanceTimersByTimeAsync(0)
  expect(fetcher).toHaveBeenCalledTimes(3)
  await expect(ctx.enterpriseIdentity.startSignIn({ ...LOGIN, username: SECOND.username })).resolves.toMatchObject({
    status: 'signed-in', profile: { userId: SECOND.userId },
  })
  await vi.advanceTimersByTimeAsync(1_000)

  expect(fetcher).toHaveBeenCalledTimes(5)
  expect(fetcher).toHaveBeenNthCalledWith(3, AUTH_BASE + '/logout', expect.objectContaining(FIRST_LOGOUT))
  expect(fetcher).toHaveBeenNthCalledWith(5, AUTH_BASE + '/logout', expect.objectContaining(FIRST_LOGOUT))
  await expect(ctx.enterpriseIdentity.accessToken()).resolves.toBe('fixture-second-access')
  expect(await ctx.credentials.readRecord(KEY)).toMatchObject({
    payload: { refreshToken: 'fixture-second-refresh', profile: { userId: SECOND.userId } },
  })
  expect(notices).toEqual([['stored'], ['signed-out', 'user', FIRST_PROFILE.username], ['stored']])
})

it('a late login response cannot restore credentials after sign-out', async () => {
  const started = Promise.withResolvers<AbortSignal | null | undefined>()
  const reply = Promise.withResolvers<Response>()
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json(FIRST))
    .mockImplementationOnce((_url, init) => { started.resolve(init?.signal); return reply.promise })
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  const { ctx, notices } = await boot()

  const lateLogin = ctx.enterpriseIdentity.startSignIn({ ...LOGIN, username: SECOND.username })
  try {
    const signal = await started.promise
    await expect(ctx.enterpriseIdentity.signOut()).resolves.toMatchObject({ status: 'signed-out' })
    expect(signal?.aborted).toBe(true)
  } finally {
    reply.resolve(Response.json(SECOND))
    await lateLogin
  }

  expect(fetcher).toHaveBeenCalledTimes(4)
  expect(fetcher).toHaveBeenNthCalledWith(4, AUTH_BASE + '/logout', expect.objectContaining(FIRST_LOGOUT))
  expect(await ctx.credentials.readRecord(KEY)).toBeUndefined()
  await expect(ctx.enterpriseIdentity.accessToken()).rejects.toMatchObject({ code: 'signed-out' })
  expect(notices).toEqual([['stored'], ['signed-out', 'user', FIRST_PROFILE.username]])
})

it('cancels a pending retry when the identity plugin unloads and never resumes it at startup', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json(FIRST))
    .mockRejectedValueOnce(new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') }))
  const { ctx, identity } = await boot()
  vi.useFakeTimers()

  await ctx.enterpriseIdentity.signOut()
  await vi.advanceTimersByTimeAsync(0)
  expect(fetcher).toHaveBeenCalledTimes(3)
  await identity.dispose()

  const restarted = ctx.plugin(EnterpriseIdentity, { persistSession: true })
  cleanups.push(() => restarted.dispose())
  await restarted
  await vi.advanceTimersByTimeAsync(120_000)

  // The revocation retry never resumes; the restarted provider only reloads company options.
  expect(fetcher).toHaveBeenCalledTimes(4)
  expect(await ctx.credentials.readRecord(KEY)).toBeUndefined()
  await expect(ctx.enterpriseIdentity.accessToken()).rejects.toMatchObject({ code: 'signed-out' })
})

it('account-T29 default in-memory sign-out clears the memory grant without touching credential storage', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json(FIRST))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  const { ctx, path, notices } = await boot([], { persistSession: false })

  await expect(ctx.enterpriseIdentity.signOut()).resolves.toMatchObject({ status: 'signed-out', profile: null })
  await vi.waitFor(() => { expect(fetcher).toHaveBeenCalledTimes(3) })
  expect(fetcher).toHaveBeenNthCalledWith(3, AUTH_BASE + '/logout', expect.objectContaining(FIRST_LOGOUT))
  expect(notices).toEqual([['signed-out', 'user', FIRST_PROFILE.username]])
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(ctx.enterpriseIdentity.accessToken()).rejects.toMatchObject({ code: 'signed-out' })
  await expect(ctx.enterpriseIdentity.signOut()).resolves.toMatchObject({ status: 'signed-out' })
  expect(fetcher).toHaveBeenCalledTimes(3)
})

it('dispose revokes an active in-memory grant once with a bounded request', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json(FIRST))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  const { identity, path } = await boot([], { persistSession: false })

  await identity.dispose()

  expect(fetcher).toHaveBeenCalledTimes(3)
  expect(fetcher).toHaveBeenNthCalledWith(3, AUTH_BASE + '/logout', expect.objectContaining({
    method: 'POST', body: '{"refreshToken":"fixture-first-refresh"}', redirect: 'error',
  }))
  expect(fetcher.mock.calls[2]?.[1]?.signal).toBeInstanceOf(AbortSignal)
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('revokeOnceBounded sends one request, cancels response bodies, and ignores network or timeout failures', async () => {
  const cancel = vi.fn(() => Promise.reject(new Error('cancel failed')))
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { status: 200 }))
    .mockRejectedValueOnce(new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') }))
  await expect(revokeOnceBounded(AUTH_BASE, 'fixture-bounded-refresh')).resolves.toBeUndefined()
  await expect(revokeOnceBounded(AUTH_BASE, 'fixture-bounded-refresh')).resolves.toBeUndefined()
  await expect(revokeOnceBounded(AUTH_BASE, 'fixture-bounded-refresh')).resolves.toBeUndefined()
  await vi.waitFor(() => { expect(cancel).toHaveBeenCalledOnce() })
  expect(fetcher).toHaveBeenNthCalledWith(1, AUTH_BASE + '/logout', expect.objectContaining({
    method: 'POST', body: '{"refreshToken":"fixture-bounded-refresh"}', redirect: 'error',
  }))
  expect(fetcher.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal)
  fetcher.mockImplementationOnce((_url, init) => new Promise<Response>((_resolve, reject) => {
    const reason: unknown = init?.signal?.reason
    init?.signal?.addEventListener('abort', () => { reject(reason instanceof Error ? reason : new Error('aborted')) })
  }))
  await expect(revokeOnceBounded(AUTH_BASE, 'fixture-bounded-refresh', 25)).resolves.toBeUndefined()
  await expect(revokeOnceBounded('http://insecure.test/auth', 'fixture-bounded-refresh')).resolves.toBeUndefined()
})
