import { expect, it, vi } from 'vitest'
import { remoteDefaultResponses } from '../src/assembly/remote-default-responses.ts'

it('provides the enterprise signed-out account snapshot without commerce endpoints', () => {
  const push = vi.fn()
  void remoteDefaultResponses.stream?.['account/watch']?.([], { push } as never)
  expect(push).toHaveBeenCalledExactlyOnceWith({ status: 'signed-out', attempt: null, profile: null })
  expect(remoteDefaultResponses.unary).not.toHaveProperty('account/getBalance')
  expect(remoteDefaultResponses.unary).not.toHaveProperty('account/getUnnotifiedBonuses')
  expect(remoteDefaultResponses.unary).not.toHaveProperty('account/ackBonusNotified')
  expect(remoteDefaultResponses.unary?.['session/modelCatalog']).toEqual({
    ok: true,
    value: {
      default: null,
      routableProviders: [],
      groups: [],
      failures: [],
    },
  })
})
