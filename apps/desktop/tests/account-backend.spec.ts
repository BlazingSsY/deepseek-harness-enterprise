import { once } from 'node:events'
import type { IncomingMessage } from 'node:http'
import { WebSocketServer } from 'ws'
import { expect, it, onTestFinished, vi } from 'vitest'
import { accountView, desktopAccountBackend } from '../src/account-backend.ts'

it('projects UI-safe account fields without public platform links', () => {
  const withAttempt = {
    status: 'signed-out',
    token: 'not-for-the-renderer',
    links: { usageUrl: 'file:///ignored', topUpUrl: 'javascript:ignored' },
    attempt: {
      id: 'test',
      phase: 'waiting-browser',
      authorizeUrl: 'https://auth.intra.test/authorize',
      codeVerifier: 'private',
    },
  }
  expect(accountView(withAttempt)).toEqual({
    status: 'signed-out',
    attempt: {
      id: 'test',
      phase: 'waiting-browser',
      authorizeUrl: 'https://auth.intra.test/authorize',
    },
  })
  expect(accountView({ status: 'signed-in', attempt: null })).toEqual({ status: 'signed-in', attempt: null })
  expect(accountView({ status: 'signed-in', attempt: { attemptId: 'ent-1', phase: 'succeeded' } })).toEqual({
    status: 'signed-in',
    attempt: { id: 'ent-1', phase: 'succeeded' },
  })
  expect(accountView({ status: 'password-change-required', attempt: null })).toEqual({
    status: 'password-change-required',
    attempt: null,
  })
  expect(accountView({ status: 'password-change-required', attempt: null, passwordChangeReason: 'expired' })).toEqual({
    status: 'password-change-required',
    attempt: null,
    passwordChangeReason: 'expired',
  })
  expect(accountView({
    status: 'password-change-required',
    attempt: { id: 'test', phase: 'failed', errorCode: 'invalid-credentials' },
    passwordChangeReason: 'initial',
  })).toEqual({
    status: 'password-change-required',
    attempt: { id: 'test', phase: 'failed', errorCode: 'invalid-credentials' },
    passwordChangeReason: 'initial',
  })
  expect(() => accountView({ status: 'signed-out', attempt: null, passwordChangeReason: 'unknown' })).toThrow()
  for (const authorizeUrl of ['file:///tmp/example', 'javascript:alert(1)', 'http://example.com/login']) {
    expect(() => accountView({ status: 'signed-out', attempt: { id: 'test', phase: 'waiting-browser', authorizeUrl } })).toThrow()
  }
  expect(() => accountView({ status: 'unknown', attempt: null })).toThrow()
  expect(() => accountView({ status: 'signed-out', attempt: { id: 'test', phase: 'failed', expiresAt: 'tomorrow' } })).toThrow()
  expect(() => accountView({ status: 'signed-out', attempt: { id: 'test', phase: 'failed', errorCode: 'raw-server-message' } })).toThrow()
})

it('accepts enterprise and legacy login error codes without links', () => {
  for (const errorCode of [
    'no-response', 'invalid-credentials', 'account-locked', 'account-disabled',
    'company-required', 'company-mismatch',
    'password-unchanged', 'session-revoked', 'session-expired',
    'insecure-auth-url', 'tls-cert-error', 'auth-unreachable',
  ]) {
    const state = { status: 'signed-out', attempt: { id: 'test', phase: 'failed', errorCode } }
    expect(accountView(state)).toEqual(state)
  }
})

it('uses account Remote commands without returning wire secrets or links', async () => {
  const requests: unknown[] = []
  const backend = desktopAccountBackend('http://127.0.0.1:1234', (request) => {
    requests.push(request)
    return Promise.resolve({
      links: { usageUrl: 'http://localhost/usage', topUpUrl: 'http://localhost/top_up' },
      status: 'signed-out',
      attempt: null,
      token: 'private',
    })
  }, '')
  const client = { version: '1.2.3', locale: 'en', timezoneOffsetSeconds: 28_800 }
  expect(await backend.start(client)).toEqual({ status: 'signed-out', attempt: null })
  expect(await backend.signOut(client)).toEqual({ status: 'signed-out', attempt: null })
  expect(requests).toEqual([
    { namespace: 'account', method: 'startSignIn', args: { client, callbackOrigin: 'http://127.0.0.1:1234', loginSource: 'desktop' } },
    { namespace: 'account', method: 'signOut', args: { client } },
  ])
})

it('does not replay an expiry reason from an account snapshot', () => {
  const state = { status: 'signed-out', attempt: null }
  expect(accountView({ ...state, signOutReason: 'expired' })).toEqual(state)
})

it('receives direct enterprise account snapshots separately from live expiry', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  onTestFinished(async () => {
    for (const client of server.clients) client.terminate()
    await new Promise<void>((resolve, reject) => { server.close((error) => { if (error) reject(error); else resolve() }) })
  })
  const address = server.address()
  if (typeof address === 'string' || address === null) throw new Error('missing server address')
  const connected = once(server, 'connection')
  const expired = vi.fn()
  const onAnalyticsEnabledChanged = vi.fn()
  const snapshot = { status: 'signed-out', attempt: null }
  const received = Promise.withResolvers<undefined>()
  const backend = desktopAccountBackend(`http://127.0.0.1:${address.port}`, () => Promise.resolve(snapshot), 'dsh-auth-fixture=signed')
  const failed = vi.fn()
  const stop = backend.watch(
    (value) => { expect(value).toEqual(snapshot); received.resolve(undefined) }, failed, expired, onAnalyticsEnabledChanged,
  )
  onTestFinished(stop)
  const [, upgrade] = await connected as [unknown, IncomingMessage]
  expect(upgrade.headers.cookie).toBe('dsh-auth-fixture=signed')
  // Logical streams share the socket; observe their opening frames before sending data.
  const streams = new Map<string, string>()
  const opened = Promise.withResolvers<undefined>()
  const socket = [...server.clients][0]!
  socket.on('message', (data) => {
    if (!Buffer.isBuffer(data)) throw new Error('expected a Buffer WebSocket frame')
    const frame = JSON.parse(data.toString('utf8')) as { endpoint: string; streamId: string }
    streams.set(frame.endpoint, frame.streamId)
    if (streams.size === 3) opened.resolve(undefined)
  })
  await opened.promise
  socket.send(JSON.stringify({ type: 'item', streamId: streams.get('account/watch'), value: snapshot }))
  await received.promise
  socket.send(JSON.stringify({ type: 'item', streamId: streams.get('productAnalytics/watchPolicy'), value: true }))
  await vi.waitFor(() => { expect(onAnalyticsEnabledChanged).toHaveBeenLastCalledWith(true) })
  socket.send(JSON.stringify({ type: 'item', streamId: streams.get('productAnalytics/watchPolicy'), value: false }))
  await vi.waitFor(() => { expect(onAnalyticsEnabledChanged).toHaveBeenLastCalledWith(false) })
  socket.send(JSON.stringify({ type: 'item', streamId: streams.get('productAnalytics/watchPolicy'), value: true }))
  await vi.waitFor(() => { expect(onAnalyticsEnabledChanged).toHaveBeenLastCalledWith(true) })
  socket.send(JSON.stringify({ type: 'item', streamId: streams.get('productAnalytics/watchPolicy'), value: 'invalid policy' }))
  await vi.waitFor(() => { expect(onAnalyticsEnabledChanged).toHaveBeenLastCalledWith(false) })
  expect(expired).not.toHaveBeenCalled()
  socket.send(JSON.stringify({ type: 'item', streamId: streams.get('account/watchExpiry'), value: 'session-expired' }))
  await vi.waitFor(() => { expect(expired).toHaveBeenCalledOnce() })
  socket.send(JSON.stringify({ type: 'item', streamId: streams.get('account/watch'), value: { status: 'invalid', attempt: null } }))
  await vi.waitFor(() => { expect(failed).toHaveBeenCalledOnce() })
  stop()
})
