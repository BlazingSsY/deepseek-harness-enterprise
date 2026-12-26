/** Unit tests for the shared WebSocket upgrade Origin guard. */
import type { IncomingHttpHeaders } from 'node:http'
import { describe, expect, it } from 'vitest'
import { isAllowedSameOriginMutation, isAllowedUpgradeOrigin, type UpgradeOriginPolicy } from '../src/http/origin-guard.ts'

function headers(values: Record<string, string | string[]>): IncomingHttpHeaders {
  return values
}

describe('isAllowedUpgradeOrigin', () => {
  it('accepts a same-origin Origin derived from Host and encrypted socket state', () => {
    expect(isAllowedUpgradeOrigin(headers({ host: 'harness.jz', origin: 'https://harness.jz' }), true, 'require-same-origin')).toBe(true)
    expect(isAllowedUpgradeOrigin(headers({ host: '127.0.0.1:18088', origin: 'http://127.0.0.1:18088' }), false, 'require-same-origin')).toBe(true)
    expect(isAllowedUpgradeOrigin(headers({ host: 'harness.jz', origin: 'http://evil.example' }), true, 'require-same-origin')).toBe(false)
  })

  it('prefers X-Forwarded-Host and X-Forwarded-Proto values only from trusted proxies', () => {
    const trusted = { remoteAddress: '127.0.0.1' }
    const untrusted = { remoteAddress: '203.0.113.10' }
    const h = headers({
      host: 'internal:18088',
      origin: 'https://harness.jz',
    })
    h['x-forwarded-host'] = 'harness.jz, proxy.internal'
    h['x-forwarded-proto'] = 'HTTPS, http'
    expect(isAllowedUpgradeOrigin(h, false, 'require-same-origin', undefined, trusted)).toBe(true)
    expect(isAllowedUpgradeOrigin(h, false, 'require-same-origin', undefined, untrusted)).toBe(false)
    expect(isAllowedUpgradeOrigin(h, false, 'require-same-origin')).toBe(false)

    const arrayHeaders: IncomingHttpHeaders = {}
    arrayHeaders['x-forwarded-host'] = ['harness.jz, proxy.internal', 'second']
    arrayHeaders['x-forwarded-proto'] = ['https']
    arrayHeaders.origin = 'https://harness.jz'
    expect(isAllowedUpgradeOrigin(arrayHeaders, false, 'require-same-origin', undefined, trusted)).toBe(true)
    expect(isAllowedUpgradeOrigin(arrayHeaders, false, 'require-same-origin', undefined, untrusted)).toBe(false)

    const emptyArrayHost: IncomingHttpHeaders = {}
    emptyArrayHost['x-forwarded-host'] = []
    emptyArrayHost.host = 'fallback.jz'
    emptyArrayHost.origin = 'http://fallback.jz'
    expect(isAllowedUpgradeOrigin(emptyArrayHost, false, 'require-same-origin', undefined, trusted)).toBe(true)
  })

  it('validates same-origin HTTP mutations with Origin, Sec-Fetch-Site, or Referer', () => {
    const base = { host: 'harness.jz' }
    expect(isAllowedSameOriginMutation(headers({ ...base, origin: 'https://harness.jz' }), true)).toBe(true)
    expect(isAllowedSameOriginMutation(headers({ ...base, origin: 'https://evil.example' }), true)).toBe(false)
    expect(isAllowedSameOriginMutation(headers({ ...base, 'sec-fetch-site': 'same-origin' }), true)).toBe(true)
    expect(isAllowedSameOriginMutation(headers({ ...base, 'sec-fetch-site': 'cross-site' }), true)).toBe(false)
    expect(isAllowedSameOriginMutation(headers({ ...base, referer: 'https://harness.jz/app/' }), true)).toBe(true)
    expect(isAllowedSameOriginMutation(headers({ ...base, referer: 'https://evil.example/form' }), true)).toBe(false)
    expect(isAllowedSameOriginMutation(headers(base), true)).toBe(false)
  })

  it('falls back to direct socket/proto when forwarded headers are absent or empty', () => {
    const emptyProto = headers({
      host: 'harness.jz',
      origin: 'http://harness.jz',
    })
    emptyProto['x-forwarded-proto'] = '   '
    expect(isAllowedUpgradeOrigin(emptyProto, false, 'require-same-origin')).toBe(true)

    expect(isAllowedUpgradeOrigin(headers({ origin: 'http://harness.jz' }), false, 'require-same-origin')).toBe(false)
    expect(isAllowedUpgradeOrigin(headers({ host: '   ', origin: 'http://harness.jz' }), false, 'require-same-origin')).toBe(false)
    expect(isAllowedUpgradeOrigin(headers({ host: 'evil.jz/path', origin: 'http://evil.jz' }), false, 'require-same-origin')).toBe(false)
    expect(isAllowedUpgradeOrigin(headers({ host: 'user@evil.jz', origin: 'http://evil.jz' }), false, 'require-same-origin')).toBe(false)
    expect(isAllowedUpgradeOrigin(headers({ host: 'evil jz', origin: 'http://evil.jz' }), false, 'require-same-origin')).toBe(false)
  })

  it('rejects non-http(s) forwarded protocols and unparseable host values', () => {
    const ftp = headers({
      host: 'harness.jz',
      origin: 'https://harness.jz',
      'x-forwarded-proto': 'ftp',
    })
    expect(isAllowedUpgradeOrigin(ftp, true, 'require-same-origin', undefined, {
      remoteAddress: '127.0.0.1',
      trustedProxies: { isTrusted: ip => ip === '127.0.0.1' },
    })).toBe(false)

    const badHost = headers({
      host: '[',
      origin: 'https://harness.jz',
    })
    expect(isAllowedUpgradeOrigin(badHost, true, 'require-same-origin')).toBe(false)
  })

  it('adds an optional configured public origin and ignores malformed or blank values', () => {
    const h = headers({ host: 'internal:18088', origin: 'https://public.example' })
    expect(isAllowedUpgradeOrigin(h, false, 'require-same-origin', 'https://public.example/')).toBe(true)
    expect(isAllowedUpgradeOrigin(h, false, 'require-same-origin', 'not a url')).toBe(false)
    expect(isAllowedUpgradeOrigin(h, false, 'require-same-origin', '   ')).toBe(false)
    expect(isAllowedUpgradeOrigin(headers({ host: 'internal:18088' }), false, 'same-origin-or-absent', 'https://public.example')).toBe(true)
  })

  it('applies missing-Origin policy differentiation', () => {
    const h = headers({ host: 'harness.jz' })
    expect(isAllowedUpgradeOrigin(h, true, 'same-origin-or-absent')).toBe(true)
    expect(isAllowedUpgradeOrigin(h, true, 'require-same-origin')).toBe(false)
    expect(isAllowedUpgradeOrigin(h, true, 'same-origin-or-absent', 'https://public.example')).toBe(true)
  })

  it('rejects malformed, empty, null, non-string, and unparseable Origin headers', () => {
    const base = headers({ host: 'harness.jz', origin: 'https://harness.jz' })
    const emptyOrigin = headers({ host: 'harness.jz', origin: '' })
    const whitespaceOrigin = headers({ host: 'harness.jz', origin: '   ' })
    const nullOrigin = headers({ host: 'harness.jz', origin: 'null' })
    const badUrlOrigin = headers({ host: 'harness.jz', origin: 'http://[bad' })
    const nonStringHeaders: IncomingHttpHeaders = { host: 'harness.jz' }
    Reflect.set(nonStringHeaders, 'origin', ['https://harness.jz'])
    expect(isAllowedUpgradeOrigin(base, true, 'require-same-origin')).toBe(true)
    expect(isAllowedUpgradeOrigin(emptyOrigin, true, 'require-same-origin')).toBe(false)
    expect(isAllowedUpgradeOrigin(whitespaceOrigin, true, 'require-same-origin')).toBe(false)
    expect(isAllowedUpgradeOrigin(nullOrigin, true, 'same-origin-or-absent')).toBe(false)
    expect(isAllowedUpgradeOrigin(badUrlOrigin, true, 'same-origin-or-absent')).toBe(false)
    expect(isAllowedUpgradeOrigin(nonStringHeaders, true, 'same-origin-or-absent')).toBe(false)
  })

  it('rejects any present Origin when no allowed origin could be derived', () => {
    const policy: UpgradeOriginPolicy = 'same-origin-or-absent'
    expect(isAllowedUpgradeOrigin(headers({ origin: 'https://harness.jz' }), false, policy)).toBe(false)
  })
})
