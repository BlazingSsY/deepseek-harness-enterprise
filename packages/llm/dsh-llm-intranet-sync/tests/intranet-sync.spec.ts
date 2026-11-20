/** Gateway routing, discovery failures, and request metadata through the real adapter. */

import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import LlmRuntime, { BlockAssembler, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { AttachmentId, ImageVariantId } from '@deepseek-ai/dsh-attachment'
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import * as IntranetSync from '../src/index.ts'
import { probeIntranetModels } from '../src/discovery.ts'
import { gateway, toolReply } from './gateway.ts'

/** Consume the same durable block assembler the agent loop uses. */
async function generate(ctx: Context, options: Omit<GenerateOptions, 'provider' | 'model'>): Promise<BlockAssembler> {
  const assembler = new BlockAssembler()
  for await (const chunk of ctx.llm.stream({ provider: 'intranet-gateway', model: 'model', ...options })) assembler.push(chunk)
  return assembler
}

it('streams a tool call and preserves the tool/result relationship on the next request', async (test) => {
  const server = await gateway(test)
  server.replies.push(toolReply)
  const ctx = new Context()
  test.onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(IntranetSync, { baseUrl: server.baseUrl, apiKey: 'test-key' })
  const user = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Read sample.txt' }] })
  const tools = [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }]
  const first = await generate(ctx, { messages: [user], tools })
  expect(first.finish).toEqual({ kind: 'tool-calls' })
  const assistant = first.message({ provider: 'intranet-gateway', model: 'model', ...first.replayState === undefined ? {} : { replayState: first.replayState } })
  const call = assistant.content.find(block => block.type === 'tool-call')
  expect(call).toMatchObject({ name: 'read_file', arguments: '{"path":"sample.txt"}' })
  if (call?.type !== 'tool-call') throw new Error('missing tool call')
  const result = createToolResultMessage({ callId: call.id, content: [{ type: 'text', text: 'file content' }], isError: false })
  const second = await generate(ctx, { messages: [user, assistant, result], tools })
  expect(second.finish).toEqual({ kind: 'stop' })
  expect(second.blocks()).toEqual([{ type: 'text', text: 'done' }])
  expect(server.requests[1]?.body).toMatchObject({ tools: [{ type: 'function', function: { name: 'read_file' } }] })
  const messages: unknown = expect.arrayContaining([
    expect.objectContaining({ role: 'assistant', tool_calls: [expect.objectContaining({ id: call.id, function: { name: 'read_file', arguments: '{"path":"sample.txt"}' } })] }),
    expect.objectContaining({ role: 'tool', tool_call_id: call.id, content: 'file content' }),
  ])
  expect(server.requests[2]?.body).toMatchObject({ messages })
  expect(server.requests.every(request => request.authorization === 'Bearer test-key')).toBe(true)
  expect(await ctx.llm.resolveModelInfo('intranet-gateway', 'model')).toMatchObject({ context: { contextWindow: 8192 }, defaultMaxTokens: 1024 })
})

it('overrides capacities and image capabilities without changing the legacy endpoint configuration', async (test) => {
  const server = await gateway(test)
  const ctx = new Context()
  test.onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  const fiber = await ctx.plugin(IntranetSync, { baseUrl: `${server.baseUrl}/v1/`, apiKey: 'test-key', models: [{ id: 'model', contextWindow: 32768, maxTokens: 2048, input: ['text', 'image'] }] })
  expect(await ctx.llm.resolveModelInfo('intranet-gateway', 'model')).toMatchObject({ context: { contextWindow: 32768 }, defaultMaxTokens: 2048, inputModalities: ['text', 'image'] })
  await fiber.dispose()
  expect(ctx.llm.listProviders()).toEqual([])
  await expect(ctx.llm.discoverModels(IntranetSync.name, { provider: 'intranet-gateway' })).rejects.toMatchObject({ code: 'NO_DISCOVERY' })
})

it('sends a declared image through the Host attachment service and retains discovered capacity', async (test) => {
  const server = await gateway(test)
  const ctx = new Context()
  test.onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(IntranetSync, { baseUrl: server.baseUrl, apiKey: 'test-key', models: [{ id: 'model', input: ['text', 'image'] }] })
  const ref: ImageAttachmentRef = { attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`), mediaType: 'image/png', bytes: 1, width: 1, height: 1 }
  ctx.provide('attachments', {
    imageHostPath: () => undefined,
    readImageRequest: value => Promise.resolve({
      variantId: ImageVariantId(`sha256:${'b'.repeat(64)}`), attachment: value, data: Uint8Array.of(1),
      mediaType: 'image/png', bytes: 1, width: 1, height: 1, depth: 'uchar', space: 'srgb', hasAlpha: false,
    }),
  } satisfies Pick<AttachmentStore, 'imageHostPath' | 'readImageRequest'>)
  const result = await generate(ctx, { messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'image', attachment: ref }] })] })
  expect(result.finish).toEqual({ kind: 'stop' })
  const content: unknown = expect.arrayContaining([
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AQ==' } },
  ])
  expect(server.requests[1]?.body).toMatchObject({ messages: [expect.objectContaining({ content })] })
  expect(await ctx.llm.resolveModelInfo('intranet-gateway', 'model')).toMatchObject({ context: { contextWindow: 8192 }, defaultMaxTokens: 1024 })
})

it('reports HTTP failure facts and retains configured names after initial discovery fails', async (test) => {
  const server = await gateway(test)
  server.status = 401
  const config = { baseUrl: server.baseUrl, apiKey: 'test-key', fallbackModels: ['private-model'] }
  await expect(probeIntranetModels(config)).rejects.toMatchObject({ code: 'DISCOVERY_FAILED', failure: { status: 401 } })
  const ctx = new Context()
  test.onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(IntranetSync, config)
  expect((await ctx.llm.listModels('intranet-gateway')).map(model => model.id)).toEqual(['private-model'])
  server.status = 200
  expect((await ctx.llm.discoverModels(IntranetSync.name, { provider: 'intranet-gateway' })).map(model => model.id)).toEqual(['model'])
  expect((await ctx.llm.listModels('intranet-gateway')).map(model => model.id)).toEqual(['private-model'])
  await expect(ctx.llm.discoverModels(IntranetSync.name, { baseURL: 'http://other.invalid' })).rejects.toMatchObject({ code: 'INVALID_DISCOVERY' })
  await expect(ctx.llm.discoverModels(IntranetSync.name, { api: 'anthropic-messages' })).rejects.toMatchObject({ code: 'INVALID_DISCOVERY' })
})

it('awaits cancellation of an active discovery before plugin disposal finishes', async (test) => {
  const server = await gateway(test)
  const ctx = new Context()
  test.onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  const fiber = await ctx.plugin(IntranetSync, { baseUrl: server.baseUrl, apiKey: 'test-key' })
  const requested = Promise.withResolvers<undefined>()
  const aborted = Promise.withResolvers<undefined>()
  const response = Promise.withResolvers<Response>()
  const realFetch = globalThis.fetch
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = input instanceof Request ? input.url : input.toString()
    if (url !== `${server.baseUrl}/v1/models`) return realFetch(input, init)
    init?.signal?.addEventListener('abort', () => { aborted.resolve(undefined) }, { once: true })
    requested.resolve(undefined)
    return response.promise
  })
  test.onTestFinished(() => { fetchSpy.mockRestore() })
  const pending = expect(ctx.llm.discoverModels(IntranetSync.name, { provider: 'intranet-gateway' }))
    .rejects.toMatchObject({ code: 'ABORTED' })
  await requested.promise
  let disposed = false
  const disposing = fiber.dispose().then(() => { disposed = true })
  await aborted.promise
  expect(disposed).toBe(false)
  response.reject(new Error('fixture cancellation complete'))
  await Promise.all([pending, disposing])
  expect(disposed).toBe(true)
})

it('distinguishes an empty listing and rejects invalid configuration before networking', async (test) => {
  const server = await gateway(test)
  server.listing = { data: [] }
  await expect(probeIntranetModels({ baseUrl: server.baseUrl, apiKey: 'test-key' })).rejects.toMatchObject({ code: 'INTRANET_DISCOVERY_EMPTY' })
  for (const baseUrl of ['ftp://host.invalid', 'https://user:secret@host.invalid', 'https://host.invalid?token=secret']) {
    await expect(probeIntranetModels({ baseUrl, apiKey: 'test-key' })).rejects.toMatchObject({ code: 'INVALID_CONFIG' })
  }
  expect(server.requests).toHaveLength(1)
})

it('classifies deadline and caller cancellation while the gateway request remains pending', async (test) => {
  const realFetch = globalThis.fetch
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    if ((input instanceof Request ? input.url : input.toString()) !== 'http://gateway.invalid/v1/models') return realFetch(input, init)
    const signal = init?.signal
    if (signal === null || signal === undefined) throw new Error('probe omitted cancellation')
    return new Promise((_resolve, reject) => {
      if (signal.aborted) reject(new Error('fixture request cancelled'))
      else signal.addEventListener('abort', () => { reject(new Error('fixture request cancelled')) }, { once: true })
    })
  })
  test.onTestFinished(() => { fetchSpy.mockRestore() })
  await expect(probeIntranetModels({ baseUrl: 'http://gateway.invalid', apiKey: 'test-key', discoveryTimeoutMs: 10 })).rejects.toMatchObject({ code: 'INTRANET_DISCOVERY_TIMEOUT' })
  const controller = new AbortController()
  const pending = probeIntranetModels({ baseUrl: 'http://gateway.invalid', apiKey: 'test-key' }, controller.signal)
  controller.abort()
  await expect(pending).rejects.toMatchObject({ code: 'ABORTED' })
})
