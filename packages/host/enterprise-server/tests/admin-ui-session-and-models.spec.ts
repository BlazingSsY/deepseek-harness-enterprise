/**
 * Administration console session lifecycle and cross-origin model key guard (item 64):
 * token refresh race protection, single-flight active refresh, chunked-upload keepalive,
 * server-side logout revocation, and the `clearUpstreamApiKey` payload rules.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

interface AccessBody {
  userId: string
  username: string
  displayName: string
  accessToken: string
  accessExpiresAt: number
  mustChangePassword: boolean
  sessionExpiresAt?: number
}

interface SessionShape {
  accessToken: string
  accessExpiresAt: number
  mustChangePassword: boolean
  sessionExpiresAt?: number
}

interface SessionModule {
  startSession: (body: AccessBody) => void
  endSession: (message?: string, token?: string) => void
  getSession: () => SessionShape | undefined
  sessionNotice: () => string | undefined
  updateSessionTokens: (patch: { accessToken: string; accessExpiresAt: number; sessionExpiresAt?: number }, expectedToken: string) => void
  markUserActivity: (now?: number) => boolean
  getLastActivityAt: () => number
  setLastActivityAtForTest: (value: number) => void
}

interface UploadFile {
  readonly name: string
  readonly size: number
  slice(start?: number, end?: number): Blob
}

interface ApiModule {
  refreshAdminSession: (options?: { force?: boolean }) => Promise<boolean>
  logoutAdmin: () => Promise<void>
  uploadReleaseArtifact: (options: { releaseId: string; targetKey: string; file: UploadFile }) => Promise<unknown>
  isCrossOriginUpstreamChange: (
    model: { upstreamBaseUrl: string; hasUpstreamApiKey: boolean } | undefined, next: string | undefined,
  ) => boolean
  upstreamKeyPayload: (typedKey: string | undefined, clear: boolean, crossOrigin: boolean) => Record<string, unknown>
  fieldLabel: (field: string) => string
  api: <T>(path: string, options?: { method?: string; body?: unknown }) => Promise<T>
}

// Computed paths keep the browser-only sources out of the Host type program.
const source = (name: string): string => new URL('../admin-ui/src/' + name, import.meta.url).href

let session: SessionModule
let client: ApiModule

beforeAll(async () => {
  session = await import(source('session.ts')) as SessionModule
  client = await import(source('api.ts')) as ApiModule
})

interface Call {
  url: string
  method: string
  authorization: string | null
  body: unknown
}

const calls: Call[] = []

function record(url: string, init: RequestInit | undefined): void {
  const body = init?.body
  calls.push({
    url,
    method: init?.method ?? 'GET',
    authorization: new Headers(init?.headers).get('authorization'),
    body: typeof body === 'string' ? JSON.parse(body) : body,
  })
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function stubFetch(handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>): void {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    record(url, init)
    return await handler(url, init)
  }))
}

function signIn(overrides: Partial<AccessBody> = {}): string {
  const body: AccessBody = {
    userId: 'u_admin', username: 'admin', displayName: '管理员', accessToken: 'tok_0',
    accessExpiresAt: Date.now() + 60_000, mustChangePassword: false, sessionExpiresAt: Date.now() + 8 * 3_600_000, ...overrides,
  }
  session.startSession(body)
  return body.accessToken
}

function refreshBody(token: string, accessExpiresAt = Date.now() + 15 * 60_000, sessionExpiresAt = Date.now() + 7 * 3_600_000) {
  return { accessToken: token, expiresIn: 900, accessExpiresAt, expiresAt: accessExpiresAt, sessionExpiresAt }
}

beforeEach(() => {
  calls.length = 0
  session.setLastActivityAtForTest(Date.now())
})

afterEach(() => {
  session.endSession()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('updateSessionTokens', () => {
  it('replaces the token only when the expected token is still current', () => {
    const token = signIn({ sessionExpiresAt: 111 })
    session.updateSessionTokens({ accessToken: 'tok_1', accessExpiresAt: Date.now() + 900_000, sessionExpiresAt: 222 }, token)
    expect(session.getSession()).toMatchObject({ accessToken: 'tok_1', sessionExpiresAt: 222, mustChangePassword: false })

    // A late refresh for the replaced token must not overwrite the newer one.
    session.updateSessionTokens({ accessToken: 'tok_stale', accessExpiresAt: Date.now() + 900_000 }, token)
    expect(session.getSession()?.accessToken).toBe('tok_1')
  })

  it('never resurrects a session that was signed out meanwhile', () => {
    const token = signIn()
    session.endSession()
    session.updateSessionTokens({ accessToken: 'tok_1', accessExpiresAt: Date.now() + 900_000 }, token)
    expect(session.getSession()).toBeUndefined()
  })

  it('keeps sessionExpiresAt from login and throttles activity marks', () => {
    signIn({ sessionExpiresAt: 12_345 })
    expect(session.getSession()?.sessionExpiresAt).toBe(12_345)
    session.setLastActivityAtForTest(1_000_000)
    expect(session.markUserActivity(1_010_000)).toBe(false)
    expect(session.getLastActivityAt()).toBe(1_000_000)
    expect(session.markUserActivity(1_030_000)).toBe(true)
    expect(session.getLastActivityAt()).toBe(1_030_000)
  })
})

describe('refreshAdminSession', () => {
  it('shares one request among concurrent callers and stores the new token', async () => {
    const token = signIn()
    let release: (response: Response) => void = () => undefined
    stubFetch(() => new Promise<Response>((resolve) => { release = resolve }))

    const first = client.refreshAdminSession()
    const second = client.refreshAdminSession({ force: true })
    expect(second).toBe(first)
    release(json(200, refreshBody('tok_1', Date.now() + 900_000, 4_000_000_000_000)))
    await expect(first).resolves.toBe(true)

    expect(calls).toEqual([{ url: '/admin/api/auth/refresh', method: 'POST', authorization: 'Bearer ' + token, body: undefined }])
    expect(session.getSession()).toMatchObject({ accessToken: 'tok_1', sessionExpiresAt: 4_000_000_000_000 })
  })

  it('skips refresh outside the last five minutes of the token', async () => {
    signIn({ accessExpiresAt: Date.now() + 10 * 60_000 })
    stubFetch(() => json(200, refreshBody('tok_1')))
    await expect(client.refreshAdminSession({ force: true })).resolves.toBe(false)
    expect(calls).toEqual([])
  })

  it('stops at the absolute 8-hour cap and for expired or password-change sessions', async () => {
    stubFetch(() => json(200, refreshBody('tok_1')))
    signIn({ sessionExpiresAt: Date.now() + 4_000 })
    await expect(client.refreshAdminSession({ force: true })).resolves.toBe(false)
    signIn({ mustChangePassword: true })
    await expect(client.refreshAdminSession({ force: true })).resolves.toBe(false)
    session.endSession()
    await expect(client.refreshAdminSession({ force: true })).resolves.toBe(false)
    expect(calls).toEqual([])
  })

  it('lets an idle console lapse unless forced', async () => {
    signIn()
    session.setLastActivityAtForTest(Date.now() - 6 * 60_000)
    stubFetch(() => json(200, refreshBody('tok_1')))
    await expect(client.refreshAdminSession()).resolves.toBe(false)
    expect(calls).toEqual([])
    await expect(client.refreshAdminSession({ force: true })).resolves.toBe(true)
    expect(calls).toHaveLength(1)
  })

  it('ends the session on 401 and routes 403 codes through the rejection flow', async () => {
    signIn()
    stubFetch(() => json(401, { error: { code: 'token_expired' } }))
    await expect(client.refreshAdminSession()).resolves.toBe(false)
    expect(session.getSession()).toBeUndefined()
    expect(session.sessionNotice()).toContain('登录已过期')

    signIn()
    stubFetch(() => json(403, { error: { code: 'account_disabled' } }))
    await expect(client.refreshAdminSession()).resolves.toBe(false)
    expect(session.getSession()).toBeUndefined()

    signIn()
    stubFetch(() => json(403, { error: { code: 'password_change_required' } }))
    await expect(client.refreshAdminSession()).resolves.toBe(false)
    expect(session.getSession()?.mustChangePassword).toBe(true)
  })

  it('fails silently on network errors and keeps the current session', async () => {
    const token = signIn()
    stubFetch(() => { throw new TypeError('Failed to fetch') })
    await expect(client.refreshAdminSession()).resolves.toBe(false)
    expect(session.getSession()?.accessToken).toBe(token)
    stubFetch(() => json(500, { error: { code: 'internal' } }))
    await expect(client.refreshAdminSession()).resolves.toBe(false)
    expect(session.getSession()?.accessToken).toBe(token)
  })

  it('drops a refresh response that arrives after sign-out', async () => {
    signIn()
    let release: (response: Response) => void = () => undefined
    stubFetch(() => new Promise<Response>((resolve) => { release = resolve }))
    const pending = client.refreshAdminSession()
    session.endSession()
    release(json(200, refreshBody('tok_1')))
    await expect(pending).resolves.toBe(false)
    expect(session.getSession()).toBeUndefined()
  })
})

describe('logoutAdmin', () => {
  it('revokes the token on the server and clears the local session', async () => {
    const token = signIn()
    stubFetch(() => json(200, { ok: true }))
    await client.logoutAdmin()
    expect(calls).toEqual([{ url: '/admin/api/auth/logout', method: 'POST', authorization: 'Bearer ' + token, body: undefined }])
    expect(session.getSession()).toBeUndefined()
  })

  it('clears the local session on network failure', async () => {
    signIn()
    stubFetch(() => { throw new TypeError('Failed to fetch') })
    await client.logoutAdmin()
    expect(session.getSession()).toBeUndefined()
  })

  it('gives up after three seconds without AbortSignal.timeout', async () => {
    signIn()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    stubFetch((_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => { reject(new DOMException('aborted', 'AbortError')) })
    }))
    let done = false
    const pending = client.logoutAdmin().then(() => { done = true })
    await vi.advanceTimersByTimeAsync(2_999)
    expect(done).toBe(false)
    expect(session.getSession()).toBeDefined()
    await vi.advanceTimersByTimeAsync(1)
    await pending
    expect(session.getSession()).toBeUndefined()
  })

  it('skips the request when nobody is signed in', async () => {
    stubFetch(() => json(200, { ok: true }))
    await client.logoutAdmin()
    expect(calls).toEqual([])
  })
})

describe('uploadReleaseArtifact keepalive', () => {
  it('refreshes the token before each part and sends every part with the latest token', async () => {
    signIn({ accessToken: 'tok_0' })
    // An idle administrator still keeps the upload alive: the keepalive is forced.
    session.setLastActivityAtForTest(Date.now() - 60 * 60_000)
    let issued = 0
    stubFetch((url) => {
      if (url === '/admin/api/releases/rel_1/uploads') return json(200, { uploadId: 'upl_1', chunkBytes: 4, expiresAt: 0 })
      if (url === '/admin/api/auth/refresh') {
        issued += 1
        // Each new token is again close to expiry, so every part needs a fresh one.
        return json(200, refreshBody('tok_' + String(issued), Date.now() + 60_000))
      }
      if (url.startsWith('/admin/api/releases/uploads/upl_1/parts/')) {
        const index = Number(url.slice(url.lastIndexOf('/') + 1))
        return json(200, { uploadId: 'upl_1', partIndex: index, receivedBytes: Math.min((index + 1) * 4, 10), nextPartIndex: index + 1 })
      }
      if (url === '/admin/api/releases/uploads/upl_1/complete') return json(200, { artifact: {}, release: {} })
      return json(404, { error: { code: 'not_found' } })
    })
    const file: UploadFile = { name: 'setup.exe', size: 10, slice: (start = 0, end = 10) => new Blob([new Uint8Array(end - start)]) }

    await client.uploadReleaseArtifact({ releaseId: 'rel_1', targetKey: 'win-x64-nsis', file })

    expect(calls.map(call => [call.method, call.url, call.authorization])).toEqual([
      ['POST', '/admin/api/releases/rel_1/uploads', 'Bearer tok_0'],
      ['POST', '/admin/api/auth/refresh', 'Bearer tok_0'],
      ['PUT', '/admin/api/releases/uploads/upl_1/parts/0', 'Bearer tok_1'],
      ['POST', '/admin/api/auth/refresh', 'Bearer tok_1'],
      ['PUT', '/admin/api/releases/uploads/upl_1/parts/1', 'Bearer tok_2'],
      ['POST', '/admin/api/auth/refresh', 'Bearer tok_2'],
      ['PUT', '/admin/api/releases/uploads/upl_1/parts/2', 'Bearer tok_3'],
      ['POST', '/admin/api/releases/uploads/upl_1/complete', 'Bearer tok_3'],
    ])
  })

  it('stops refreshing near the absolute cap but keeps uploading with the current token', async () => {
    signIn({ accessToken: 'tok_0', sessionExpiresAt: Date.now() + 3_000 })
    stubFetch((url) => {
      if (url === '/admin/api/releases/rel_1/uploads') return json(200, { uploadId: 'upl_1', chunkBytes: 4, expiresAt: 0 })
      if (url.includes('/parts/')) return json(200, { uploadId: 'upl_1', partIndex: 0, receivedBytes: 4, nextPartIndex: 1 })
      return json(200, { artifact: {}, release: {} })
    })
    const file: UploadFile = { name: 'setup.exe', size: 8, slice: (start = 0, end = 8) => new Blob([new Uint8Array(end - start)]) }
    await client.uploadReleaseArtifact({ releaseId: 'rel_1', targetKey: 'win-x64-nsis', file })
    expect(calls.some(call => call.url === '/admin/api/auth/refresh')).toBe(false)
    expect(calls.filter(call => call.url.includes('/parts/')).map(call => call.authorization)).toEqual(['Bearer tok_0', 'Bearer tok_0'])
  })
})

describe('cross-origin upstream API key guard', () => {
  const model = { upstreamBaseUrl: 'http://10.24.8.15:8000/v1', hasUpstreamApiKey: true }

  it('treats same-origin path tweaks as safe', () => {
    expect(client.isCrossOriginUpstreamChange(model, 'http://10.24.8.15:8000/api/v1')).toBe(false)
    expect(client.isCrossOriginUpstreamChange(model, '  http://10.24.8.15:8000/v1  ')).toBe(false)
  })

  it('detects host, port, and protocol changes', () => {
    expect(client.isCrossOriginUpstreamChange(model, 'http://10.24.8.16:8000/v1')).toBe(true)
    expect(client.isCrossOriginUpstreamChange(model, 'http://10.24.8.15:9000/v1')).toBe(true)
    expect(client.isCrossOriginUpstreamChange(model, 'https://10.24.8.15:8000/v1')).toBe(true)
  })

  it('ignores new models, models without a key, and unparsable input', () => {
    expect(client.isCrossOriginUpstreamChange(undefined, 'http://other/v1')).toBe(false)
    expect(client.isCrossOriginUpstreamChange({ ...model, hasUpstreamApiKey: false }, 'http://other/v1')).toBe(false)
    expect(client.isCrossOriginUpstreamChange(model, 'not a url')).toBe(false)
    expect(client.isCrossOriginUpstreamChange(model, undefined)).toBe(false)
  })

  it('builds the key payload for save and probe requests', () => {
    expect(client.upstreamKeyPayload('  sk-new  ', false, true)).toEqual({ upstreamApiKey: 'sk-new' })
    expect(client.upstreamKeyPayload(undefined, true, true)).toEqual({ clearUpstreamApiKey: true })
    expect(client.upstreamKeyPayload('sk-ignored', true, true)).toEqual({ clearUpstreamApiKey: true })
    // Same-origin edits keep the “leave blank to retain” behavior and never clear.
    expect(client.upstreamKeyPayload('   ', true, false)).toEqual({})
    expect(client.upstreamKeyPayload('sk-new', false, false)).toEqual({ upstreamApiKey: 'sk-new' })
  })

  it('surfaces the backend cross_origin_api_key_required error in Chinese', async () => {
    signIn()
    stubFetch(() => json(400, { error: { code: 'cross_origin_api_key_required' } }))
    await expect(client.api('/models/m1', { method: 'PATCH', body: { upstreamBaseUrl: 'http://other/v1' } })).rejects.toMatchObject({
      status: 400, message: '上游网关地址已跨源变更，请重新输入新 API Key 或勾选清空原密钥',
    })
    stubFetch(() => json(429, { error: { code: 'too_many_requests' } }))
    await expect(client.api('/models')).rejects.toMatchObject({ message: '请求过于频繁，请稍后重试' })
    expect(session.getSession()).toBeDefined()
  })

  it('labels the new invalid_request fields', () => {
    expect(client.fieldLabel('clearUpstreamApiKey')).toBe('清空原密钥')
    expect(client.fieldLabel('oldPassword')).toBe('当前密码')
    expect(client.fieldLabel('newPassword')).toBe('新密码')
    expect(client.fieldLabel('n')).toBe('候选回复数')
    expect(client.fieldLabel('max_tokens')).toBe('最大输出长度')
    expect(client.fieldLabel('max_completion_tokens')).toBe('最大输出长度')
  })
})
