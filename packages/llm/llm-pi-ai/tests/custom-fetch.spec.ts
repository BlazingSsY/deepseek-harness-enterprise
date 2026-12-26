/** Keyless and per-provider self-signed TLS behavior of the custom model transport. */
import { readFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import { createCustomProviderFetch, KEYLESS_API_KEY_PLACEHOLDER } from '../src/custom-fetch.ts'
import { resolveProfiles } from '../src/config.ts'
import { discoverModels, TLS_DISCOVERY_PROVIDER_MARKER } from '../src/discovery.ts'
import { assemble } from './assemble.ts'
import { memoryAuth } from './auth-double.ts'
import { anthropicTextEvents, textEvents } from './mock-server.ts'

const cert = readFileSync(new URL('./fixtures/self-signed-cert.pem', import.meta.url), 'utf8')
const key = readFileSync(new URL('./fixtures/self-signed-key.pem', import.meta.url), 'utf8')

const servers: Server[] = []
const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => {
    server.close(() => { resolve() })
    server.closeAllConnections()
  })))
  vi.unstubAllEnvs()
})

const responsesTextEvents = [
  JSON.stringify({ type: 'response.created', response: { id: 'resp_1' } }),
  JSON.stringify({
    type: 'response.output_item.added',
    output_index: 0,
    item: { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'hello', annotations: [] }] },
  }),
  JSON.stringify({
    type: 'response.output_item.done',
    output_index: 0,
    item: { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'hello', annotations: [] }] },
  }),
  JSON.stringify({
    type: 'response.completed',
    response: {
      id: 'resp_1', status: 'completed',
      output: [{ type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'hello', annotations: [] }] }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    },
  }),
]

interface CapturedRequest {
  path: string
  headers: IncomingMessage['headers']
}

/** Scripted local HTTPS endpoint for discovery and all three chat protocols. */
async function secureServer(): Promise<{ url: string; requests: CapturedRequest[] }> {
  const requests: CapturedRequest[] = []
  const server = createHttpsServer({ key, cert }, (request: IncomingMessage, response: ServerResponse) => {
    requests.push({ path: request.url ?? '', headers: request.headers })
    request.resume()
    request.on('end', () => {
      const path = new URL(request.url ?? '/', 'https://x').pathname
      if (path.endsWith('/models')) {
        const body = JSON.stringify({ data: [{ id: 'local-model' }] })
        response.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) })
        response.end(body)
        return
      }
      let events: (string | { event: string; data: string })[]
      if (path.endsWith('/chat/completions')) events = textEvents
      else if (path.endsWith('/responses')) events = responsesTextEvents
      else if (path.endsWith('/messages')) events = anthropicTextEvents
      else {
        response.writeHead(404, { 'content-type': 'application/json' })
        response.end('{}')
        return
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const event of events) {
        response.write(typeof event === 'string' ? `data: ${event}\n\n` : `event: ${event.event}\ndata: ${event.data}\n\n`)
      }
      response.end()
    })
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return { url: `https://127.0.0.1:${address.port}`, requests }
}

/** Scripted local HTTP endpoint for plain keyless protocol inference. */
async function plainServer(): Promise<{ url: string; requests: CapturedRequest[] }> {
  const requests: CapturedRequest[] = []
  const server = createHttpServer((request: IncomingMessage, response: ServerResponse) => {
    requests.push({ path: request.url ?? '', headers: request.headers })
    request.resume()
    request.on('end', () => {
      const path = new URL(request.url ?? '/', 'http://x').pathname
      let events: (string | { event: string; data: string })[]
      if (path.endsWith('/chat/completions')) events = textEvents
      else if (path.endsWith('/responses')) events = responsesTextEvents
      else if (path.endsWith('/messages')) events = anthropicTextEvents
      else {
        response.writeHead(404, { 'content-type': 'application/json' })
        response.end('{}')
        return
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const event of events) {
        response.write(typeof event === 'string' ? `data: ${event}\n\n` : `event: ${event.event}\ndata: ${event.data}\n\n`)
      }
      response.end()
    })
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return { url: `http://127.0.0.1:${address.port}`, requests }
}

async function providerContext(providers: Record<string, LlmPiAi.PiAiProviderProfile>): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(LlmPiAi, { providers })
  return ctx
}

describe('custom provider fetch', () => {
  it('strips placeholder and empty auth headers while preserving real configured ones', async () => {
    const baseFetch = vi.fn<typeof fetch>(async () => new Response('ok'))
    const custom = createCustomProviderFetch({ stripAuthHeaders: true, baseFetch })

    await custom('https://acme.test/v1', {
      headers: {
        Authorization: `Bearer ${KEYLESS_API_KEY_PLACEHOLDER}`,
        'x-api-key': KEYLESS_API_KEY_PLACEHOLDER,
        'x-tenant': 'intranet',
      },
    })
    await custom('https://acme.test/v1', { headers: { Authorization: 'Bearer real-key', 'x-api-key': 'real-key' } })
    await custom('https://acme.test/v1', { headers: { Authorization: '  ', 'x-api-key': '' } })

    const first = new Headers(baseFetch.mock.calls[0]?.[1]?.headers)
    expect(first.has('authorization')).toBe(false)
    expect(first.has('x-api-key')).toBe(false)
    expect(first.get('x-tenant')).toBe('intranet')
    const second = new Headers(baseFetch.mock.calls[1]?.[1]?.headers)
    expect(second.get('authorization')).toBe('Bearer real-key')
    expect(second.get('x-api-key')).toBe('real-key')
    const third = new Headers(baseFetch.mock.calls[2]?.[1]?.headers)
    expect(third.has('authorization')).toBe(false)
    expect(third.has('x-api-key')).toBe(false)
    custom.close()
    custom.close()
  })

  it('forwards the sanitized request through DSH_LOCAL_LLM_BRIDGE_URL and streams the bridged response', async () => {
    const captured: Array<{ authorization?: string; payload: Record<string, unknown> }> = []
    const bridge = createHttpServer((request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      request.on('end', () => {
        captured.push({
          ...(typeof request.headers.authorization === 'string' ? { authorization: request.headers.authorization } : {}),
          payload: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
        })
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write('data: first\n\n')
        setTimeout(() => {
          response.write('data: second\n\n')
          response.end()
        }, 20)
      })
    })
    servers.push(bridge)
    await new Promise<void>(resolve => bridge.listen(0, '127.0.0.1', resolve))
    const address = bridge.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_URL', `http://127.0.0.1:${String(address.port)}/local-llm-forward`)
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_TOKEN', 'bridge-token-test')

    const baseFetch = vi.fn<typeof fetch>(async () => new Response('should-not-use-base'))
    const custom = createCustomProviderFetch({
      stripAuthHeaders: true, tlsInsecureSkipVerify: true, allowLocalBridge: true, baseFetch,
    })
    const response = await custom('https://acme.test/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${KEYLESS_API_KEY_PLACEHOLDER}`,
        'x-api-key': KEYLESS_API_KEY_PLACEHOLDER,
        'x-tenant': 'intranet',
      },
      body: JSON.stringify({ model: 'local-model', stream: true }),
    })
    custom.close()
    expect(baseFetch).not.toHaveBeenCalled()
    expect(captured).toHaveLength(1)
    expect(captured[0]?.authorization).toBe('Bearer bridge-token-test')
    expect(captured[0]?.payload).toMatchObject({
      url: 'https://acme.test/v1/chat/completions',
      method: 'POST',
      headers: { 'x-tenant': 'intranet' },
      tlsInsecureSkipVerify: true,
    })
    const forwardedHeaders = captured[0]?.payload['headers'] as Record<string, string>
    expect(forwardedHeaders['authorization']).toBeUndefined()
    expect(forwardedHeaders['x-api-key']).toBeUndefined()
    expect(Buffer.from(String(captured[0]?.payload['body']), 'base64').toString('utf8'))
      .toBe(JSON.stringify({ model: 'local-model', stream: true }))
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('data: first\n\ndata: second\n\n')
  })

  it('forces the loopback bridge unless allowLocalBridge is false and trustedDirectOrigin matches exactly', async () => {
    let bridgeHits = 0
    const bridge = createHttpServer((request: IncomingMessage, response: ServerResponse) => {
      bridgeHits += 1
      request.resume()
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end('bridged-response')
    })
    servers.push(bridge)
    await new Promise<void>(resolve => bridge.listen(0, '127.0.0.1', resolve))
    const address = bridge.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_URL', `http://127.0.0.1:${String(address.port)}/local-llm-forward`)
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_TOKEN', 'bridge-token-test')

    const baseFetch = vi.fn<typeof fetch>(async () => new Response('direct-ok', { status: 200 }))
    const defaultCustom = createCustomProviderFetch({ baseFetch })
    const explicitOff = createCustomProviderFetch({ allowLocalBridge: false, baseFetch })
    const originMismatch = createCustomProviderFetch({
      allowLocalBridge: false, trustedDirectOrigin: 'https://acme.test', baseFetch,
    })
    const malformedUrl = createCustomProviderFetch({
      allowLocalBridge: false, trustedDirectOrigin: 'https://acme.test', baseFetch,
    })
    const trusted = createCustomProviderFetch({
      allowLocalBridge: false, trustedDirectOrigin: 'https://acme.test', baseFetch,
    })
    expect(await (await defaultCustom('https://acme.test/v1/models')).text()).toBe('bridged-response')
    expect(await (await explicitOff('https://acme.test/v1/models')).text()).toBe('bridged-response')
    expect(await (await originMismatch('https://other.example/v1/models')).text()).toBe('bridged-response')
    expect(await (await malformedUrl('not a valid url')).text()).toBe('bridged-response')
    expect(baseFetch).not.toHaveBeenCalled()
    expect(bridgeHits).toBe(4)

    expect(await (await trusted('https://acme.test/v1/models')).text()).toBe('direct-ok')
    expect(baseFetch).toHaveBeenCalledTimes(1)
    expect(bridgeHits).toBe(4)
    defaultCustom.close()
    explicitOff.close()
    originMismatch.close()
    malformedUrl.close()
    trusted.close()
  })

  it('returns a bridged 302 without following the Location redirect', async () => {
    let upstreamHits = 0
    const upstream = createHttpServer((request: IncomingMessage, response: ServerResponse) => {
      upstreamHits += 1
      request.resume()
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end('should-not-be-reached')
    })
    servers.push(upstream)
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
    const upstreamAddress = upstream.address()
    if (upstreamAddress === null || typeof upstreamAddress === 'string') throw new Error('no port')
    const upstreamUrl = `http://127.0.0.1:${String(upstreamAddress.port)}/redirect-target`

    const bridge = createHttpServer((request: IncomingMessage, response: ServerResponse) => {
      request.resume()
      response.writeHead(302, { location: upstreamUrl })
      response.end('redirected')
    })
    servers.push(bridge)
    await new Promise<void>(resolve => bridge.listen(0, '127.0.0.1', resolve))
    const address = bridge.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_URL', `http://127.0.0.1:${String(address.port)}/local-llm-forward`)
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_TOKEN', 'bridge-token-test')

    const custom = createCustomProviderFetch({ allowLocalBridge: true })
    const response = await custom('https://acme.test/v1/chat/completions', {
      method: 'POST',
      body: 'payload',
    })
    custom.close()
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(upstreamUrl)
    expect(await response.text()).toBe('redirected')
    expect(upstreamHits).toBe(0)
  })

  it('returns bridge 503 verbatim without direct fallback and strips a legacy fallback header', async () => {
    const bridge = createHttpServer((request: IncomingMessage, response: ServerResponse) => {
      request.resume()
      response.writeHead(503, { 'content-type': 'application/json', 'x-dsh-bridge-fallback': 'direct' })
      response.end('{"error":{"code":"local_llm_tunnel_offline"}}')
    })
    servers.push(bridge)
    await new Promise<void>(resolve => bridge.listen(0, '127.0.0.1', resolve))
    const address = bridge.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_URL', `http://127.0.0.1:${String(address.port)}/local-llm-forward`)
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_TOKEN', 'bridge-token-test')

    const upstream = await secureServer()
    const baseFetch = vi.fn<typeof fetch>(async () => new Response('direct-ok', { status: 200 }))
    const custom = createCustomProviderFetch({
      stripAuthHeaders: true,
      tlsInsecureSkipVerify: true,
      allowLocalBridge: true,
      baseFetch,
    })
    const response = await custom(`${upstream.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${KEYLESS_API_KEY_PLACEHOLDER}`,
        'x-api-key': KEYLESS_API_KEY_PLACEHOLDER,
        'x-tenant': 'intranet',
      },
      body: 'payload',
    })
    custom.close()
    expect(response.status).toBe(503)
    expect(response.headers.get('x-dsh-bridge-fallback')).toBeNull()
    expect(await response.json()).toEqual({ error: { code: 'local_llm_tunnel_offline' } })
    expect(baseFetch).not.toHaveBeenCalled()
    expect(upstream.requests).toEqual([])
  })

  it('propagates bridge network errors without falling back to direct fetch', async () => {
    const bridge = createHttpServer((request: IncomingMessage, response: ServerResponse) => {
      request.resume()
      response.end()
    })
    servers.push(bridge)
    await new Promise<void>(resolve => bridge.listen(0, '127.0.0.1', resolve))
    const address = bridge.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    const bridgePort = address.port
    await new Promise<void>((resolve) => { bridge.close(() => { resolve() }) })
    servers.splice(servers.indexOf(bridge), 1)
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_URL', `http://127.0.0.1:${String(bridgePort)}/local-llm-forward`)
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_TOKEN', 'bridge-token-test')

    const upstream = await secureServer()
    const baseFetch = vi.fn<typeof fetch>(async () => new Response('direct-ok', { status: 200 }))
    const custom = createCustomProviderFetch({
      tlsInsecureSkipVerify: true,
      allowLocalBridge: true,
      baseFetch,
    })
    await expect(custom(`${upstream.url}/v1/chat/completions`, {
      method: 'POST',
      body: 'payload',
    })).rejects.toThrow()
    custom.close()
    expect(baseFetch).not.toHaveBeenCalled()
    expect(upstream.requests).toEqual([])
  })

  it('serializes every Fetch body type through the bridge and preserves bodyless bridge responses', async () => {
    const captured: string[] = []
    const bridge = createHttpServer((request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      request.on('end', () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { url: string; body: string | null }
        if (payload.url.endsWith('/empty')) {
          response.writeHead(204, { 'x-dsh-bridge-fallback': 'direct' })
          response.end()
          return
        }
        captured.push(payload.body === null ? 'NULL' : Buffer.from(payload.body, 'base64').toString('utf8'))
        response.writeHead(200, { 'content-type': 'text/plain' })
        response.end('ok')
      })
    })
    servers.push(bridge)
    await new Promise<void>(resolve => bridge.listen(0, '127.0.0.1', resolve))
    const address = bridge.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_URL', `http://127.0.0.1:${String(address.port)}/local-llm-forward`)
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_TOKEN', 'bridge-token-test')
    const custom = createCustomProviderFetch({ allowLocalBridge: true })
    const send = async (body?: BodyInit): Promise<void> => {
      const response = await custom('https://acme.test/v1', { method: 'POST', ...(body === undefined ? {} : { body }) })
      expect(response.status).toBe(200)
      await response.text()
    }
    await send(new URLSearchParams('a=1&b=2'))
    await send(new TextEncoder().encode('array-buffer').buffer)
    await send(new TextEncoder().encode('view-data'))
    await send(new Blob(['blob-data']))
    await send(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('stream-data'))
        controller.close()
      },
    }))
    const form = new FormData()
    form.append('field', 'form-value')
    await send(form)
    const empty = await custom('https://acme.test/empty')
    expect(empty.status).toBe(204)
    expect(empty.body).toBeNull()
    expect(empty.headers.get('x-dsh-bridge-fallback')).toBeNull()
    custom.close()
    expect(captured.slice(0, 5)).toEqual(['a=1&b=2', 'array-buffer', 'view-data', 'blob-data', 'stream-data'])
    expect(captured[5]).toContain('form-value')
  })

  it('passes URL, Request, and malformed URL inputs to baseFetch without bridge routing', async () => {
    const baseFetch = vi.fn<typeof fetch>(async () => new Response('ok'))
    const custom = createCustomProviderFetch({ tlsInsecureSkipVerify: true, baseFetch })
    const urlResponse = await custom(new URL('http://acme.test/v1/models'))
    expect(await urlResponse.text()).toBe('ok')
    const firstInput = baseFetch.mock.calls[0]?.[0]
    expect(firstInput).toBeInstanceOf(URL)

    const requestResponse = await custom(
      new Request('http://acme.test/v1/chat', {
        method: 'POST',
        headers: { 'x-req': '1' },
        body: '{"a":1}',
      }),
      { headers: { 'x-init': '2' } },
    )
    expect(await requestResponse.text()).toBe('ok')
    const secondInput = baseFetch.mock.calls[1]?.[0]
    expect(secondInput).toBeInstanceOf(Request)
    if (secondInput instanceof Request) {
      expect(secondInput.method).toBe('POST')
      expect(secondInput.headers.get('x-req')).toBe('1')
      expect(secondInput.headers.get('x-init')).toBe('2')
    }

    const badUrl = await custom('not a valid url', { body: 'raw' })
    expect(await badUrl.text()).toBe('ok')
    expect(baseFetch).toHaveBeenCalledTimes(3)
    custom.close()
  })

  it('rejects a self-signed certificate by default and leaves global fetch untouched when bypassed', async () => {
    const server = await secureServer()
    await expect(globalThis.fetch(`${server.url}/v1/models`)).rejects.toThrow()
    const strict = createCustomProviderFetch()
    await expect(strict(`${server.url}/v1/models`)).rejects.toThrow()
    strict.close()

    const insecure = createCustomProviderFetch({ tlsInsecureSkipVerify: true })
    const response = await insecure(`${server.url}/v1/models`)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ data: [{ id: 'local-model' }] })
    // Only that provider instance skipped validation; ordinary fetch still refuses.
    await expect(globalThis.fetch(`${server.url}/v1/models`)).rejects.toThrow()
    await expect(createCustomProviderFetch({ tlsInsecureSkipVerify: false })(`${server.url}/v1/models`)).rejects.toThrow()
    insecure.close()
  })

  it('handles request objects, redirects, compressed bodies, and abort signals on the TLS path', async () => {
    const requests: CapturedRequest[] = []
    const server = createHttpsServer({ key, cert }, (request: IncomingMessage, response: ServerResponse) => {
      requests.push({ path: request.url ?? '', headers: request.headers })
      request.resume()
      request.on('end', () => {
        if (request.url === '/redirect') {
          response.writeHead(302, { location: '/gzip' })
          response.end()
          return
        }
        if (request.url === '/gzip') {
          const body = gzipSync(JSON.stringify({ ok: true }))
          response.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
          response.end(body)
          return
        }
        if (request.url === '/slow') {
          setTimeout(() => {
            response.writeHead(200, { 'content-type': 'application/json' })
            response.end('{}')
          }, 50)
          return
        }
        response.writeHead(204)
        response.end()
      })
    })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    const url = `https://127.0.0.1:${address.port}`
    const insecure = createCustomProviderFetch({ tlsInsecureSkipVerify: true })

    const redirected = await insecure(new Request(`${url}/redirect`))
    expect(redirected.status).toBe(302)
    await redirected.body?.cancel()
    expect(requests.map(request => request.path)).toEqual(['/redirect'])

    const gzipped = await insecure(new Request(`${url}/gzip`))
    expect(await gzipped.json()).toEqual({ ok: true })
    expect(requests.map(request => request.path)).toEqual(['/redirect', '/gzip'])

    const empty = await insecure(`${url}/empty`, { method: 'HEAD' })
    expect(empty.status).toBe(204)

    const controller = new AbortController()
    const pending = insecure(`${url}/slow`, { signal: controller.signal })
    controller.abort('cancelled')
    await expect(pending).rejects.toThrow()
    insecure.close()
  })

  it('handles compressed encodings, redirects, bodyless statuses, aborts, cancel, and stream errors on the TLS path', async () => {
    const recorded: Array<{ path: string; method: string; contentType: string | null; body: string }> = []
    let markHeadersStarted = (): void => {}
    const headersStarted = new Promise<void>((resolve) => { markHeadersStarted = resolve })
    const server = createHttpsServer({ key, cert }, (request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      request.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        const path = new URL(request.url ?? '/', 'https://x').pathname
        recorded.push({
          path,
          method: request.method ?? '',
          contentType: typeof request.headers['content-type'] === 'string' ? request.headers['content-type'] : null,
          body,
        })
        if (path === '/deflate') {
          response.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'deflate' })
          response.end(deflateSync(Buffer.from('{"ok":"deflate"}')))
          return
        }
        if (path === '/br') {
          response.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'br' })
          response.end(brotliCompressSync(Buffer.from('{"ok":"br"}')))
          return
        }
        if (path === '/xgzip') {
          response.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'x-gzip' })
          response.end(gzipSync(Buffer.from('{"ok":"xgzip"}')))
          return
        }
        if (path === '/no-content') {
          response.writeHead(205)
          response.end()
          return
        }
        if (path === '/not-modified') {
          response.writeHead(304)
          response.end()
          return
        }
        if (path === '/manual' || path === '/error-redirect') {
          response.writeHead(302, { location: '/ok' })
          response.end()
          return
        }
        if (path === '/loop') {
          response.writeHead(302, { location: '/loop' })
          response.end()
          return
        }
        if (path === '/notfound-location') {
          response.writeHead(404, { location: '/ok' })
          response.end('{}')
          return
        }
        if (path === '/redirect-post') {
          response.writeHead(302, { location: '/final' })
          response.end()
          return
        }
        if (path === '/final') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({
            method: request.method,
            body,
            contentType: request.headers['content-type'] ?? null,
          }))
          return
        }
        if (path === '/headers-slow') {
          markHeadersStarted()
          setTimeout(() => {
            response.writeHead(200, { 'content-type': 'text/plain' })
            response.end('ok')
          }, 200)
          return
        }
        if (path === '/stream') {
          response.writeHead(200, { 'content-type': 'text/plain' })
          response.write('hello')
          return
        }
        if (path === '/truncate') {
          response.writeHead(200, { 'content-type': 'text/plain', 'content-length': '100' })
          response.write('part')
          setTimeout(() => { response.socket?.destroy() }, 20)
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{"ok":true}')
      })
    })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    const url = `https://127.0.0.1:${String(address.port)}`
    const insecure = createCustomProviderFetch({ tlsInsecureSkipVerify: true })

    expect(await (await insecure(`${url}/deflate`)).json()).toEqual({ ok: 'deflate' })
    expect(await (await insecure(`${url}/br`)).json()).toEqual({ ok: 'br' })
    expect(await (await insecure(`${url}/xgzip`)).json()).toEqual({ ok: 'xgzip' })
    expect((await insecure(`${url}/no-content`)).status).toBe(205)
    expect((await insecure(`${url}/not-modified`)).status).toBe(304)

    const manual = await insecure(`${url}/manual`, { redirect: 'manual' })
    expect(manual.status).toBe(302)
    await manual.body?.cancel()
    const errorRedirect = await insecure(`${url}/error-redirect`, { redirect: 'error' })
    expect(errorRedirect.status).toBe(302)
    await errorRedirect.body?.cancel()
    const errorOk = await insecure(`${url}/ok`, { redirect: 'error' })
    expect(errorOk.status).toBe(200)
    await errorOk.text()
    const notFoundLocation = await insecure(`${url}/notfound-location`)
    expect(notFoundLocation.status).toBe(404)
    await notFoundLocation.text()

    const postRedirect = await insecure(`${url}/redirect-post`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
      body: '{"x":1}',
    })
    expect(postRedirect.status).toBe(302)
    await postRedirect.body?.cancel()
    const inferredPost = await insecure(`${url}/final`, { body: 'inferred' })
    expect(await inferredPost.json()).toEqual({ method: 'POST', body: 'inferred', contentType: null })
    const loopRedirect = await insecure(`${url}/loop`)
    expect(loopRedirect.status).toBe(302)
    await loopRedirect.body?.cancel()

    const errorReason = new Error('custom abort')
    const abortController = new AbortController()
    const slowPromise = insecure(`${url}/headers-slow`, { signal: abortController.signal })
    await headersStarted
    abortController.abort(errorReason)
    await expect(slowPromise).rejects.toBe(errorReason)

    const streamAbort = new AbortController()
    const streamResponse = await insecure(`${url}/stream`, { signal: streamAbort.signal })
    const reader = streamResponse.body?.getReader()
    expect(reader).toBeDefined()
    const firstChunk = await reader?.read()
    expect(Buffer.from(firstChunk?.value ?? []).toString('utf8')).toBe('hello')
    streamAbort.abort(123)
    await reader?.read().catch(() => undefined)

    const cancelResponse = await insecure(`${url}/stream`)
    await cancelResponse.body?.cancel()

    const truncated = await insecure(`${url}/truncate`)
    await expect(truncated.text()).rejects.toThrow()
    insecure.close()
    insecure.close()
  })

  it('drops the insecure TLS agent when a redirect changes origin', async () => {
    const target = await secureServer()
    const source = createHttpsServer({ key, cert }, (request: IncomingMessage, response: ServerResponse) => {
      request.resume()
      request.on('end', () => {
        response.writeHead(302, { location: `${target.url}/v1/models` })
        response.end()
      })
    })
    servers.push(source)
    await new Promise<void>(resolve => source.listen(0, '127.0.0.1', resolve))
    const address = source.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    const insecure = createCustomProviderFetch({ tlsInsecureSkipVerify: true })
    const response = await insecure(`https://127.0.0.1:${String(address.port)}/redirect`)
    expect(response.status).toBe(302)
    await response.body?.cancel()
    expect(target.requests).toEqual([])
    insecure.close()
  })
})

describe('local loopback bridge isolation', () => {
  it('routes a user custom provider probe and inference stream through an online bridge', async () => {
    const captured: Array<{ authorization?: string; url: string; headers: Record<string, string> }> = []
    const bridge = createHttpServer((request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      request.on('end', () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          url: string
          headers: Record<string, string>
        }
        captured.push({
          ...(typeof request.headers.authorization === 'string' ? { authorization: request.headers.authorization } : {}),
          url: payload.url,
          headers: payload.headers,
        })
        if (payload.url.endsWith('/models')) {
          const body = JSON.stringify({ data: [{ id: 'bridged-model' }] })
          response.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) })
          response.end(body)
          return
        }
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        for (const event of textEvents) response.write(`data: ${event}\n\n`)
        response.end()
      })
    })
    servers.push(bridge)
    await new Promise<void>(resolve => bridge.listen(0, '127.0.0.1', resolve))
    const address = bridge.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_URL', `http://127.0.0.1:${String(address.port)}/local-llm-forward`)
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_TOKEN', 'bridge-token-test')

    const ctx = await providerContext({
      'custom-ollama': {
        api: 'openai-completions',
        baseURL: 'http://custom-ollama.invalid/v1',
        models: [{ id: 'bridged-model' }],
      },
    })
    const models = await ctx.llm.discoverModels('llm-pi-ai', {
      provider: 'custom-ollama',
      baseURL: 'http://custom-ollama.invalid/v1',
      api: 'openai-completions',
    })
    expect(models).toEqual([{ id: 'bridged-model', name: 'bridged-model' }])
    const result = await assemble(ctx, { provider: 'custom-ollama', model: 'bridged-model', messages: [] })
    expect(result.finish).toEqual({ kind: 'stop' })
    expect(captured.map(entry => new URL(entry.url).pathname)).toEqual(['/v1/models', '/v1/chat/completions'])
    expect(captured.every(entry => entry.authorization === 'Bearer bridge-token-test')).toBe(true)
    expect(captured.every(entry => entry.headers['authorization'] === undefined)).toBe(true)
  })

  it('routes a non-reserved custom provider through the loopback bridge when allowLocalBridge is not false', async () => {
    let bridgeHits = 0
    const bridge = createHttpServer((request: IncomingMessage, response: ServerResponse) => {
      bridgeHits += 1
      request.resume()
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const event of textEvents) response.write(`data: ${event}\n\n`)
      response.end()
    })
    servers.push(bridge)
    await new Promise<void>(resolve => bridge.listen(0, '127.0.0.1', resolve))
    const address = bridge.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_URL', `http://127.0.0.1:${String(address.port)}/local-llm-forward`)
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_TOKEN', 'bridge-token-test')

    const server = await plainServer()
    const ctx = await providerContext({
      'custom-local-bridge': {
        api: 'openai-completions',
        baseURL: `${server.url}/v1`,
        models: [{ id: 'local-model' }],
      },
    })
    const result = await assemble(ctx, { provider: 'custom-local-bridge', model: 'local-model', messages: [] })
    expect(result.finish).toEqual({ kind: 'stop' })
    expect(bridgeHits).toBe(1)
    expect(server.requests).toHaveLength(0)
  })

  it('routes PiAiAdapter({ allowLocalBridge: false }) directly to its managed gateway instead of the bridge', async () => {
    let bridgeHits = 0
    const bridge = createHttpServer((request: IncomingMessage, response: ServerResponse) => {
      bridgeHits += 1
      request.resume()
      response.writeHead(503, { 'content-type': 'application/json' })
      response.end('{"error":{"code":"local_llm_tunnel_offline"}}')
    })
    servers.push(bridge)
    await new Promise<void>(resolve => bridge.listen(0, '127.0.0.1', resolve))
    const address = bridge.address()
    if (address === null || typeof address === 'string') throw new Error('no port')
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_URL', `http://127.0.0.1:${String(address.port)}/local-llm-forward`)
    vi.stubEnv('DSH_LOCAL_LLM_BRIDGE_TOKEN', 'bridge-token-test')

    const server = await plainServer()
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter(['enterprise-managed'], new LlmPiAi.PiAiAdapter({
      profiles: () => resolveProfiles({
        'enterprise-managed': {
          api: 'openai-completions',
          baseURL: `${server.url}/v1`,
          models: [{ id: 'local-model' }],
        },
      }),
      resolveApiKey: () => Promise.resolve('managed-key'),
      auth: memoryAuth(),
      allowLocalBridge: false,
    }))

    const result = await assemble(ctx, {
      provider: 'enterprise-managed', model: 'local-model', messages: [], purpose: 'compaction',
    })
    expect(result.finish).toEqual({ kind: 'stop' })
    expect(bridgeHits).toBe(0)
    expect(server.requests).toHaveLength(1)
    expect(server.requests[0]?.headers.authorization).toBe('Bearer managed-key')
  })
})

describe('keyless discovery and per-provider TLS', () => {
  it('discovers over a stored provider that opts into skipping TLS verification without sending auth headers', async () => {
    const server = await secureServer()
    vi.stubEnv('SECURE_EMPTY_KEY', '')
    const ctx = await providerContext({
      'secure-gateway': {
        api: 'openai-completions',
        baseURL: `${server.url}/v1`,
        apiKeyEnv: 'SECURE_EMPTY_KEY',
        tlsInsecureSkipVerify: true,
        models: [{ id: 'local-model' }],
      },
    })

    const models = await ctx.llm.discoverModels('llm-pi-ai', { provider: 'secure-gateway', baseURL: `${server.url}/v1` })
    expect(models).toEqual([{ id: 'local-model', name: 'local-model' }])
    expect(server.requests[0]?.headers.authorization).toBeUndefined()
    expect(server.requests[0]?.headers['x-api-key']).toBeUndefined()
  })

  it('honors the draft TLS toggle carried by the strict-remote provider marker', async () => {
    const server = await secureServer()
    const marker = `${TLS_DISCOVERY_PROVIDER_MARKER}1`
    const ctx = await providerContext({})
    const models = await ctx.llm.discoverModels('llm-pi-ai', {
      provider: marker,
      baseURL: `${server.url}/v1`,
      api: 'anthropic-messages',
      tlsInsecureSkipVerify: true,
    })
    expect(models).toEqual([{ id: 'local-model', name: 'local-model' }])
    expect(server.requests[0]?.headers['x-api-key']).toBeUndefined()
    expect(server.requests[0]?.headers['anthropic-version']).toBe('2023-06-01')
  })

  it('lets an explicit off marker override a stored TLS-skip route', async () => {
    const server = await secureServer()
    const ctx = await providerContext({
      'secure-gateway': {
        api: 'openai-completions',
        baseURL: `${server.url}/v1`,
        tlsInsecureSkipVerify: true,
        models: [{ id: 'local-model' }],
      },
    })
    await expect(ctx.llm.discoverModels('llm-pi-ai', {
      provider: `secure-gateway${TLS_DISCOVERY_PROVIDER_MARKER}0`,
      baseURL: `${server.url}/v1`,
    })).rejects.toMatchObject({ code: 'DISCOVERY_FAILED' })
    expect(server.requests).toEqual([])
  })

  it('rejects a TLS discovery when the provider did not opt in', async () => {
    const server = await secureServer()
    const ctx = await providerContext({})
    await expect(ctx.llm.discoverModels('llm-pi-ai', {
      baseURL: `${server.url}/v1`,
      api: 'openai-completions',
    })).rejects.toMatchObject({ code: 'DISCOVERY_FAILED' })
    expect(server.requests).toEqual([])
  })
})

describe('keyless and TLS chat inference', () => {
  it.each([
    ['openai-completions', '/v1/chat/completions'],
    ['openai-responses', '/v1/responses'],
    ['anthropic-messages', '/v1/messages'],
  ] as const)('runs %s inference over a self-signed HTTPS endpoint only when opted in', async (api, path) => {
    const server = await secureServer()
    const strictCtx = await providerContext({
      'strict-local': {
        api,
        baseURL: api === 'anthropic-messages' ? server.url : `${server.url}/v1`,
        tlsInsecureSkipVerify: false,
        models: [{ id: 'local-model' }],
      },
    })
    const strict = await assemble(strictCtx, { provider: 'strict-local', model: 'local-model', messages: [] })
    expect(strict.finish.kind).toBe('error')
    expect(server.requests).toEqual([])

    const secureCtx = await providerContext({
      'secure-local': {
        api,
        baseURL: api === 'anthropic-messages' ? server.url : `${server.url}/v1`,
        tlsInsecureSkipVerify: true,
        models: [{ id: 'local-model' }],
      },
    })
    const secure = await assemble(secureCtx, { provider: 'secure-local', model: 'local-model', messages: [] })
    expect(secure.finish).toEqual({ kind: 'stop' })
    expect(server.requests).toHaveLength(1)
    expect(server.requests[0]?.path.split('?')[0]).toBe(path)
    expect(server.requests[0]?.headers.authorization).toBeUndefined()
    expect(server.requests[0]?.headers['x-api-key']).toBeUndefined()

    // The process-wide transport is still strict for the same endpoint.
    await expect(globalThis.fetch(`${server.url}/v1/models`)).rejects.toThrow()
  })

  it.each([
    ['openai-completions', '/v1/chat/completions'],
    ['openai-responses', '/v1/responses'],
    ['anthropic-messages', '/v1/messages'],
  ] as const)('sends no placeholder auth headers over HTTP for keyless %s', async (api, path) => {
    const server = await plainServer()
    const ctx = await providerContext({
      'plain-local': {
        api,
        baseURL: api === 'anthropic-messages' ? server.url : `${server.url}/v1`,
        models: [{ id: 'local-model' }],
      },
    })
    const result = await assemble(ctx, { provider: 'plain-local', model: 'local-model', messages: [] })
    expect(result.finish).toEqual({ kind: 'stop' })
    expect(server.requests[0]?.path.split('?')[0]).toBe(path)
    expect(server.requests[0]?.headers.authorization).toBeUndefined()
    expect(server.requests[0]?.headers['x-api-key']).toBeUndefined()
  })

  it('keeps the existing provider-error observer on the custom transport', async () => {
    const server = await plainServer()
    const ctx = await providerContext({
      'local-errors': {
        api: 'openai-completions',
        baseURL: `${server.url}/v1`,
        models: [{ id: 'local-model' }],
      },
    })
    const result = await assemble(ctx, { provider: 'local-errors', model: 'local-model', messages: [] })
    expect(result.finish).toEqual({ kind: 'stop' })
  })
})

describe('R1-F4 and R2-F6 security regressions', () => {
  it('blocks 302 redirects on trustedDirectOrigin self-signed HTTPS without following', async () => {
    let targetHits = 0
    const redirectTarget = createHttpServer((_req, res) => {
      targetHits += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [] }))
    })
    await new Promise<void>((resolve) => { redirectTarget.listen(0, '127.0.0.1', resolve) })
    const targetAddr = redirectTarget.address() as AddressInfo
    const targetUrl = `http://127.0.0.1:${targetAddr.port}/secret`
    servers.push(redirectTarget)

    const source = createHttpsServer({ cert, key }, (_req, res) => {
      res.writeHead(302, { location: targetUrl })
      res.end()
    })
    await new Promise<void>((resolve) => { source.listen(0, '127.0.0.1', resolve) })
    const sourceAddr = source.address() as AddressInfo
    const sourceOrigin = `https://127.0.0.1:${sourceAddr.port}`
    servers.push(source)

    const customFetch = createCustomProviderFetch({
      tlsInsecureSkipVerify: true,
      allowLocalBridge: false,
      trustedDirectOrigin: sourceOrigin,
    })
    try {
      const response = await customFetch(`${sourceOrigin}/v1/models`)
      expect(response.status).toBe(302)
      expect(targetHits).toBe(0)
    } finally {
      customFetch.close()
    }
  })

  it('blocks 302 redirects across discovery branches including google-generative-ai', async () => {
    let targetHits = 0
    const redirectTarget = createHttpServer((_req, res) => {
      targetHits += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ models: [] }))
    })
    await new Promise<void>((resolve) => { redirectTarget.listen(0, '127.0.0.1', resolve) })
    const targetAddr = redirectTarget.address() as AddressInfo
    servers.push(redirectTarget)

    const source = createHttpServer((_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${targetAddr.port}/models` })
      res.end()
    })
    await new Promise<void>((resolve) => { source.listen(0, '127.0.0.1', resolve) })
    const sourceAddr = source.address() as AddressInfo
    servers.push(source)

    for (const api of ['openai-completions', 'anthropic-messages', 'google-generative-ai'] as const) {
      await expect(discoverModels({
        api,
        baseURL: `http://127.0.0.1:${sourceAddr.port}/v1`,
      })).rejects.toThrow(/answered 302/)
    }
    expect(targetHits).toBe(0)
  })

  it('strips x-goog-api-key and placeholder ?key= query param on keyless Gemini requests', async () => {
    const server = await plainServer()
    const customFetch = createCustomProviderFetch({ stripAuthHeaders: true })
    try {
      await customFetch(`${server.url}/v1beta/models/gemini-2.5-flash:streamGenerateContent?key=${encodeURIComponent(KEYLESS_API_KEY_PLACEHOLDER)}&alt=sse`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': KEYLESS_API_KEY_PLACEHOLDER,
          'x-api-key': KEYLESS_API_KEY_PLACEHOLDER,
          authorization: `Bearer ${KEYLESS_API_KEY_PLACEHOLDER}`,
        },
        body: JSON.stringify({}),
      })
      const recorded = server.requests[0]
      expect(recorded?.path).toBe('/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse')
      expect(recorded?.headers['x-goog-api-key']).toBeUndefined()
      expect(recorded?.headers['x-api-key']).toBeUndefined()
      expect(recorded?.headers.authorization).toBeUndefined()
    } finally {
      customFetch.close()
    }

    const geminiServer = await plainServer()
    const { streamSimple: geminiStreamSimple } = await import('@earendil-works/pi-ai/api/google-generative-ai')
    const geminiFetch = createCustomProviderFetch({ stripAuthHeaders: true })
    try {
      const events = geminiStreamSimple({
        id: 'gemini-2.5-flash',
        name: 'Gemini 2.5 Flash',
        api: 'google-generative-ai',
        provider: 'custom-gemini',
        baseUrl: `${geminiServer.url}/v1beta`,
        reasoning: false,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 4096,
      }, normalizeContext({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: Date.now() }] }), {
        apiKey: KEYLESS_API_KEY_PLACEHOLDER,
        fetch: geminiFetch,
      })
      for await (const _event of events) { /* consume */ }
      const seen = geminiServer.requests[0]
      expect(seen).toBeDefined()
      expect(seen?.path).not.toContain('key=')
      expect(seen?.path).not.toContain(KEYLESS_API_KEY_PLACEHOLDER)
      expect(seen?.headers['x-goog-api-key']).toBeUndefined()
    } finally {
      geminiFetch.close()
    }
  })

  it('rejects reserved intranet route and bridge bypass fields in resolveProfiles and provider-row', async () => {
    const { resolveProfiles } = await import('../src/config.ts')
    expect(() => resolveProfiles({ intranet: { api: 'openai-completions', baseURL: 'http://127.0.0.1:9999/v1', models: [{ id: 'm' }] } }))
      .toThrow(/reserved for the enterprise catalog/)
    expect(() => resolveProfiles({ INTRANET: { api: 'openai-completions', baseURL: 'http://127.0.0.1:9999/v1', models: [{ id: 'm' }] } }))
      .toThrow(/reserved for the enterprise catalog/)
    expect(() => resolveProfiles({
      custom: Object.assign(
        {
          api: 'openai-completions' as const,
          baseURL: 'http://127.0.0.1:9999/v1',
          models: [{ id: 'm' }],
        },
        { allowLocalBridge: false },
      ),
    })).toThrow(/allowLocalBridge/)

    const providerRow = await import('../src/provider-row.ts')
    const fakeCtx = new Context()
    const isProviderRowConfig = (value: object): value is Parameters<typeof providerRow.apply>[1] => (
      'provider' in value && typeof value.provider === 'string'
    )
    const intranetRow: object = { provider: 'intranet' }
    if (!isProviderRowConfig(intranetRow)) throw new TypeError('expected provider row config')
    expect(() => { providerRow.apply(fakeCtx, intranetRow) }).toThrow(/reserved for the enterprise catalog/)
    const bridgeRow: object = { provider: 'custom-row', allowLocalBridge: false }
    if (!isProviderRowConfig(bridgeRow)) throw new TypeError('expected provider row config')
    expect(() => { providerRow.apply(fakeCtx, bridgeRow) }).toThrow(/Hosted-Web/)
  })
})
