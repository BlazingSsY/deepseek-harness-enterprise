import { expect, it, vi } from 'vitest'
import { remoteDefaultResponses } from '../src/assembly/remote-default-responses.ts'

it('provides the enterprise signed-out account snapshot without commerce endpoints', () => {
  const push = vi.fn()
  void remoteDefaultResponses.stream?.['account/watch']?.([], { push } as never)
  expect(push).toHaveBeenCalledExactlyOnceWith({ status: 'signed-out', attempt: null, profile: null })
  expect(remoteDefaultResponses.unary).toHaveProperty('account/listNotifications')
  expect(remoteDefaultResponses.unary).not.toHaveProperty('account/getBalance')
  expect(remoteDefaultResponses.unary).not.toHaveProperty('account/getNotifications')
  expect(remoteDefaultResponses.unary).not.toHaveProperty('account/getNotificationContent')
  expect(remoteDefaultResponses.unary).not.toHaveProperty('account/reportNotificationEvent')
  expect(remoteDefaultResponses.unary?.['models/catalog']).toEqual({
    ok: true,
    value: {
      default: null,
      routableProviders: [],
      groups: [],
      failures: [],
    },
  })
})
