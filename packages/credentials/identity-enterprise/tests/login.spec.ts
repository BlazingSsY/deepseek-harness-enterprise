import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { credentialKey, type GrantRecord } from '@deepseek-ai/dsh-credentials'
import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local'
import EnterpriseIdentity from '../src/index.ts'

const AUTH_BASE = 'https://auth.intra.test/auth'
const LOGIN = { username: 'E10001', password: ' fixture-login-password ' }
const CHANGE = { oldPassword: 'fixture-initial-password', newPassword: 'fixture-new-password' }
const COMPANY_OPTIONS = [{ id: 'cmp_fixture', name: '示例公司' }] as const
const companiesResponse = (): Response => Response.json({ companies: COMPANY_OPTIONS })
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
const LIMITED = { ...PROFILE, ...ACCESS, accessToken: 'fixture-limited', mustChangePassword: true }
const KEY = credentialKey('identity-enterprise', 'default')

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()!()
})

async function boot(authBase = AUTH_BASE, directory?: string, persistSession = true): Promise<Context> {
  const home = directory ?? await mkdtemp(join(tmpdir(), 'dsh-enterprise-login-'))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  const ctx = new Context()
  ctx.provide('enterpriseConfig', {
    authBase,
    gatewayBase: 'https://gateway.intra.test/v1',
    clientKey: 'k-fixture',
    models: [],
  })
  const credentials = ctx.plugin(LocalCredentialProvider, { path: join(home, '.credentials.yaml'), watch: false })
  cleanups.push(() => credentials.dispose())
  await credentials
  const identity = ctx.plugin(EnterpriseIdentity, { persistSession })
  cleanups.push(() => identity.dispose())
  await identity
  return ctx
}

it('account-T1 submits the original password and publishes the signed-in profile', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValue(Response.json(FULL))
  const ctx = await boot()
  const signedIn = vi.fn()
  ctx.on('enterprise-identity/signed-in', signedIn)

  await expect(ctx.enterpriseIdentity.startSignIn({ ...LOGIN, username: ' E10001 ' })).resolves.toMatchObject({
    status: 'signed-in', profile: PROFILE, attempt: { phase: 'succeeded' },
  })
  expect(fetcher).toHaveBeenNthCalledWith(2, AUTH_BASE + '/login', expect.objectContaining({
    method: 'POST', body: JSON.stringify(LOGIN), redirect: 'error',
  }))
  expect(signedIn).toHaveBeenCalledExactlyOnceWith(PROFILE)
})

it('account-T3 reports retryable sign-in failures through credential-free views', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json({ error: { code: 'invalid_credentials' } }, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ error: { code: 'account_locked', retryAfterSeconds: 900 } }, { status: 423 }))
    .mockResolvedValueOnce(Response.json({ error: { code: 'account_disabled' } }, { status: 403 }))
    .mockRejectedValueOnce(new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') }))
    .mockResolvedValueOnce(Response.json(FULL))
  const ctx = await boot()

  for (const failure of [
    { errorCode: 'invalid-credentials' },
    { errorCode: 'account-locked', retryAfterSeconds: 900 },
    { errorCode: 'account-disabled' },
    { errorCode: 'auth-unreachable' },
  ]) {
    await expect(ctx.enterpriseIdentity.startSignIn(LOGIN)).resolves.toMatchObject({
      status: 'signed-out', profile: null, attempt: { phase: 'failed', ...failure },
    })
    expect(await ctx.credentials.readRecord(KEY)).toBeUndefined()
  }
  await expect(ctx.enterpriseIdentity.startSignIn(LOGIN)).resolves.toMatchObject({ status: 'signed-in' })
  expect(fetcher).toHaveBeenCalledTimes(6)
})

it.each([
  'http://auth.intra.test/auth',
  'https://user@auth.intra.test/auth',
  'https://auth.intra.test/auth?',
  'https://auth.intra.test/auth#',
])('account-T4 rejects %s before dispatching a request', async (authBase) => {
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(FULL))
  const ctx = await boot(authBase)

  await expect(ctx.enterpriseIdentity.startSignIn(LOGIN)).resolves.toMatchObject({
    status: 'signed-out', attempt: { phase: 'failed', errorCode: 'insecure-auth-url' },
  })
  expect(fetcher).not.toHaveBeenCalled()
})

it.each([
  ['account-T42 missing system root', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'],
  ['account-T41 missing intermediate', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'],
  ['account-T41 hostname mismatch', 'ERR_TLS_CERT_ALTNAME_INVALID'],
  ['account-T41 invalid certificate signature', 'CERT_SIGNATURE_FAILURE'],
  ['account-T41 invalid issuer certificate', 'INVALID_CA'],
])('%s reports a TLS error and leaves no saved grant', async (_scenario, code) => {
  const fetcher = vi.spyOn(globalThis, 'fetch').mockRejectedValue(
    new TypeError('fetch failed', { cause: Object.assign(new Error('certificate verification failed'), { code }) }),
  )
  const home = await mkdtemp(join(tmpdir(), 'dsh-enterprise-login-tls-'))
  const ctx = await boot(AUTH_BASE, home)
  const signedIn = vi.fn()
  ctx.on('enterprise-identity/signed-in', signedIn)

  await expect(ctx.enterpriseIdentity.startSignIn(LOGIN)).resolves.toMatchObject({
    status: 'signed-out', profile: null, attempt: { phase: 'failed', errorCode: 'tls-cert-error' },
  })
  // Startup options, the login attempt, and the failure-triggered options reload.
  expect(fetcher).toHaveBeenCalledTimes(3)
  await expect(stat(join(home, '.credentials.yaml'))).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await ctx.credentials.readRecord(KEY)).toBeUndefined()
  expect(signedIn).not.toHaveBeenCalled()
})

it('account-T7 ignores a cancelled login response that arrives after a new login', async () => {
  const started = Promise.withResolvers<AbortSignal | null | undefined>()
  const response = Promise.withResolvers<Response>()
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockImplementationOnce((_url, init) => { started.resolve(init?.signal); return response.promise })
    .mockResolvedValueOnce(Response.json(FULL))
  const ctx = await boot()
  const signedIn = vi.fn()
  ctx.on('enterprise-identity/signed-in', signedIn)
  const changes = ctx.enterpriseIdentity.watch(new AbortController().signal)[Symbol.asyncIterator]()
  try {
    await changes.next()
    const stale = ctx.enterpriseIdentity.startSignIn(LOGIN)
    const signal = await started.promise
    const update = await changes.next()
    if (update.done || update.value.attempt === null) throw new Error('Expected an active attempt')
    const { attempt } = update.value
    expect(attempt.phase).toBe('exchanging')
    await expect(ctx.enterpriseIdentity.cancelSignIn(attempt.attemptId)).resolves.toMatchObject({
      status: 'signed-out', attempt: { phase: 'cancelled' },
    })
    expect(signal?.aborted).toBe(true)

    const current = await ctx.enterpriseIdentity.startSignIn(LOGIN)
    expect(current).toMatchObject({ status: 'signed-in', attempt: { phase: 'succeeded' } })
    expect(current.attempt?.attemptId).not.toBe(attempt.attemptId)
    response.resolve(Response.json({ ...FULL, refreshToken: 'fixture-stale-refresh' }))
    await stale

    expect(await ctx.credentials.readRecord(KEY)).toMatchObject({ payload: { refreshToken: 'fixture-refresh' } })
    expect(signedIn).toHaveBeenCalledExactlyOnceWith(PROFILE)
  } finally {
    await changes.return?.()
  }
})

it('account-T47 publishes the first-login challenge, then signs in with the changed password', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json(LIMITED))
    .mockResolvedValueOnce(Response.json(FULL))
  const ctx = await boot()
  const signedIn = vi.fn()
  ctx.on('enterprise-identity/signed-in', signedIn)
  const changes = ctx.enterpriseIdentity.watch(new AbortController().signal)[Symbol.asyncIterator]()
  try {
    expect((await changes.next()).value).toMatchObject({ status: 'signed-out' })
    const challenge = await ctx.enterpriseIdentity.startSignIn({ username: LOGIN.username, password: CHANGE.oldPassword })
    expect(challenge).toMatchObject({ status: 'password-change-required', profile: PROFILE })
    expect(challenge).not.toHaveProperty('passwordChangeReason')
    expect((await changes.next()).value).toEqual(challenge)
    expect(await ctx.credentials.readRecord(KEY)).toBeUndefined()
    expect(signedIn).not.toHaveBeenCalled()
    await expect(ctx.enterpriseIdentity.accessToken()).rejects.toMatchObject({ code: 'signed-out' })

    const changed = await ctx.enterpriseIdentity.changePassword(CHANGE)
    expect(changed).toMatchObject({ status: 'signed-in', profile: PROFILE, attempt: { phase: 'succeeded' } })
    expect((await changes.next()).value).toEqual(changed)
    expect(fetcher).toHaveBeenNthCalledWith(3, AUTH_BASE + '/change-password', expect.objectContaining({
      method: 'POST', body: JSON.stringify(CHANGE), redirect: 'error',
    }))
    expect(new Headers(fetcher.mock.calls[2]?.[1]?.headers).get('authorization')).toBe('Bearer fixture-limited')
    expect(signedIn).toHaveBeenCalledExactlyOnceWith(PROFILE)
  } finally {
    await changes.return?.()
  }
})

it('account-T49 keeps the first-login challenge on rejected password changes', async () => {
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json(LIMITED))
    .mockResolvedValueOnce(Response.json({ error: { code: 'password_unchanged' } }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ error: { code: 'invalid_credentials' } }, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ error: { code: 'account_locked', retryAfterSeconds: 840 } }, { status: 423 }))
  const ctx = await boot()
  await ctx.enterpriseIdentity.startSignIn(LOGIN)

  for (const failure of [
    { errorCode: 'password-unchanged' },
    { errorCode: 'invalid-credentials' },
    { errorCode: 'account-locked', retryAfterSeconds: 840 },
  ]) {
    await expect(ctx.enterpriseIdentity.changePassword(CHANGE)).resolves.toMatchObject({
      status: 'password-change-required', attempt: { phase: 'failed', ...failure },
    })
    expect(await ctx.credentials.readRecord(KEY)).toBeUndefined()
  }
})

it('account-T50 sends one request for overlapping password change submissions', async () => {
  const response = Promise.withResolvers<Response>()
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json(LIMITED))
    .mockReturnValue(response.promise)
  const ctx = await boot()
  await ctx.enterpriseIdentity.startSignIn(LOGIN)

  const first = ctx.enterpriseIdentity.changePassword(CHANGE)
  const duplicate = ctx.enterpriseIdentity.changePassword(CHANGE)
  response.resolve(Response.json(FULL))
  await expect(first).resolves.toMatchObject({ status: 'signed-in' })
  await duplicate
  expect(fetcher).toHaveBeenCalledTimes(3)
})

it.each(['cancel', 'new login'])('account-T51 ignores an old password change response after %s', async (action) => {
  const started = Promise.withResolvers<AbortSignal | null | undefined>()
  const response = Promise.withResolvers<Response>()
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json(LIMITED))
    .mockImplementationOnce((_url, init) => { started.resolve(init?.signal); return response.promise })
    .mockResolvedValueOnce(Response.json(FULL))
  const ctx = await boot()
  const signedIn = vi.fn()
  ctx.on('enterprise-identity/signed-in', signedIn)
  const changes = ctx.enterpriseIdentity.watch(new AbortController().signal)[Symbol.asyncIterator]()
  try {
    await ctx.enterpriseIdentity.startSignIn(LOGIN)
    await changes.next()
    const stale = ctx.enterpriseIdentity.changePassword(CHANGE)
    const signal = await started.promise
    const update = await changes.next()
    if (update.done || update.value.attempt === null) throw new Error('Expected an active attempt')
    const { attempt } = update.value
    expect(attempt.phase).toBe('exchanging')

    if (action === 'cancel') {
      await expect(ctx.enterpriseIdentity.cancelSignIn(attempt.attemptId)).resolves.toMatchObject({
        status: 'signed-out', attempt: { phase: 'cancelled' },
      })
    } else {
      await expect(ctx.enterpriseIdentity.startSignIn(LOGIN)).resolves.toMatchObject({ status: 'signed-in' })
    }
    expect(signal?.aborted).toBe(true)
    response.resolve(Response.json({ ...FULL, refreshToken: 'fixture-stale-refresh' }))
    await stale

    if (action === 'cancel') {
      expect(await ctx.credentials.readRecord(KEY)).toBeUndefined()
      expect(signedIn).not.toHaveBeenCalled()
    } else {
      expect(await ctx.credentials.readRecord(KEY)).toMatchObject({ payload: { refreshToken: 'fixture-refresh' } })
      expect(signedIn).toHaveBeenCalledExactlyOnceWith(PROFILE)
    }
  } finally {
    await changes.return?.()
  }
})

it('account-T52 refreshes a stale access token before submitting a signed-in password change', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json({ ...FULL, accessExpiresAt: Date.now() - 1 }))
    .mockResolvedValueOnce(Response.json({
      ...FULL, accessToken: 'fixture-rotated-access', refreshToken: 'fixture-rotated-refresh',
    }))
    .mockResolvedValueOnce(Response.json({ ...FULL, refreshToken: 'fixture-next-refresh' }))
  const ctx = await boot()
  await ctx.enterpriseIdentity.startSignIn(LOGIN)

  await expect(ctx.enterpriseIdentity.changePassword(CHANGE)).resolves.toMatchObject({
    status: 'signed-in', attempt: { phase: 'succeeded' },
  })

  expect(fetcher).toHaveBeenCalledTimes(4)
  expect(fetcher).toHaveBeenNthCalledWith(3, AUTH_BASE + '/refresh', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ refreshToken: 'fixture-refresh' }),
  }))
  expect(fetcher).toHaveBeenNthCalledWith(4, AUTH_BASE + '/change-password', expect.objectContaining({
    method: 'POST', body: JSON.stringify(CHANGE),
  }))
  expect(new Headers(fetcher.mock.calls[3]?.[1]?.headers).get('authorization')).toBe('Bearer fixture-rotated-access')
  expect(await ctx.credentials.readRecord(KEY)).toMatchObject({ payload: { refreshToken: 'fixture-next-refresh' } })
})

it('account-T52 clears an expired first-login challenge instead of reporting a protocol error', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json({ ...LIMITED, accessExpiresAt: Date.now() - 1 }))
    .mockResolvedValueOnce(Response.json({ error: { code: 'token_expired' } }, { status: 401 }))
  const ctx = await boot()
  await ctx.enterpriseIdentity.startSignIn(LOGIN)
  expect(ctx.enterpriseIdentity.getState().status).toBe('password-change-required')

  const changed = await ctx.enterpriseIdentity.changePassword(CHANGE)
  expect(changed).toMatchObject({
    status: 'signed-out', profile: null, attempt: { phase: 'failed', errorCode: 'session-expired' },
  })
  expect(ctx.enterpriseIdentity.profile).toBeUndefined()
  await expect(ctx.enterpriseIdentity.accessToken()).rejects.toMatchObject({ code: 'signed-out' })
  expect(await ctx.credentials.readRecord(KEY)).toBeUndefined()
  expect(fetcher).toHaveBeenCalledTimes(3)
})

it('account-T54 falls back to an empty employee number when the server omits or mistypes it', async () => {
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json({ ...FULL, employeeNo: undefined }))
  const omitted = await boot()
  await expect(omitted.enterpriseIdentity.startSignIn(LOGIN)).resolves.toMatchObject({
    status: 'signed-in', profile: { ...PROFILE, employeeNo: '' }, attempt: { phase: 'succeeded' },
  })

  vi.spyOn(globalThis, 'fetch').mockClear().mockResolvedValueOnce(companiesResponse()).mockResolvedValueOnce(Response.json({ ...FULL, employeeNo: 9527 }))
  const mistyped = await boot()
  await expect(mistyped.enterpriseIdentity.startSignIn(LOGIN)).resolves.toMatchObject({
    status: 'signed-in', profile: { ...PROFILE, employeeNo: '' }, attempt: { phase: 'succeeded' },
  })
})

it('account-T36 ignores legacy DeepSeek credentials and leaves them intact', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(FULL))
  const home = await mkdtemp(join(tmpdir(), 'dsh-enterprise-legacy-'))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  const path = join(home, '.credentials.yaml')
  const legacyKey = credentialKey('deepseek-account-platform', 'default')
  const legacyRecord: GrantRecord = { kind: 'grant', payload: { token: 'legacy-deepseek-token', platform: 'deepseek' } }

  const seed = new Context()
  const seededStore = seed.plugin(LocalCredentialProvider, { path, watch: false })
  await seededStore
  await seed.credentials.modifyRecord(legacyKey, () => Promise.resolve(legacyRecord))
  await seededStore.dispose()

  const ctx = await boot(AUTH_BASE, home)
  // The only startup traffic is the credential-free public company options request.
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(fetcher).toHaveBeenNthCalledWith(1, AUTH_BASE + '/companies', expect.objectContaining({ method: 'GET' }))
  expect(ctx.enterpriseIdentity.profile).toBeUndefined()
  expect(ctx.enterpriseIdentity.getState()).toEqual({ status: 'signed-out', profile: null, attempt: null })
  await expect(ctx.enterpriseIdentity.accessToken()).rejects.toMatchObject({ code: 'signed-out' })
  expect(await ctx.credentials.readRecord(legacyKey)).toEqual(legacyRecord)

  await expect(ctx.enterpriseIdentity.startSignIn(LOGIN)).resolves.toMatchObject({ status: 'signed-in', profile: PROFILE })
  await ctx.enterpriseIdentity.signOut()
  expect(await ctx.credentials.readRecord(legacyKey)).toEqual(legacyRecord)
})

it('account-T53 a concurrent sign-out during the pre-change refresh cannot revive the session', async () => {
  const started = Promise.withResolvers<undefined>()
  const refreshResponse = Promise.withResolvers<Response>()
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json({ ...FULL, accessExpiresAt: Date.now() - 1 }))
    .mockImplementationOnce(() => { started.resolve(undefined); return refreshResponse.promise })
  const ctx = await boot()
  const signedOut = vi.fn()
  ctx.on('enterprise-identity/signed-out', signedOut)
  await ctx.enterpriseIdentity.startSignIn(LOGIN)

  const changed = ctx.enterpriseIdentity.changePassword(CHANGE)
  await started.promise
  await ctx.enterpriseIdentity.signOut()
  refreshResponse.resolve(Response.json(FULL))
  await expect(changed).resolves.toMatchObject({ status: 'signed-out', profile: null })

  // The change request never left, and the signed-out state stays authoritative on disk and wire.
  // (The fourth call is sign-out's background revocation of the removed refresh token.)
  expect(fetcher).toHaveBeenCalledTimes(4)
  expect(fetcher.mock.calls.some(call => typeof call[0] === 'string' && call[0].includes('change-password'))).toBe(false)
  expect(await ctx.credentials.readRecord(KEY)).toBeUndefined()
  expect(signedOut).toHaveBeenCalledOnce()
  await expect(ctx.enterpriseIdentity.accessToken()).rejects.toMatchObject({ code: 'signed-out' })
})

it('LGN-02 publishes the public company options on signed-out startup', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(companiesResponse())
  const ctx = await boot()

  expect(ctx.enterpriseIdentity.getState()).toMatchObject({ status: 'signed-out', companies: COMPANY_OPTIONS })
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(AUTH_BASE + '/companies', expect.objectContaining({
    method: 'GET', redirect: 'error',
  }))
})

it('LGN-02 forwards the selected company with the sign-in credentials', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json(FULL))
  const ctx = await boot()

  await expect(ctx.enterpriseIdentity.startSignIn({ ...LOGIN, companyId: ' ' + COMPANY_OPTIONS[0].id + ' ' }))
    .resolves.toMatchObject({ status: 'signed-in' })
  expect(fetcher).toHaveBeenNthCalledWith(2, AUTH_BASE + '/login', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ ...LOGIN, companyId: COMPANY_OPTIONS[0].id }), redirect: 'error',
  }))

  // A missing or blank selection keeps the historical wire body unchanged.
  const second = vi.spyOn(globalThis, 'fetch').mockClear().mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json(FULL))
  const fresh = await boot()
  await expect(fresh.enterpriseIdentity.startSignIn({ ...LOGIN, companyId: '   ' })).resolves
    .toMatchObject({ status: 'signed-in' })
  expect(second).toHaveBeenNthCalledWith(2, AUTH_BASE + '/login', expect.objectContaining({
    method: 'POST', body: JSON.stringify(LOGIN), redirect: 'error',
  }))
})

it('LGN-02 maps company selection rejections and reloads the options that were never published', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockRejectedValueOnce(new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') }))
    .mockResolvedValueOnce(Response.json({ error: { code: 'company_required' } }, { status: 400 }))
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json({ error: { code: 'company_mismatch' } }, { status: 403 }))
  const ctx = await boot()
  expect(ctx.enterpriseIdentity.getState()).not.toHaveProperty('companies')

  await expect(ctx.enterpriseIdentity.startSignIn(LOGIN)).resolves.toMatchObject({
    status: 'signed-out', attempt: { phase: 'failed', errorCode: 'company-required' },
  })
  await expect(ctx.enterpriseIdentity.startSignIn({ ...LOGIN, companyId: 'cmp_other' })).resolves.toMatchObject({
    status: 'signed-out', attempt: { phase: 'failed', errorCode: 'company-mismatch' },
  })
  expect(await ctx.credentials.readRecord(KEY)).toBeUndefined()
  expect(fetcher).toHaveBeenNthCalledWith(2, AUTH_BASE + '/login', expect.objectContaining({
    method: 'POST', body: JSON.stringify(LOGIN), redirect: 'error',
  }))
  expect(fetcher).toHaveBeenNthCalledWith(4, AUTH_BASE + '/login', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ ...LOGIN, companyId: 'cmp_other' }), redirect: 'error',
  }))
  expect(fetcher).toHaveBeenNthCalledWith(3, AUTH_BASE + '/companies', expect.objectContaining({ method: 'GET' }))
  expect(ctx.enterpriseIdentity.getState()).toMatchObject({ companies: COMPANY_OPTIONS })
})

it('LGN-02 reloads the company options on request', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(companiesResponse())
  const ctx = await boot()

  await expect(ctx.enterpriseIdentity.refreshCompanies()).resolves.toMatchObject({
    status: 'signed-out', companies: COMPANY_OPTIONS,
  })
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(fetcher).toHaveBeenNthCalledWith(2, AUTH_BASE + '/companies', expect.objectContaining({ method: 'GET' }))
})

it.each(['initial', 'expired'] as const)('account-T55 carries the %s passwordChangeReason through an in-memory challenge and password change', async (reason) => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json({ ...LIMITED, passwordChangeReason: reason }))
    .mockResolvedValueOnce(Response.json(FULL))
  const home = await mkdtemp(join(tmpdir(), 'dsh-enterprise-reason-'))
  const ctx = await boot(AUTH_BASE, home, false)

  const challenge = await ctx.enterpriseIdentity.startSignIn(LOGIN)
  expect(challenge).toMatchObject({ status: 'password-change-required', profile: PROFILE, passwordChangeReason: reason })
  expect(ctx.enterpriseIdentity.getState().passwordChangeReason).toBe(reason)
  const changed = await ctx.enterpriseIdentity.changePassword(CHANGE)
  expect(changed).toMatchObject({ status: 'signed-in', profile: PROFILE })
  expect(changed).not.toHaveProperty('passwordChangeReason')
  expect(fetcher).toHaveBeenCalledTimes(3)
  await expect(stat(join(home, '.credentials.yaml'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('omits passwordChangeReason on signed-in in-memory snapshots', async () => {
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(companiesResponse())
    .mockResolvedValueOnce(Response.json(FULL))
  const ctx = await boot(AUTH_BASE, undefined, false)

  const view = await ctx.enterpriseIdentity.startSignIn(LOGIN)
  expect(view).not.toHaveProperty('passwordChangeReason')
  expect(ctx.enterpriseIdentity.getState()).not.toHaveProperty('passwordChangeReason')
})
