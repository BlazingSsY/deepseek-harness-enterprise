/** Exercise model descriptions, two-phase upstream probing, capability sync, and gateway modal discovery. */
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { expectApiError, tokenBody, userAdminFixture } from './admin-users-fixture.ts'
import {
  AUTO_MODEL_DESCRIPTION_MULTIMODAL, AUTO_MODEL_DESCRIPTION_TEXT,
} from '../src/services/model-admin-service.ts'
import {
  PROBE_IMAGE_DATA_URL, PROBE_TIMEOUT_MS, sameUpstreamBaseUrl, UpstreamProbeService,
} from '../src/services/upstream-probe-service.ts'

interface RecordedProbeCall {
  path: string
  authorization: string | undefined
  body: Record<string, unknown>
}

interface ProbeUpstream {
  baseUrl: string
  calls: RecordedProbeCall[]
  setTextStatus(status: number, body?: string): void
  setImageStatus(status: number, body?: string): void
}

const CHAT_OK_BODY = JSON.stringify({
  id: 'chatcmpl-probe', object: 'chat.completion', created: 1, model: 'fixture',
  choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
})

async function probeUpstream(): Promise<ProbeUpstream> {
  const calls: RecordedProbeCall[] = []
  let textStatus = 200
  let textBody = CHAT_OK_BODY
  let imageStatus = 200
  let imageBody = CHAT_OK_BODY
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let parsed: Record<string, unknown> = {}
      try {
        parsed = JSON.parse(raw) as Record<string, unknown>
      } catch {
        parsed = {}
      }
      calls.push({
        path: request.url ?? '',
        authorization: request.headers.authorization,
        body: parsed,
      })
      const serialized = JSON.stringify(parsed)
      const image = serialized.includes('image_url')
      response.writeHead(image ? imageStatus : textStatus, { 'content-type': 'application/json; charset=utf-8' })
      response.end(image ? imageBody : textBody)
    })
  })
  onTestFinished(async () => {
    if (!server.listening) return
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error === undefined) resolve()
        else reject(error)
      })
      server.closeAllConnections()
    })
  })
  const listening = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  await listening
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('missing upstream address')
  return {
    baseUrl: 'http://127.0.0.1:' + String(address.port) + '/v1',
    calls,
    setTextStatus(status, body) {
      textStatus = status
      textBody = body ?? (status >= 200 && status < 300 ? CHAT_OK_BODY : JSON.stringify({ error: { message: 'text probe failed' } }))
    },
    setImageStatus(status, body) {
      imageStatus = status
      imageBody = body ?? (status >= 200 && status < 300 ? CHAT_OK_BODY : JSON.stringify({ error: { message: 'image input unsupported' } }))
    },
  }
}

function memoryDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  onTestFinished(() => { db.close() })
  return db
}

describe('UpstreamProbeService two-phase probe', () => {
  it('compares upstream base URLs ignoring trailing slashes', () => {
    expect(sameUpstreamBaseUrl('https://llm.internal/v1/', 'https://llm.internal/v1')).toBe(true)
    expect(sameUpstreamBaseUrl('https://llm.internal/v1', 'https://llm.internal/v2')).toBe(false)
  })

  it('recognizes a multimodal model when text and 1x1 PNG probes both return 200', async () => {
    const upstream = await probeUpstream()
    const service = new UpstreamProbeService(memoryDb())

    const outcome = await service.probe({
      upstreamBaseUrl: upstream.baseUrl,
      upstreamModel: 'vision-model',
      upstreamApiKey: 'sk-probe-key',
    })

    expect(outcome).toMatchObject({
      ok: true, statusCode: 200, supportsImage: true, modalityLabel: '文本、图片',
    })
    expect(upstream.calls).toHaveLength(2)
    expect(upstream.calls[0]).toMatchObject({
      path: '/v1/chat/completions',
      authorization: 'Bearer sk-probe-key',
      body: {
        model: 'vision-model',
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
        stream: false,
      },
    })
    const imageCall = upstream.calls[1]
    expect(imageCall?.path).toBe('/v1/chat/completions')
    expect(imageCall?.authorization).toBe('Bearer sk-probe-key')
    expect(imageCall?.body).toMatchObject({ model: 'vision-model', max_tokens: 1, stream: false })
    const messages = imageCall?.body['messages'] as Array<{ role: string; content: unknown }>
    expect(messages).toHaveLength(1)
    const content = messages[0]?.content as Array<Record<string, unknown>>
    expect(content[0]).toEqual({ type: 'text', text: '1' })
    expect(content[1]).toEqual({ type: 'image_url', image_url: { url: PROBE_IMAGE_DATA_URL } })
    expect(content[1]?.['image_url']).toMatchObject({
      url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    })
  })

  it.each([400, 404, 415, 422, 500, 501])(
    'keeps a text-only model connected when the image probe returns HTTP %d', async (imageStatus) => {
      const upstream = await probeUpstream()
      upstream.setImageStatus(imageStatus)
      const service = new UpstreamProbeService(memoryDb())

      const outcome = await service.probe({
        upstreamBaseUrl: upstream.baseUrl,
        upstreamModel: 'text-model',
        upstreamApiKey: 'sk-probe-key',
      })

      expect(outcome.ok).toBe(true)
      expect(outcome.statusCode).toBe(200)
      expect(outcome.supportsImage).toBe(false)
      expect(outcome.modalityLabel).toBe('文本')
      expect(outcome.detail).toContain('未支持图片输入')
      expect(outcome.detail).toContain(String(imageStatus))
      expect(upstream.calls).toHaveLength(2)
    },
  )

  it('treats a 2xx image response with an embedded gateway error as text-only', async () => {
    const upstream = await probeUpstream()
    upstream.setImageStatus(200, JSON.stringify({ error: { message: 'unsupported image_url' } }))
    const service = new UpstreamProbeService(memoryDb())

    const outcome = await service.probe({
      upstreamBaseUrl: upstream.baseUrl,
      upstreamModel: 'text-model',
      upstreamApiKey: 'sk-probe-key',
    })

    expect(outcome).toMatchObject({ ok: true, supportsImage: false, modalityLabel: '文本' })
  })

  it.each([401, 500])('fails without a capability verdict when the text probe returns HTTP %d', async (status) => {
    const upstream = await probeUpstream()
    upstream.setTextStatus(status)
    const service = new UpstreamProbeService(memoryDb())

    const outcome = await service.probe({
      upstreamBaseUrl: upstream.baseUrl,
      upstreamModel: 'broken-model',
      upstreamApiKey: 'sk-probe-key',
    })

    expect(outcome.ok).toBe(false)
    expect(outcome.statusCode).toBe(status)
    expect(outcome.supportsImage).toBeUndefined()
    expect(upstream.calls).toHaveLength(1)
  })

  it('fails cleanly when the upstream connection is refused', async () => {
    const service = new UpstreamProbeService(memoryDb())
    const outcome = await service.probe({
      upstreamBaseUrl: 'http://127.0.0.1:1/v1',
      upstreamModel: 'broken-model',
      upstreamApiKey: 'sk-probe-key',
    })
    expect(outcome).toMatchObject({ ok: false, statusCode: null, detail: '网络连接失败' })
    expect(outcome.supportsImage).toBeUndefined()
  })

  it('reports every probe status detail, malformed bodies, missing model names, and timeout or network failures', async () => {
    const upstream = await probeUpstream()
    const service = new UpstreamProbeService(memoryDb())
    for (const [status, fragment] of [
      [404, '上游模型名不存在'], [408, '上游响应超时'], [504, '上游响应超时'], [418, '上游返回 HTTP 418'],
    ] as const) {
      upstream.setTextStatus(status)
      const outcome = await service.probe({
        upstreamBaseUrl: upstream.baseUrl, upstreamModel: 'status-model', upstreamApiKey: 'sk-probe-key',
      })
      expect(outcome.ok).toBe(false)
      expect(outcome.detail).toContain(fragment)
    }
    upstream.setTextStatus(200, 'not-json')
    upstream.setImageStatus(422)
    expect(await service.probe({
      upstreamBaseUrl: upstream.baseUrl, upstreamModel: 'status-model', upstreamApiKey: 'sk-probe-key',
    })).toMatchObject({ ok: true, supportsImage: false })
    expect(await service.probe({
      upstreamBaseUrl: upstream.baseUrl, upstreamModel: '', upstreamApiKey: 'sk-probe-key',
    })).toMatchObject({ ok: false, statusCode: null, detail: '缺少上游模型名' })
    expect(await service.probe({
      upstreamBaseUrl: upstream.baseUrl, upstreamApiKey: 'sk-probe-key',
    })).toMatchObject({ ok: false, statusCode: null, detail: '缺少上游模型名' })
    upstream.setTextStatus(200, JSON.stringify({ error: { message: 'embedded' } }))
    expect(await service.probe({
      upstreamBaseUrl: upstream.baseUrl, upstreamModel: 'status-model', upstreamApiKey: 'sk-probe-key',
    })).toMatchObject({ ok: false, detail: '上游返回错误响应' })

    try {
      vi.useFakeTimers()
      vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        })
      }))
      const pending = service.probe({ upstreamBaseUrl: 'http://upstream.test/v1', upstreamModel: 'm' })
      await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS)
      expect(await pending).toMatchObject({ ok: false, statusCode: null, detail: '连接超时' })

      let calls = 0
      vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => {
        calls += 1
        if (calls === 1) {
          return Promise.resolve(new Response(JSON.stringify({ choices: [] }), {
            status: 200, headers: { 'content-type': 'application/json' },
          }))
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          })
        })
      })
      const visionPending = service.probe({ upstreamBaseUrl: 'http://upstream.test/v1', upstreamModel: 'm' })
      await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS)
      expect(await visionPending).toMatchObject({ ok: true, supportsImage: false })
    } finally {
      vi.useRealTimers()
    }

    vi.stubGlobal('fetch', () => Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
    expect(await service.probe({
      upstreamBaseUrl: 'http://upstream.test/v1', upstreamModel: 'm',
    })).toMatchObject({ ok: false, detail: '连接超时' })
    let visionCalls = 0
    vi.stubGlobal('fetch', () => {
      visionCalls += 1
      if (visionCalls % 2 === 1) {
        return Promise.resolve(new Response(JSON.stringify({ choices: [] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        }))
      }
      return Promise.reject(new TypeError('network failed'))
    })
    expect(await service.probe({
      upstreamBaseUrl: 'http://upstream.test/v1', upstreamModel: 'm',
    })).toMatchObject({ ok: true, supportsImage: false })
    vi.unstubAllGlobals()
  })
})

async function modelFixture() {
  const fixture = await userAdminFixture()
  {
    using db = new DatabaseSync(fixture.dbPath)
    db.exec('DELETE FROM model_grants; DELETE FROM models')
  }
  const upstream = await probeUpstream()
  const modelBody = (id: string, upstreamModel: string, overrides: Record<string, unknown> = {}) => ({
    id,
    displayName: '展示 ' + id,
    description: '',
    upstreamBaseUrl: upstream.baseUrl,
    upstreamApiKey: 'sk-probe-key',
    upstreamModel,
    contextLength: 32_000,
    capabilities: { tools: true, image: false, reasoning: false },
    visibility: 'all',
    ...overrides,
  })
  const manage = (method: string, suffix = '', data?: object) =>
    fixture.json('/admin/api/models' + suffix, method, data, fixture.adminToken)
  const memberToken = async () => (await tokenBody(await fixture.login())).accessToken
  return { fixture, upstream, modelBody, manage, memberToken }
}

describe('saved model probe capability sync and descriptions', () => {
  it('syncs capabilities.image and auto-fills default descriptions while preserving custom text', async () => {
    const { fixture, upstream, modelBody, manage } = await modelFixture()

    const created = await manage('POST', '', modelBody('text-model', 'text-model', {
      capabilities: { tools: true, image: true, reasoning: false },
    }))
    expect(created.status).toBe(201)
    expect(await created.json()).toMatchObject({ id: 'text-model', description: '' })

    // A text-only model rejects the image probe but remains connected; its wrong
    // image flag flips off and the empty description receives the default text.
    upstream.setImageStatus(422)
    const textProbe = await manage('POST', '/text-model/probe', {})
    expect(textProbe.status).toBe(200)
    const textOutcome = await textProbe.json() as Record<string, unknown>
    expect(textOutcome).toMatchObject({ ok: true, supportsImage: false, modalityLabel: '文本' })
    expect(textOutcome['model']).toMatchObject({
      id: 'text-model', description: AUTO_MODEL_DESCRIPTION_TEXT,
      capabilities: { tools: true, image: false, reasoning: false },
    })
    expect(fixture.rows("SELECT supports_image, description FROM models WHERE id = 'text-model'"))
      .toEqual([{ supports_image: 0, description: AUTO_MODEL_DESCRIPTION_TEXT }])

    // A custom administrator description survives a probe that detects vision.
    upstream.setImageStatus(200)
    expect((await manage('POST', '', modelBody('custom-model', 'vision-model', {
      description: '  自定义看图模型  ',
      capabilities: { tools: true, image: false, reasoning: true },
    }))).status).toBe(201)
    const customProbe = await (await manage('POST', '/custom-model/probe', {})).json() as Record<string, unknown>
    expect(customProbe).toMatchObject({ ok: true, supportsImage: true, modalityLabel: '文本、图片' })
    expect(customProbe['model']).toMatchObject({
      id: 'custom-model', description: '自定义看图模型',
      capabilities: { tools: true, image: true, reasoning: true },
    })
    expect(fixture.rows("SELECT supports_image, description FROM models WHERE id = 'custom-model'"))
      .toEqual([{ supports_image: 1, description: '自定义看图模型' }])

    // An existing automatic text default is replaced by the new multimodal default.
    expect((await manage('POST', '', modelBody('auto-model', 'vision-model', {
      description: AUTO_MODEL_DESCRIPTION_TEXT,
    }))).status).toBe(201)
    const autoProbe = await (await manage('POST', '/auto-model/probe', {})).json() as Record<string, unknown>
    expect(autoProbe['model']).toMatchObject({
      id: 'auto-model', description: AUTO_MODEL_DESCRIPTION_MULTIMODAL,
      capabilities: { tools: true, image: true, reasoning: false },
    })

    // syncCapabilities:false leaves the stored model untouched.
    expect((await manage('POST', '', modelBody('nosync-model', 'vision-model'))).status).toBe(201)
    const noSync = await (await manage('POST', '/nosync-model/probe', { syncCapabilities: false })).json() as Record<string, unknown>
    expect(noSync).toMatchObject({ ok: true, supportsImage: true })
    expect(noSync).not.toHaveProperty('model')
    expect(fixture.rows("SELECT supports_image, description FROM models WHERE id = 'nosync-model'"))
      .toEqual([{ supports_image: 0, description: '' }])
    await expectApiError(await manage('POST', '/nosync-model/probe', { syncCapabilities: 'yes' }),
      400, 'invalid_request', 'syncCapabilities')

    // The saved probe audit record captures the recognized modality and synced description.
    const audit = await fixture.json('/admin/api/audit-logs?action=model.probe', 'GET', undefined, fixture.adminToken)
    expect(audit.status).toBe(200)
    const auditBody = await audit.json() as { items: Array<{ summary: string }> }
    expect(auditBody.items.some(item => (item.summary ?? '').includes('modality=文本') && (item.summary ?? '').includes('supportsImage=false')))
      .toBe(true)
    expect(auditBody.items.some(item => (item.summary ?? '').includes(AUTO_MODEL_DESCRIPTION_TEXT))).toBe(true)
  })

  it('reuses stored credentials for same-origin path changes and probes cleared models cross-origin without a key', async () => {
    const { upstream, modelBody, manage } = await modelFixture()
    const second = await probeUpstream()
    expect((await manage('POST', '', modelBody('same-origin', 'vision-model'))).status).toBe(201)
    const sameOriginPath = upstream.baseUrl.replace(/\/v1$/u, '/api/v1')
    const sameOrigin = await manage('POST', '/same-origin/probe', { upstreamBaseUrl: sameOriginPath })
    expect(sameOrigin.status).toBe(200)
    await sameOrigin.json()
    expect(upstream.calls.at(-1)?.path).toBe('/api/v1/chat/completions')
    expect(upstream.calls.at(-1)?.authorization).toBe('Bearer sk-probe-key')
    expect((await manage('PATCH', '/same-origin', { clearUpstreamApiKey: true })).status).toBe(200)
    const cleared = await manage('POST', '/same-origin/probe', { upstreamBaseUrl: second.baseUrl })
    expect(cleared.status).toBe(200)
    expect(await cleared.json()).toMatchObject({ ok: true })
    expect(second.calls.at(-1)?.authorization).toBeUndefined()
  })

  it('validates and persists descriptions through create and edit requests', async () => {
    const { fixture, modelBody, manage } = await modelFixture()

    const created = await manage('POST', '', modelBody('desc-model', 'vision-model', {
      description: '  公文分析与看图问答  ',
    }))
    expect(created.status).toBe(201)
    expect(await created.json()).toMatchObject({ id: 'desc-model', description: '公文分析与看图问答' })

    const edited = await manage('PATCH', '/desc-model', { description: '  更新后的描述  ' })
    expect(edited.status).toBe(200)
    expect(await edited.json()).toMatchObject({ id: 'desc-model', description: '更新后的描述' })
    expect(fixture.rows("SELECT description FROM models WHERE id = 'desc-model'"))
      .toEqual([{ description: '更新后的描述' }])

    await expectApiError(await manage('PATCH', '/desc-model', { description: 'x'.repeat(501) }),
      400, 'invalid_request', 'description')
    await expectApiError(await manage('PATCH', '/desc-model', { description: 123 }),
      400, 'invalid_request', 'description')

    // Create and edit audit summaries carry the description detail.
    const audit = await fixture.json('/admin/api/audit-logs?action=model.edit&result=ok', 'GET', undefined, fixture.adminToken)
    expect(audit.status).toBe(200)
    const auditBody = await audit.json() as { items: Array<{ summary: string }> }
    expect(auditBody.items[0]?.summary).toBe('description=更新后的描述')
  })

  it('guards cross-origin probe overrides and explicit key clearing', async () => {
    const { fixture, upstream, modelBody, manage } = await modelFixture()
    const second = await probeUpstream()
    expect((await fetch(fixture.origin + '/admin/api/models/probe', {
      headers: { authorization: 'Bearer ' + fixture.adminToken },
    })).status).toBe(405)
    expect((await fetch(fixture.origin + '/admin/api/models/probe', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + fixture.adminToken, 'content-type': 'application/json' },
      body: '{',
    })).status).toBe(400)
    expect((await manage('POST', '', modelBody('probe-model', 'vision-model'))).status).toBe(201)
    await expectApiError(await manage('POST', '/missing/probe', {}), 404, 'not_found')
    await expectApiError(await manage('POST', '/probe-model/probe', { clearUpstreamApiKey: 'yes' }),
      400, 'invalid_request', 'clearUpstreamApiKey')
    await expectApiError(await manage('POST', '/probe-model/probe', {
      clearUpstreamApiKey: true, upstreamApiKey: 'sk-extra',
    }), 400, 'invalid_request', 'upstreamApiKey')
    await expectApiError(await manage('POST', '/probe-model/probe', { upstreamBaseUrl: second.baseUrl }),
      400, 'cross_origin_api_key_required')
    expect((await manage('POST', '/probe-model/probe', {
      upstreamBaseUrl: second.baseUrl, clearUpstreamApiKey: true,
    })).status).toBe(200)
    expect(second.calls.every(call => call.authorization === undefined)).toBe(true)
    expect((await manage('POST', '/probe-model/probe', {
      upstreamBaseUrl: second.baseUrl, upstreamApiKey: 'sk-second',
    })).status).toBe(200)
    expect(second.calls.at(-1)?.authorization).toBe('Bearer sk-second')
    expect((await manage('POST', '/probe-model/probe', { upstreamBaseUrl: upstream.baseUrl })).status).toBe(200)
    expect(upstream.calls.at(-1)?.authorization).toBe('Bearer sk-probe-key')
    expect((await manage('POST', '/probe-model/probe', { clearUpstreamApiKey: true })).status).toBe(200)
    expect(upstream.calls.at(-1)?.authorization).toBeUndefined()
    expect((await manage('POST', '/probe', {
      upstreamBaseUrl: upstream.baseUrl, upstreamModel: 'vision-model', upstreamApiKey: 'sk-adhoc',
    })).status).toBe(200)
    expect(upstream.calls.at(-1)?.authorization).toBe('Bearer sk-adhoc')
    expect((await manage('POST', '/probe', {
      upstreamBaseUrl: upstream.baseUrl, upstreamModel: 'vision-model', clearUpstreamApiKey: true,
    })).status).toBe(200)
    expect(upstream.calls.at(-1)?.authorization).toBeUndefined()
    await expectApiError(await manage('POST', '/probe-model/probe', { upstreamBaseUrl: 'not-a-url' }),
      400, 'invalid_request', 'upstreamBaseUrl')
    await expectApiError(await manage('POST', '/probe', { upstreamBaseUrl: upstream.baseUrl, upstreamModel: '' }),
      400, 'invalid_request', 'upstreamModel')
    await expectApiError(await manage('POST', '/probe', {}), 400, 'invalid_request', 'upstreamBaseUrl')
    await expectApiError(await manage('POST', '/%E0%A4%A/probe', {}), 404, 'not_found')
    await expectApiError(await manage('POST', '/probe', {
      clearUpstreamApiKey: true, upstreamApiKey: 'sk-conflict',
    }), 400, 'invalid_request', 'upstreamApiKey')
    expect((await manage('POST', '/probe-model/probe', {
      upstreamBaseUrl: upstream.baseUrl, clearUpstreamApiKey: true,
    })).status).toBe(200)
    expect((await manage('POST', '/probe-model/probe', {
      upstreamBaseUrl: upstream.baseUrl, upstreamModel: 'override-model',
    })).status).toBe(200)
    expect((await manage('POST', '/probe-model/probe', {
      upstreamBaseUrl: upstream.baseUrl, upstreamModel: '',
    })).status).toBe(200)
    const adhocNoModel = await manage('POST', '/probe', { upstreamBaseUrl: upstream.baseUrl })
    expect(adhocNoModel.status).toBe(200)
    expect(await adhocNoModel.json()).toMatchObject({ ok: false, detail: '缺少上游模型名' })
  })
})

describe('/v1/models description and modality contract', () => {
  it('returns description, capabilities.image, and input_modalities and reflects admin updates immediately', async () => {
    const { fixture, upstream, modelBody, manage, memberToken } = await modelFixture()
    const text = modelBody('text-model', 'text-model', {
      displayName: '纯文本模型',
      description: AUTO_MODEL_DESCRIPTION_TEXT,
    })
    const multimodal = modelBody('vision-model', 'vision-model', {
      displayName: '多模态模型',
      description: '适用于看图问答',
      capabilities: { tools: true, image: true, reasoning: false },
    })
    expect((await manage('POST', '', text)).status).toBe(201)
    expect((await manage('POST', '', multimodal)).status).toBe(201)

    const readCatalog = async () => {
      const response = await fixture.models(await memberToken())
      expect(response.status).toBe(200)
      const body = await response.json() as { object: string; data: Array<Record<string, unknown>> }
      expect(body.object).toBe('list')
      return body.data
    }

    let catalog = await readCatalog()
    expect(catalog.find(model => model['id'] === 'text-model')).toMatchObject({
      id: 'text-model', object: 'model', display_name: '纯文本模型',
      description: AUTO_MODEL_DESCRIPTION_TEXT,
      capabilities: { tools: true, image: false, reasoning: false },
      input_modalities: ['text'],
    })
    expect(catalog.find(model => model['id'] === 'vision-model')).toMatchObject({
      id: 'vision-model', object: 'model', display_name: '多模态模型',
      description: '适用于看图问答',
      capabilities: { tools: true, image: true, reasoning: false },
      input_modalities: ['text', 'image'],
    })

    // Probe sync updates the gateway catalog immediately as well.
    upstream.setImageStatus(200)
    const probe = await manage('POST', '/text-model/probe', {})
    expect(probe.status).toBe(200)
    catalog = await readCatalog()
    expect(catalog.find(model => model['id'] === 'text-model')).toMatchObject({
      id: 'text-model', description: AUTO_MODEL_DESCRIPTION_MULTIMODAL,
      capabilities: { tools: true, image: true, reasoning: false },
      input_modalities: ['text', 'image'],
    })

    // A later administrator edit is reflected on the next /v1/models read.
    const edited = await manage('PATCH', '/vision-model', {
      description: '更新后的描述',
      capabilities: { tools: false, image: false, reasoning: true },
    })
    expect(edited.status).toBe(200)
    catalog = await readCatalog()
    expect(catalog.find(model => model['id'] === 'vision-model')).toMatchObject({
      id: 'vision-model', display_name: '多模态模型', description: '更新后的描述',
      capabilities: { tools: false, image: false, reasoning: true },
      input_modalities: ['text'],
    })
  })
})
