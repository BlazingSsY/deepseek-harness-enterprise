import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { credentialKey, type GrantRecord } from '@deepseek-ai/dsh-credentials'
import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local'
import EnterpriseIdentity, { type EnterpriseAccountView } from '../src/index.ts'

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
const ROTATED = {
  ...PROFILE,
  displayName: '更新后的账户名',
  accessToken: 'fixture-access-2',
  accessExpiresAt: 4_100_000_000_000,
  refreshToken: 'fixture-refresh-2',
  refreshExpiresAt: 4_102_000_000_000,
  mustChangePassword: false,
}
const STORED = {
  version: 1,
  authBase: AUTH_BASE,
  refreshToken: 'fixture-refresh-1',
  refreshExpiresAt: 4_101_000_000_000,
  profile: PROFILE,
}
const OTHER_ACCOUNT = {
  ...ROTATED,
  userId: 'usr_fedcba9876543210fedcba9876543210',
  username: 'E10002',
  accessToken: 'fixture-other-access',
  refreshToken: 'fixture-other-refresh',
}
const LEGACY_STORED = {
  ...STORED,
  profile: {
    userId: PROFILE.userId,
    username: PROFILE.username,
    displayName: PROFILE.displayName,
    company: PROFILE.company,
    department: PROFILE.department,
  },
}
const INPUT = { username: PROFILE.username, password: 'fixture-login-password' }
const COMPANY_OPTIONS = [{ id: 'cmp_fixture', name: '示例公司' }]
const companiesResponse = (): Response => Response.json({ companies: COMPANY_OPTIONS })

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()!()
})

async function boot(stored?: typeof STORED, persistSession = true) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-enterprise-refresh-'))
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
  if (stored !== undefined) {
    await ctx.credentials.modifyRecord(KEY, () => Promise.resolve<GrantRecord>({ kind: 'grant', payload: stored }))
  }
  const signedIn = vi.fn()
  ctx.on('enterprise-identity/signed-in', signedIn)
  const identity = ctx.plugin(EnterpriseIdentity, { persistSession })
  cleanups.push(() => identity.dispose())
  await identity
  return { ctx, path, signedIn }
}

async function settled(ctx: Context): Promise<EnterpriseAccountView> {
  for await (const view of ctx.enterpriseIdentity.watch(AbortSignal.timeout(4_000))) {
    if (view.attempt?.phase === 'succeeded' || view.attempt?.phase === 'failed') return view
  }
  throw new Error('Expected a settled refresh attempt')
}

function rejectedRefresh(code = 'refresh_token_invalid', status = 401): Response {
  return Response.json({ error: { code } }, { status })
}

it('account-T8 starts the Host before the request settles and rotates the saved grant', async () => {
  const response = Promise.withResolvers<Response>()
  const fetcher = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(response.promise)
  const { ctx, path, signedIn } = await boot(STORED)
  const updates = ctx.enterpriseIdentity.watch(new AbortController().signal)[Symbol.asyncIterator]()
  try {
    expect((await updates.next()).value).toMatchObject({
      attempt: { phase: 'initializing' }, profile: null,
    })
    expect(signedIn).not.toHaveBeenCalled()
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(AUTH_BASE + '/refresh', expect.objectContaining({
      method: 'POST', body: '{"refreshToken":"fixture-refresh-1"}', redirect: 'error',
    }))
    response.resolve(Response.json(ROTATED))
    expect(await settled(ctx)).toMatchObject({
      status: 'signed-in', attempt: { phase: 'succeeded' }, profile: { displayName: '更新后的账户名' },
    })
    await expect(ctx.enterpriseIdentity.accessToken()).resolves.toBe('fixture-access-2')
    expect(signedIn).toHaveBeenCalledExactlyOnceWith({ ...PROFILE, displayName: '更新后的账户名' })

    const restarted = new Context()
    const reopened = restarted.plugin(LocalCredentialProvider, { path, watch: false })
    cleanups.push(() => reopened.dispose())
    await reopened
    expect(await restarted.credentials.readRecord(KEY)).toEqual({
      kind: 'grant',
      payload: {
        version: 1,
        authBase: AUTH_BASE,
        refreshToken: 'fixture-refresh-2',
        refreshExpiresAt: 4_102_000_000_000,
        profile: { ...PROFILE, displayName: '更新后的账户名' },
      },
    })
  } finally {
    await updates.return?.()
  }
})

it('falls back to an empty employee number for legacy saved grants and older servers', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ ...ROTATED, employeeNo: 9527 }))
  const { ctx, signedIn } = await boot(LEGACY_STORED as typeof STORED)
  expect(await settled(ctx)).toMatchObject({
    status: 'signed-in', profile: { displayName: '更新后的账户名', employeeNo: '' }, attempt: { phase: 'succeeded' },
  })
  expect(signedIn).toHaveBeenCalledExactlyOnceWith({ ...PROFILE, displayName: '更新后的账户名', employeeNo: '' })
})

it('removes a grant issued for a different authentication base before making any request', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(ROTATED))
  const { ctx } = await boot({ ...STORED, authBase: 'https://other.intra.test/auth' })
  // The only traffic is the credential-free public company options request for the new base.
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(fetcher).toHaveBeenNthCalledWith(1, AUTH_BASE + '/companies', expect.objectContaining({ method: 'GET' }))
  expect(await ctx.credentials.readRecord(KEY)).toBeUndefined()
  await expect(ctx.enterpriseIdentity.accessToken()).rejects.toMatchObject({ code: 'signed-out' })
})

it.each([
  ['refresh_token_invalid', 401, 'session-expired'],
  ['account_disabled', 403, 'account-disabled'],
  ['password_change_required', 403, 'session-expired'],
] as const)('account-T9 deletes the stored grant on %s', async (code, status, errorCode) => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(rejectedRefresh(code, status))
  const { ctx, signedIn } = await boot({ ...STORED, refreshExpiresAt: Date.now() - 60_000 })
  expect(await settled(ctx)).toMatchObject({
    status: 'signed-out', profile: null, attempt: { phase: 'failed', errorCode },
  })
  expect(await ctx.credentials.readRecord(KEY)).toBeUndefined()
  expect(signedIn).not.toHaveBeenCalled()
})

it('account-T10 retains the grant on a startup network error and retries using the same credential', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockRejectedValueOnce(new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') }))
    .mockResolvedValueOnce(Response.json(ROTATED))
  const { ctx } = await boot(STORED)
  expect(await settled(ctx)).toMatchObject({
    status: 'signed-out', canRetryStartupRefresh: true,
    attempt: { phase: 'failed', errorCode: 'auth-unreachable' },
  })
  expect(await ctx.credentials.readRecord(KEY)).toEqual({ kind: 'grant', payload: STORED })
  expect(fetcher).toHaveBeenCalledTimes(1)

  const recovered = await ctx.enterpriseIdentity.retryStartupRefresh()
  expect(recovered).toMatchObject({ status: 'signed-in', attempt: { phase: 'succeeded' } })
  expect(recovered.canRetryStartupRefresh).not.toBe(true)
  expect(fetcher).toHaveBeenNthCalledWith(2, AUTH_BASE + '/refresh', expect.objectContaining({
    method: 'POST', body: '{"refreshToken":"fixture-refresh-1"}',
  }))
  expect(await ctx.credentials.readRecord(KEY)).toMatchObject({ payload: { refreshToken: 'fixture-refresh-2' } })
})

it.each(['success', 'rejection'])('account-T11 ignores an old refresh %s after a new login commits', async (result) => {
  const started = Promise.withResolvers<AbortSignal | null | undefined>()
  const response = Promise.withResolvers<Response>()
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json({ ...ROTATED, accessExpiresAt: Date.now() - 1 }))
    .mockImplementationOnce((_url, init) => { started.resolve(init?.signal); return response.promise })
    .mockResolvedValueOnce(Response.json(OTHER_ACCOUNT))
  const { ctx, signedIn } = await boot()
  await ctx.enterpriseIdentity.startSignIn(INPUT)

  const obsolete = expect(ctx.enterpriseIdentity.accessToken()).rejects.toMatchObject({ code: 'signed-out' })
  const signal = await started.promise
  await expect(ctx.enterpriseIdentity.startSignIn({ ...INPUT, username: OTHER_ACCOUNT.username })).resolves.toMatchObject({
    status: 'signed-in', profile: { userId: OTHER_ACCOUNT.userId, username: OTHER_ACCOUNT.username },
  })
  expect(signal?.aborted).toBe(true)
  response.resolve(result === 'success' ? Response.json(ROTATED) : rejectedRefresh())
  await obsolete

  await expect(ctx.enterpriseIdentity.accessToken()).resolves.toBe('fixture-other-access')
  expect(await ctx.credentials.readRecord(KEY)).toMatchObject({ payload: { refreshToken: 'fixture-other-refresh' } })
  expect(signedIn).toHaveBeenCalledTimes(2)
  expect(fetcher).toHaveBeenCalledTimes(4)
})

it('account-T12 parallel accessToken calls share one rotation and both receive the new token', async () => {
  const started = Promise.withResolvers<undefined>()
  const response = Promise.withResolvers<Response>()
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json({
      ...ROTATED, accessExpiresAt: Date.now() - 1, refreshToken: 'fixture-refresh-1',
    }))
    .mockImplementationOnce(() => { started.resolve(undefined); return response.promise })
  const { ctx } = await boot()
  await ctx.enterpriseIdentity.startSignIn(INPUT)

  const first = ctx.enterpriseIdentity.accessToken()
  const second = ctx.enterpriseIdentity.accessToken()
  await started.promise
  expect(fetcher).toHaveBeenCalledTimes(3)
  expect(fetcher).toHaveBeenNthCalledWith(3, AUTH_BASE + '/refresh', expect.objectContaining({
    method: 'POST', body: '{"refreshToken":"fixture-refresh-1"}',
  }))
  response.resolve(Response.json(ROTATED))

  await expect(Promise.all([first, second])).resolves.toEqual(['fixture-access-2', 'fixture-access-2'])
  expect(fetcher).toHaveBeenCalledTimes(3)
  expect(await ctx.credentials.readRecord(KEY)).toMatchObject({ payload: { refreshToken: 'fixture-refresh-2' } })
})

it('account-T58 refreshes an in-memory session from memory without writing credentials', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json({
      ...ROTATED, accessToken: 'fixture-login-access', refreshToken: 'fixture-login-refresh', accessExpiresAt: Date.now() + 1,
    }))
    .mockResolvedValueOnce(Response.json({
      ...ROTATED, accessToken: 'fixture-memory-rotated-access', refreshToken: 'fixture-memory-rotated-refresh',
    }))
  const { ctx, path } = await boot(undefined, false)

  await ctx.enterpriseIdentity.startSignIn(INPUT)
  await expect(ctx.enterpriseIdentity.accessToken()).resolves.toBe('fixture-memory-rotated-access')
  await expect(ctx.enterpriseIdentity.accessToken()).resolves.toBe('fixture-memory-rotated-access')

  expect(fetcher).toHaveBeenCalledTimes(3)
  expect(fetcher).toHaveBeenNthCalledWith(3, AUTH_BASE + '/refresh', expect.objectContaining({
    method: 'POST', body: '{"refreshToken":"fixture-login-refresh"}',
  }))
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(ctx.credentials.readRecord(KEY)).resolves.toBeUndefined()
})

it('maps a 403 password_change_required refresh to session-expired for an in-memory session', async () => {
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json({
      ...ROTATED, accessToken: 'fixture-login-access', refreshToken: 'fixture-login-refresh',
      accessExpiresAt: Date.now() + 1, refreshExpiresAt: Date.now() - 60_000,
    }))
    .mockResolvedValueOnce(rejectedRefresh('password_change_required', 403))
  const { ctx, path } = await boot(undefined, false)

  await ctx.enterpriseIdentity.startSignIn(INPUT)
  await expect(ctx.enterpriseIdentity.accessToken()).rejects.toMatchObject({ code: 'expired' })
  expect(ctx.enterpriseIdentity.getState()).toMatchObject({
    status: 'signed-out', profile: null, attempt: { phase: 'failed', errorCode: 'session-expired' },
  })
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(ctx.credentials.readRecord(KEY)).resolves.toBeUndefined()
})
