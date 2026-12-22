// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { openStream } from '@deepseek-ai/dsh-remote-mock'
import type { EnterpriseNotificationId } from '@deepseek-ai/dsh-identity-enterprise/types'
import { createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import { accountFixture, signedIn, signedOut } from './enterprise-account-fixture.client.ts'

it('registers the enterprise overlay for the access grant and the account section only while signed in', async () => {
  const fixture = accountFixture()
  fixture.grant()
  try {
    expect([...fixture.registrations.keys()]).toEqual(['enterprise-login', 'enterprise-account', 'settings.launcher', 'shell.trailing'])
    await fixture.push(signedIn)
    expect(fixture.registrations.has('account')).toBe(true)
    const section = fixture.registrations.get('account')
    await fixture.push(signedIn)
    expect(fixture.registrations.get('account')).toBe(section)
    await fixture.push(signedOut)
    expect(fixture.registrations.has('account')).toBe(false)
    expect(fixture.registrations.has('enterprise-login')).toBe(true)
    expect(fixture.registrations.has('shell.trailing')).toBe(true)
  } finally { fixture.revoke() }
})

it('only reads the profile on demand and discards a superseded profile response', async () => {
  const fixture = accountFixture()
  fixture.grant()
  try {
    await fixture.push(signedIn)
    expect(fixture.getProfile).not.toHaveBeenCalled()
    const pending = deferred<{ ok: true; value: typeof signedIn.profile }>()
    fixture.getProfile.mockReturnValueOnce(pending.promise)
    const account = fixture.account()!
    const first = account.refreshAccount()
    const duplicate = account.refreshAccount()
    expect(fixture.getProfile).toHaveBeenCalledTimes(1)
    await fixture.push(signedOut)
    pending.resolve({ ok: true, value: signedIn.profile })
    await Promise.all([first, duplicate])
    expect(account.hooks.account.getSnapshot()).toEqual({ view: signedOut })
  } finally { fixture.revoke() }
})

it('pulls notifications after sign-in, isolates failures, and wires every notification action', async () => {
  const fixture = accountFixture()
  fixture.grant()
  try {
    const pending = deferred<{ ok: true; value: [] }>()
    fixture.listNotifications.mockReturnValueOnce(pending.promise)
    await fixture.push(signedIn)
    await vi.waitFor(() => { expect(fixture.listNotifications).toHaveBeenCalledTimes(1) })
    const notifications = fixture.notifications()!
    expect(notifications.hooks.notifications.getSnapshot().refreshing).toBe(true)
    pending.resolve({ ok: true, value: [] })
    await vi.waitFor(() => { expect(notifications.hooks.notifications.getSnapshot().status).toBe('ready') })

    fixture.listNotifications.mockResolvedValueOnce({ ok: false, error: { code: 'account/notifications-unavailable' } })
    notifications.refreshNotifications()
    await vi.waitFor(() => { expect(notifications.hooks.notifications.getSnapshot().status).toBe('error') })

    notifications.markNotificationRead('ntf_fixture' as EnterpriseNotificationId)
    notifications.markAllNotificationsRead()
    notifications.notificationsOpened()
    expect(notifications.hooks.notifications.getSnapshot().status).toBe('error')
  } finally { fixture.revoke() }
})

it('clears notification timers and subscriptions when the plugin revokes access', async () => {
  const fixture = accountFixture()
  fixture.grant()
  try {
    await fixture.push(signedIn)
    await vi.waitFor(() => { expect(fixture.listNotifications).toHaveBeenCalledTimes(1) })
    fixture.revoke()
    expect(fixture.registrations.has('shell.trailing')).toBe(false)
    expect(fixture.notifications()).toBeUndefined()
  } finally { fixture.revoke() }
})

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const assembled = createClientTest({ roster: webApp })

assembled('retains the real account section across connection generations and uses the new generation frames', async ({ mock, start }) => {
  mock.load({ stream: { 'account/watch': openStream() } })
  const client = await start()
  await mock.streams.opened('account/watch', 1)
  const accountSection = () => client.ctx.slots.entries('settings.section').find(entry => entry.options.id === 'account')
  expect(accountSection()).toBeUndefined()
  expect(client.ctx.slots.entries('shell.overlay').some(entry => entry.options.id === 'enterprise-login')).toBe(true)
  expect(client.ctx.slots.entries('settings.onboarding')[0]?.options.id).toBe('enterprise-account')
  mock.streams.push('account/watch', signedIn)
  await vi.waitFor(() => { expect(accountSection()).toBeDefined() })
  const first = accountSection()

  client.connection.reconnect()
  await mock.streams.opened('account/watch', 2)
  expect(accountSection()).toBe(first)
  mock.streams.push('account/watch', signedIn)
  await client.flush()
  expect(accountSection()).toBe(first)
  mock.streams.push('account/watch', signedOut)
  await vi.waitFor(() => { expect(accountSection()).toBeUndefined() })
}, 60_000)
