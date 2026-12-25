import type { EnterpriseSignInAttemptId } from '@deepseek-ai/dsh-identity-enterprise/types'
import { expect, it } from 'vitest'
import { accountFixture, signedIn, signedOut } from './enterprise-account-fixture.client.ts'

it('continues accepting account frames without initializing a default model', async () => {
  const fixture = accountFixture()
  fixture.grant()
  try {
    await fixture.push(signedIn)
    await fixture.push(signedIn)
    await fixture.push(signedOut)
    expect(fixture.initializeDefaultModel).not.toHaveBeenCalled()
    expect(fixture.account()?.hooks.account.getSnapshot()).toEqual({ view: signedOut })
  } finally { fixture.revoke() }
})

it('retains the accepted signed-in frame when the transport stream ends', async () => {
  const fixture = accountFixture()
  fixture.grant()
  try {
    await fixture.push(signedIn)
    fixture.disconnect()
    await Promise.resolve()
    expect(fixture.account()?.hooks.account.getSnapshot().view).toEqual(signedIn)
    expect(fixture.registrations.has('account')).toBe(true)
  } finally { fixture.revoke() }
})

it('keeps the overlay in loading state while startup refresh is active', async () => {
  const fixture = accountFixture()
  fixture.grant()
  try {
    await fixture.push({
      status: 'signed-out',
      attempt: { attemptId: '1' as EnterpriseSignInAttemptId, phase: 'exchanging' },
      profile: null,
    })
    expect(fixture.account()?.hooks.account.getSnapshot()).toEqual({ view: undefined })
    await fixture.push(signedIn)
    expect(fixture.account()?.hooks.account.getSnapshot().view).toEqual(signedIn)
    expect(fixture.registrations.has('account')).toBe(true)
  } finally { fixture.revoke() }
})
