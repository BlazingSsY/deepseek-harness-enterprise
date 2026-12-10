import { expect, it } from 'vitest'
import { accountFixture, signedIn } from './enterprise-account-fixture.client.ts'

it('withdraws the account stream and its slots when owner access ends', async () => {
  const fixture = accountFixture()
  fixture.grant()
  await fixture.push(signedIn)
  const old = fixture.account()!
  expect(fixture.registrations.has('account')).toBe(true)
  fixture.revoke()
  expect(fixture.registrations.size).toBe(0)
  expect(old.hooks.account.getSnapshot()).toEqual({ view: undefined })

  fixture.grant()
  try {
    expect(fixture.registrations.has('account')).toBe(false)
    await fixture.push(signedIn)
    expect(fixture.registrations.has('account')).toBe(true)
  } finally { fixture.revoke() }
})
