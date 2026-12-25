import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { credentialKey, type GrantRecord } from '@deepseek-ai/dsh-credentials'
import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local'
import EnterpriseIdentity from '../src/index.ts'

const AUTH_BASE = 'https://auth.intra.test/auth'
const KEY = credentialKey('identity-enterprise', 'default')
const PROFILE = {
  userId: 'usr_0123456789abcdef0123456789abcdef',
  username: 'E10001',
  employeeNo: '009527',
  displayName: '张三',
  company: '示例公司',
  department: '研发部',
}
const FIRST = {
  ...PROFILE,
  accessToken: 'fixture-first-access',
  accessExpiresAt: 4_100_000_000_000,
  refreshToken: 'fixture-first-refresh',
  refreshExpiresAt: 4_102_000_000_000,
  mustChangePassword: false,
}
const ROTATED = { ...FIRST, accessToken: 'fixture-rotated-access', refreshToken: 'fixture-rotated-refresh' }
const OTHER = {
  ...FIRST,
  userId: 'usr_fedcba9876543210fedcba9876543210',
  username: 'E10002',
  accessToken: 'fixture-other-access',
  refreshToken: 'fixture-other-refresh',
}
const INPUT = { username: PROFILE.username, password: 'fixture-login-password' }
const COMPANY_OPTIONS = [{ id: 'cmp_fixture', name: '示例公司' }]
const companiesResponse = (): Response => Response.json({ companies: COMPANY_OPTIONS })

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()!()
})

async function boot(persistSession = true) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-enterprise-expiry-'))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  const path = join(home, '.credentials.yaml')
  const ctx = new Context()
  ctx.provide('enterpriseConfig', {
    authBase: AUTH_BASE,
    gatewayBase: 'https://gateway.intra.test/v1',
    clientKey: 'k-fixture',
    models: [],
  })
  const credentials = ctx.plugin(LocalCredentialProvider, { path, watch: false })
  cleanups.push(() => credentials.dispose())
  await credentials
  const identity = ctx.plugin(EnterpriseIdentity, { persistSession })
  cleanups.push(() => identity.dispose())
  await identity

  const notifications: unknown[][] = []
  ctx.on('credentials/record-updated', (key) => { if (key === KEY) notifications.push(['stored']) })
  ctx.on('enterprise-identity/signed-out', (reason, username) => { notifications.push(['signed-out', reason, username]) })
  ctx.on('enterprise-identity/session-expired', () => { notifications.push(['session-expired']) })
  await ctx.enterpriseIdentity.startSignIn(INPUT)
  notifications.length = 0
  return { ctx, path, notifications }
}

async function bootWithStoredGrant() {
  const home = await mkdtemp(join(tmpdir(), 'dsh-enterprise-expiry-stored-'))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  const path = join(home, '.credentials.yaml')
  const ctx = new Context()
  ctx.provide('enterpriseConfig', {
    authBase: AUTH_BASE,
    gatewayBase: 'https://gateway.intra.test/v1',
    clientKey: 'k-fixture',
    models: [],
  })
  const credentials = ctx.plugin(LocalCredentialProvider, { path, watch: false })
  cleanups.push(() => credentials.dispose())
  await credentials
  await ctx.credentials.modifyRecord(KEY, () => Promise.resolve<GrantRecord>({
    kind: 'grant',
    payload: {
      version: 1,
      authBase: AUTH_BASE,
      refreshToken: 'fixture-stored-refresh',
      refreshExpiresAt: 4_102_000_000_000,
      profile: PROFILE,
    },
  }))
  const identity = ctx.plugin(EnterpriseIdentity, { persistSession: true })
  cleanups.push(() => identity.dispose())
  await identity
  return { ctx, path }
}

async function readView(ctx: Context) {
  const updates = ctx.enterpriseIdentity.watch(new AbortController().signal)[Symbol.asyncIterator]()
  try {
    const step = await updates.next()
    if (step.done) throw new Error('Expected an account view')
    return step.value
  } finally {
    await updates.return?.()
  }
}

function refreshRejected(code: 'refresh_token_invalid' | 'account_disabled'): Response {
  return Response.json({ error: { code } }, { status: code === 'account_disabled' ? 403 : 401 })
}

it('account-T13 a disabled gateway reply deletes the grant before emitting expiry notifications', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json(FIRST))
  const { ctx, path, notifications } = await boot()
  const token = await ctx.enterpriseIdentity.accessToken()

  await ctx.enterpriseIdentity.invalidateAccessToken(token, 'account_disabled')

  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(await readView(ctx)).toMatchObject({
    status: 'signed-out', profile: null, attempt: { phase: 'failed', errorCode: 'account-disabled' },
  })
  expect(notifications).toEqual([
    ['stored'], ['signed-out', 'disabled', PROFILE.username], ['session-expired'],
  ])
  const reopened = new Context()
  const credentials = reopened.plugin(LocalCredentialProvider, { path, watch: false })
  cleanups.push(() => credentials.dispose())
  await credentials
  expect(await reopened.credentials.readRecord(KEY)).toBeUndefined()
  await expect(ctx.enterpriseIdentity.accessToken()).rejects.toMatchObject({ code: 'signed-out' })
})

it.each(['token_expired', 'unauthorized', undefined] as const)(
  'account-T14 refreshes once for a gateway refusal (%s) before the caller retries',
  async (serverCode) => {
    const fetcher = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(companiesResponse())
      .mockResolvedValueOnce(Response.json(FIRST))
      .mockResolvedValueOnce(Response.json(ROTATED))
    const { ctx, notifications } = await boot()
    const token = await ctx.enterpriseIdentity.accessToken()

    await ctx.enterpriseIdentity.invalidateAccessToken(token, serverCode)

    expect(fetcher).toHaveBeenCalledTimes(3)
    expect(fetcher).toHaveBeenNthCalledWith(3, AUTH_BASE + '/refresh', expect.objectContaining({
      method: 'POST', body: '{"refreshToken":"fixture-first-refresh"}',
    }))
    await expect(ctx.enterpriseIdentity.accessToken()).resolves.toBe('fixture-rotated-access')
    expect(await ctx.credentials.readRecord(KEY)).toMatchObject({ payload: { refreshToken: 'fixture-rotated-refresh' } })
    expect(await readView(ctx)).toMatchObject({ status: 'signed-in', profile: PROFILE })
    expect(notifications).toEqual([['stored']])
  },
)

it.each([
  ['refresh_token_invalid', 'revoked', 'session-revoked'],
  ['account_disabled', 'disabled', 'account-disabled'],
] as const)('account-T15 parallel 401 replies share the refresh rejected as %s and one expiry', async (code, reason, errorCode) => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json(FIRST))
    .mockResolvedValueOnce(refreshRejected(code))
  const { ctx, notifications } = await boot()
  const token = await ctx.enterpriseIdentity.accessToken()
  const remove = vi.spyOn(LocalCredentialProvider.prototype, 'deleteRecord')

  await Promise.all([
    ctx.enterpriseIdentity.invalidateAccessToken(token, 'unauthorized'),
    ctx.enterpriseIdentity.invalidateAccessToken(token, 'token_expired'),
    ctx.enterpriseIdentity.invalidateAccessToken(token),
  ])

  expect(fetcher).toHaveBeenCalledTimes(3)
  expect(remove).toHaveBeenCalledExactlyOnceWith(KEY)
  expect(await ctx.credentials.readRecord(KEY)).toBeUndefined()
  expect(await readView(ctx)).toMatchObject({ status: 'signed-out', attempt: { phase: 'failed', errorCode } })
  expect(notifications).toEqual([['stored'], ['signed-out', reason, PROFILE.username], ['session-expired']])
})

it('account-T16 three parallel disabled replies share one cleanup and skip refresh', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json(FIRST))
  const { ctx, notifications } = await boot()
  const token = await ctx.enterpriseIdentity.accessToken()
  const remove = vi.spyOn(LocalCredentialProvider.prototype, 'deleteRecord')

  await Promise.all([
    ctx.enterpriseIdentity.invalidateAccessToken(token, 'account_disabled'),
    ctx.enterpriseIdentity.invalidateAccessToken(token, 'account_disabled'),
    ctx.enterpriseIdentity.invalidateAccessToken(token, 'account_disabled'),
  ])

  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(remove).toHaveBeenCalledExactlyOnceWith(KEY)
  expect(notifications).toEqual([['stored'], ['signed-out', 'disabled', PROFILE.username], ['session-expired']])
  expect(await ctx.credentials.readRecord(KEY)).toBeUndefined()
})

it.each(['unauthorized', 'account_disabled'] as const)(
  'account-T17 a late %s reply for the previous login leaves the new account signed in',
  async (serverCode) => {
    const fetcher = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(companiesResponse())
      .mockResolvedValueOnce(Response.json(FIRST))
      .mockResolvedValueOnce(Response.json(OTHER))
    const { ctx, notifications } = await boot()
    const oldToken = await ctx.enterpriseIdentity.accessToken()
    await ctx.enterpriseIdentity.startSignIn({ ...INPUT, username: OTHER.username })

    await ctx.enterpriseIdentity.invalidateAccessToken(oldToken, serverCode)

    expect(fetcher).toHaveBeenCalledTimes(3)
    await expect(ctx.enterpriseIdentity.accessToken()).resolves.toBe('fixture-other-access')
    expect(await ctx.credentials.readRecord(KEY)).toMatchObject({ payload: { refreshToken: 'fixture-other-refresh' } })
    expect(notifications).toEqual([['stored']])
  },
)

it('account-T14 keeps the saved refresh token when a gateway 401 refresh hits a transient outage', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json(FIRST))
    .mockRejectedValueOnce(new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') }))
    .mockResolvedValueOnce(Response.json(ROTATED))
  const { ctx, notifications } = await boot()
  const token = await ctx.enterpriseIdentity.accessToken()

  await ctx.enterpriseIdentity.invalidateAccessToken(token, 'unauthorized')

  // A transient outage keeps the session and the persisted refresh token: no signed-out.
  expect(ctx.enterpriseIdentity.getState()).toMatchObject({ status: 'signed-in', profile: PROFILE })
  expect(await ctx.credentials.readRecord(KEY)).toMatchObject({ payload: { refreshToken: 'fixture-first-refresh' } })
  expect(notifications).toEqual([])

  // Once the network recovers, accessToken() retries with the retained refresh token.
  await expect(ctx.enterpriseIdentity.accessToken()).resolves.toBe('fixture-rotated-access')
  expect(fetcher).toHaveBeenNthCalledWith(4, AUTH_BASE + '/refresh', expect.objectContaining({
    method: 'POST', body: '{"refreshToken":"fixture-first-refresh"}',
  }))
  expect(await ctx.credentials.readRecord(KEY)).toMatchObject({ payload: { refreshToken: 'fixture-rotated-refresh' } })
  expect(notifications).toEqual([['stored']])
})

it('account-T17 a failed refresh started by an old 401 cannot expire a newer login', async () => {
  const started = Promise.withResolvers<undefined>()
  const response = Promise.withResolvers<Response>()
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json(FIRST))
    .mockImplementationOnce(() => { started.resolve(undefined); return response.promise })
    .mockResolvedValueOnce(Response.json(OTHER))
  const { ctx, notifications } = await boot()
  const token = await ctx.enterpriseIdentity.accessToken()

  const old = ctx.enterpriseIdentity.invalidateAccessToken(token, 'unauthorized')
  await Promise.race([started.promise, old.then(() => { throw new Error('Expected the old 401 to start a refresh') })])
  await ctx.enterpriseIdentity.startSignIn({ ...INPUT, username: OTHER.username })
  response.resolve(refreshRejected('refresh_token_invalid'))
  await old

  expect(fetcher).toHaveBeenCalledTimes(4)
  await expect(ctx.enterpriseIdentity.accessToken()).resolves.toBe('fixture-other-access')
  expect(await ctx.credentials.readRecord(KEY)).toMatchObject({ payload: { refreshToken: 'fixture-other-refresh' } })
  expect(notifications).toEqual([['stored']])
})

it('account-T18 a password_change_required gateway reply expires an in-memory session immediately', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json(FIRST))
  const { ctx, path, notifications } = await boot(false)
  const token = await ctx.enterpriseIdentity.accessToken()

  await ctx.enterpriseIdentity.invalidateAccessToken(token, 'password_change_required')

  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(await readView(ctx)).toMatchObject({
    status: 'signed-out', profile: null, attempt: { phase: 'failed', errorCode: 'session-expired' },
  })
  expect(ctx.enterpriseIdentity.profile).toBeUndefined()
  expect(notifications).toEqual([['signed-out', 'expired', PROFILE.username], ['session-expired']])
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(ctx.enterpriseIdentity.accessToken()).rejects.toMatchObject({ code: 'signed-out' })
  await expect(ctx.enterpriseIdentity.signOut()).resolves.toMatchObject({ status: 'signed-out' })
  expect(fetcher).toHaveBeenCalledTimes(2)
})

it('account-T19 accessToken joins an active refresh and resolves with the rotated token', async () => {
  const response = Promise.withResolvers<Response>()
  const fetcher = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(response.promise)
  const { ctx } = await bootWithStoredGrant()
  await vi.waitFor(() => { expect(fetcher).toHaveBeenCalledTimes(1) })
  Reflect.set(ctx.enterpriseIdentity, 'session', {
    status: 'signed-in',
    profile: PROFILE,
    accessToken: 'fixture-stale-access',
    accessExpiresAt: Date.now() - 1,
  })

  let settled = false
  const waiting = ctx.enterpriseIdentity.accessToken()
  void waiting.then(() => { settled = true }, () => { settled = true })
  await Promise.resolve()
  await Promise.resolve()
  expect(settled).toBe(false)
  expect(fetcher).toHaveBeenCalledTimes(1)

  response.resolve(Response.json(ROTATED))
  await expect(waiting).resolves.toBe('fixture-rotated-access')
  await expect(ctx.enterpriseIdentity.accessToken()).resolves.toBe('fixture-rotated-access')
  expect(fetcher).toHaveBeenCalledTimes(1)
})

it('account-T19 keeps rejecting during non-refresh attempts and an active refresh without an in-flight promise', async () => {
  const started = Promise.withResolvers<undefined>()
  const response = Promise.withResolvers<Response>()
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json(FIRST))
    .mockImplementationOnce(() => { started.resolve(undefined); return response.promise })
  const { ctx } = await boot()
  const stored = Reflect.get(ctx.enterpriseIdentity, 'session') as Record<string, unknown>
  Reflect.set(ctx.enterpriseIdentity, 'session', { ...stored, accessExpiresAt: Date.now() - 1 })

  Reflect.set(ctx.enterpriseIdentity, 'active', {
    endpoint: 'refresh',
    controller: new AbortController(),
    view: { attemptId: 'manual', phase: 'initializing' },
  })
  await expect(ctx.enterpriseIdentity.accessToken()).rejects.toMatchObject({ code: 'expired' })
  Reflect.set(ctx.enterpriseIdentity, 'active', undefined)

  const pending = ctx.enterpriseIdentity.startSignIn(INPUT)
  await started.promise
  await expect(ctx.enterpriseIdentity.accessToken()).rejects.toMatchObject({ code: 'expired' })
  response.resolve(Response.json(ROTATED))
  await pending
  expect(fetcher).toHaveBeenCalledTimes(3)
})
