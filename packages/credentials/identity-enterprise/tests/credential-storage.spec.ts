import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { credentialKey, type GrantRecord } from '@deepseek-ai/dsh-credentials'
import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local'
import EnterpriseIdentity from '../src/index.ts'

const AUTH_BASE = 'https://auth.intra.test/auth'
const PROFILE = {
  userId: 'usr_0123456789abcdef0123456789abcdef',
  username: 'E10002',
  employeeNo: '009527',
  displayName: '张三',
  company: '示例公司',
  department: '研发部',
}
const FULL = {
  ...PROFILE,
  accessToken: 'fixture-full-access',
  accessExpiresAt: 4_100_000_000_000,
  refreshToken: 'fixture-refresh',
  refreshExpiresAt: 4_102_000_000_000,
  mustChangePassword: false,
}
const KEY = credentialKey('identity-enterprise', 'default')
const requestUrl = (input: string | URL | Request): string =>
  typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
const WRONG = 'fixture-wrong-password'
const INITIAL = 'fixture-initial-password'
const NEW = 'fixture-new-password'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanups.length) await cleanups.pop()!()
})

it.each(['login', 'first password change'])('account-T5/T47/T49 keeps only the refresh grant after %s', async (flow) => {
  const logs = (['debug', 'info', 'log', 'warn', 'error'] as const)
    .map(method => vi.spyOn(console, method).mockImplementation(() => undefined))
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({
    companies: [{ id: 'cmp_fixture', name: '示例公司' }],
  })).mockResolvedValueOnce(Response.json({
    error: { code: 'invalid_credentials', message: WRONG },
  }, { status: 401 }))
  if (flow === 'first password change') {
    fetcher.mockResolvedValueOnce(Response.json({
      ...PROFILE, accessToken: 'fixture-limited-access', accessExpiresAt: 4_100_000_000_000, mustChangePassword: true,
    })).mockResolvedValueOnce(Response.json({
      error: { code: 'password_unchanged', message: INITIAL + NEW },
    }, { status: 400 }))
  }
  fetcher.mockResolvedValueOnce(Response.json(FULL))

  const home = await mkdtemp(join(tmpdir(), 'dsh-enterprise-storage-'))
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
  const identity = ctx.plugin(EnterpriseIdentity, { persistSession: true })
  cleanups.push(() => identity.dispose())
  await identity

  await expect(ctx.enterpriseIdentity.startSignIn({ username: PROFILE.username, password: WRONG })).resolves.toMatchObject({
    status: 'signed-out', attempt: { phase: 'failed' },
  })
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  const login = await ctx.enterpriseIdentity.startSignIn({ username: PROFILE.username, password: INITIAL })
  if (flow === 'first password change') {
    expect(login.status).toBe('password-change-required')
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(ctx.enterpriseIdentity.changePassword({ oldPassword: INITIAL, newPassword: NEW })).resolves.toMatchObject({
      status: 'password-change-required', attempt: { phase: 'failed', errorCode: 'password-unchanged' },
    })
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(ctx.enterpriseIdentity.changePassword({ oldPassword: INITIAL, newPassword: NEW })).resolves.toMatchObject({
      status: 'signed-in',
    })
  } else {
    expect(login.status).toBe('signed-in')
  }

  const ctxOnRestart = new Context()
  const reopened = ctxOnRestart.plugin(LocalCredentialProvider, { path, watch: false })
  cleanups.push(() => reopened.dispose())
  await reopened
  expect(await ctxOnRestart.credentials.listRecords()).toEqual([{ key: KEY, kind: 'grant' }])
  expect(await ctxOnRestart.credentials.readRecord(KEY)).toEqual({
    kind: 'grant',
    payload: {
      version: 1,
      authBase: AUTH_BASE,
      refreshToken: 'fixture-refresh',
      refreshExpiresAt: 4_102_000_000_000,
      profile: PROFILE,
    },
  })
  if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600)

  const files = await readdir(home, { recursive: true, withFileTypes: true })
  const stored = await Promise.all(files.filter(file => file.isFile())
    .map(file => readFile(join(file.parentPath, file.name), 'utf8')))
  const logged = logs.map(log => inspect(log.mock.calls, { depth: null })).join('\n')
  for (const secret of [WRONG, INITIAL, NEW, 'fixture-full-access', 'fixture-limited-access']) {
    expect(stored.join('\n')).not.toContain(secret)
    expect(logged).not.toContain(secret)
  }
})

async function bootMemory(home: string): Promise<Context> {
  const ctx = new Context()
  ctx.provide('enterpriseConfig', {
    authBase: AUTH_BASE,
    gatewayBase: 'https://gateway.intra.test/v1',
    clientKey: 'k-fixture',
    models: [],
  })
  const credentials = ctx.plugin(LocalCredentialProvider, { path: join(home, '.credentials.yaml'), watch: false })
  cleanups.push(() => credentials.dispose())
  await credentials
  const identity = ctx.plugin(EnterpriseIdentity)
  cleanups.push(() => identity.dispose())
  await identity
  return ctx
}

it('account-T56 default in-memory sessions never write .credentials.yaml across login, refresh, and sign-out', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ companies: [{ id: 'cmp_fixture', name: '示例公司' }] }))
    .mockResolvedValueOnce(Response.json({ ...FULL, accessExpiresAt: Date.now() + 1 }))
    .mockResolvedValueOnce(Response.json({
      ...FULL, accessToken: 'fixture-rotated-access', refreshToken: 'fixture-rotated-refresh',
    }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  const home = await mkdtemp(join(tmpdir(), 'dsh-enterprise-memory-storage-'))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  const path = join(home, '.credentials.yaml')
  const ctx = await bootMemory(home)
  const modify = vi.spyOn(ctx.credentials, 'modifyRecord')
  const remove = vi.spyOn(ctx.credentials, 'deleteRecord')
  const read = vi.spyOn(ctx.credentials, 'readRecord')

  await expect(ctx.enterpriseIdentity.startSignIn({ username: PROFILE.username, password: INITIAL }))
    .resolves.toMatchObject({ status: 'signed-in', profile: PROFILE })
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(ctx.enterpriseIdentity.accessToken()).resolves.toBe('fixture-rotated-access')
  expect(fetcher).toHaveBeenNthCalledWith(3, AUTH_BASE + '/refresh', expect.objectContaining({
    method: 'POST', body: '{"refreshToken":"fixture-refresh"}',
  }))
  await expect(ctx.enterpriseIdentity.signOut()).resolves.toMatchObject({ status: 'signed-out', profile: null })
  await vi.waitFor(() => { expect(fetcher).toHaveBeenCalledTimes(4) })
  expect(fetcher).toHaveBeenNthCalledWith(4, AUTH_BASE + '/logout', expect.objectContaining({
    method: 'POST', body: '{"refreshToken":"fixture-rotated-refresh"}',
  }))
  expect(modify).not.toHaveBeenCalled()
  expect(remove).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
})

it.each([
  ['same issuer', AUTH_BASE, { version: 1, authBase: AUTH_BASE, refreshToken: 'historical-refresh', refreshExpiresAt: 4_102_000_000_000, profile: PROFILE }, 1],
  ['different issuer', AUTH_BASE, { version: 1, authBase: 'https://other.intra.test/auth', refreshToken: 'other-refresh', refreshExpiresAt: 4_102_000_000_000, profile: PROFILE }, 0],
  ['malformed record', AUTH_BASE, { version: 1 }, 0],
] as const)('account-T57 default in-memory startup clears a %s residual and revokes only matching grants', async (_scenario, configuredBase, payload, expectedRevocations) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-enterprise-residual-'))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  const path = join(home, '.credentials.yaml')
  const seed = new Context()
  const seeded = seed.plugin(LocalCredentialProvider, { path, watch: false })
  cleanups.push(() => seeded.dispose())
  await seeded
  await seed.credentials.modifyRecord(KEY, () => Promise.resolve<GrantRecord>({ kind: 'grant', payload }))
  await seeded.dispose()

  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    if (requestUrl(url).endsWith('/companies')) return Response.json({ companies: [] })
    return new Response(null, { status: 204 })
  })
  const ctx = new Context()
  ctx.provide('enterpriseConfig', {
    authBase: configuredBase,
    gatewayBase: 'https://gateway.intra.test/v1',
    clientKey: 'k-fixture',
    models: [],
  })
  const credentials = ctx.plugin(LocalCredentialProvider, { path, watch: false })
  cleanups.push(() => credentials.dispose())
  await credentials
  const identity = ctx.plugin(EnterpriseIdentity)
  cleanups.push(() => identity.dispose())
  await identity

  await vi.waitFor(() => {
    expect(fetcher.mock.calls.some(call => requestUrl(call[0]).endsWith('/companies'))).toBe(true)
  })
  const logouts = fetcher.mock.calls.filter(call => requestUrl(call[0]).endsWith('/logout'))
  expect(logouts).toHaveLength(expectedRevocations)
  if (expectedRevocations === 1) {
    expect(logouts[0]).toEqual([AUTH_BASE + '/logout', expect.objectContaining({
      method: 'POST', body: '{"refreshToken":"historical-refresh"}', redirect: 'error',
    })])
  }
  expect(ctx.enterpriseIdentity.getState()).toMatchObject({ status: 'signed-out', profile: null, attempt: null })
  expect(await ctx.credentials.readRecord(KEY)).toBeUndefined()
  expect(await ctx.credentials.listRecords()).toEqual([])
  await expect(ctx.enterpriseIdentity.accessToken()).rejects.toMatchObject({ code: 'signed-out' })
})
