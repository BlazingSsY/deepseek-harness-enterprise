// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { openStream } from '@deepseek-ai/dsh-remote-mock'
import { createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import { accountFixture, signedIn, signedOut } from './enterprise-account-fixture.client.ts'

it('registers the enterprise overlay for the access grant and the account section only while signed in', async () => {
  const fixture = accountFixture()
  fixture.grant()
  try {
    expect([...fixture.registrations.keys()]).toEqual(['enterprise-login', 'enterprise-account', 'settings.launcher'])
    await fixture.push(signedIn)
    expect(fixture.registrations.has('account')).toBe(true)
    const section = fixture.registrations.get('account')
    await fixture.push(signedIn)
    expect(fixture.registrations.get('account')).toBe(section)
    await fixture.push(signedOut)
    expect(fixture.registrations.has('account')).toBe(false)
    expect(fixture.registrations.has('enterprise-login')).toBe(true)
  } finally { fixture.revoke() }
})

it('only reads the profile on demand and discards a superseded profile response', async () => {
  const fixture = accountFixture()
  fixture.grant()
  try {
    await fixture.push(signedIn)
    expect(fixture.getProfile).not.toHaveBeenCalled()
    const pending = Promise.withResolvers<{ ok: true; value: typeof signedIn.profile }>()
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
