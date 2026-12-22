/** Enterprise account operations preserve the identity provider's result and stream. */
import { Context } from '@deepseek-ai/cordis'
import type { EnterpriseAccountView, EnterpriseSignInAttemptId, EnterpriseUserId } from '@deepseek-ai/dsh-identity-enterprise/types'
import { afterEach, expect, it, vi } from 'vitest'
import AccountController from '../src/index.ts'

const signedOut: EnterpriseAccountView = { status: 'signed-out', attempt: null, profile: null }
const profile = {
  userId: 'usr_0123456789abcdef0123456789abcdef' as EnterpriseUserId,
  username: 'fixture-user',
  displayName: 'Fixture User',
  company: 'Example Company',
  department: 'Engineering',
}
const roots: Context[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose())) })

function fixture() {
  const ctx = new Context()
  roots.push(ctx)
  const provider = {
    profile,
    getState: vi.fn(() => signedOut),
    startSignIn: vi.fn().mockResolvedValue(signedOut),
    changePassword: vi.fn().mockResolvedValue(signedOut),
    cancelSignIn: vi.fn().mockResolvedValue(signedOut),
    retryStartupRefresh: vi.fn().mockResolvedValue(signedOut),
    signOut: vi.fn().mockResolvedValue(signedOut),
    watch: vi.fn(),
    listNotifications: vi.fn().mockResolvedValue([]),
  }
  ctx.provide('enterpriseIdentity', provider as never)
  ctx.provide('agents', { list: () => [] } as never)
  return { ctx, provider, controller: new AccountController(ctx) }
}

it('delegates enterprise sign-in, password change, startup retry and sign-out', async () => {
  const { controller, provider } = fixture()
  const signIn = { username: 'fixture-user', password: 'fixture-original' }
  const change = { oldPassword: 'fixture-original', newPassword: 'fixture-updated' }
  const id = '7' as EnterpriseSignInAttemptId
  await expect(controller.getState()).resolves.toEqual(signedOut)
  await expect(controller.getProfile()).resolves.toEqual(profile)
  await expect(controller.startSignIn(signIn)).resolves.toBe(signedOut)
  await expect(controller.changePassword(change)).resolves.toBe(signedOut)
  await expect(controller.cancelSignIn(id)).resolves.toBe(signedOut)
  await expect(controller.retryStartupRefresh()).resolves.toBe(signedOut)
  await expect(controller.signOut()).resolves.toBe(signedOut)
  expect(provider.startSignIn).toHaveBeenCalledExactlyOnceWith(signIn)
  expect(provider.changePassword).toHaveBeenCalledExactlyOnceWith(change)
  expect(provider.cancelSignIn).toHaveBeenCalledExactlyOnceWith(id)
  expect(provider.retryStartupRefresh).toHaveBeenCalledExactlyOnceWith()
  expect(provider.signOut).toHaveBeenCalledExactlyOnceWith()
  const signal = new AbortController().signal
  const items = [{ id: 'ntf_a', title: 'Update', versionTag: 'V0.1.1', content: 'Body', publishedAt: 1, updatedAt: 1 }]
  provider.listNotifications.mockResolvedValueOnce(items)
  await expect(controller.listNotifications(signal)).resolves.toEqual(items)
  expect(provider.listNotifications).toHaveBeenCalledExactlyOnceWith(signal)
  expect(controller).not.toHaveProperty('getBalance')
  expect(controller).not.toHaveProperty('getUnnotifiedBonuses')
  expect(controller).not.toHaveProperty('ackBonusNotified')
})

it('keeps the identity stream lifetime and forwards enterprise expiry to current subscribers', async () => {
  const { controller, ctx, provider } = fixture()
  const lifetime = new AbortController()
  const stream = { async *[Symbol.asyncIterator]() { yield signedOut } }
  provider.watch.mockReturnValue(stream)
  expect(controller.watch(lifetime.signal)).toBe(stream)
  expect(provider.watch).toHaveBeenCalledExactlyOnceWith(lifetime.signal)
  const expiry = controller.watchExpiry(lifetime.signal)[Symbol.asyncIterator]()
  const secondTab = controller.watchExpiry(lifetime.signal)[Symbol.asyncIterator]()
  const next = expiry.next()
  const nextTab = secondTab.next()
  ctx.emit('enterprise-identity/session-expired')
  expect(await next).toEqual({ done: false, value: 'session-expired' })
  expect(await nextTab).toEqual({ done: false, value: 'session-expired' })
  const pendingTab = secondTab.next()
  const pending = expiry.next()
  lifetime.abort()
  expect(await pending).toEqual({ done: true, value: undefined })
  expect(await pendingTab).toEqual({ done: true, value: undefined })
})
