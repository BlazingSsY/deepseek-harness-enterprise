/** Enhancement records its model input before dispatch and never changes agent history. */
import { Context } from '@deepseek-ai/cordis'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { afterEach, expect, it, vi } from 'vitest'
import PromptEnhanceController from '../src/index.ts'
import { ENHANCE_SYSTEM, enhanceUserInput } from '../src/prompt.ts'

const roots: Context[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose())) })

async function fixture(chunks: StreamChunk[] = [
  { type: 'block-end', index: 0, block: { type: 'text', text: '  Clearer draft  ' } },
  { type: 'finish', reason: { kind: 'stop' } },
]) {
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  const session = await createLiveSession(ctx, { id: SessionId('enhancement') })
  const stream = vi.fn(async function* (_options: GenerateOptions) {
    expect(session.snapshotEvents()).toMatchObject([{ type: 'plugin:client-ui-prompt-enhance/request' }])
    yield* chunks
  })
  const prepareCall = vi.fn(async () => ({ config: { provider: 'fixture', model: 'fixture' }, stream }))
  const get = vi.spyOn(ctx.sessions, 'get')
  ctx.provide('llm', { prepareCall } as never)
  ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'fixture', model: 'fixture' }) } as never)
  const controller = new PromptEnhanceController(ctx, PromptEnhanceController.Config({ maxInputChars: 32 }))
  return { controller, session, stream, prepareCall, get }
}

it('records the dispatched input and returned result outside agent history', async () => {
  const b = await fixture()
  expect(b.controller.limits()).toEqual({ maxInputChars: 32 })
  await expect(b.controller.enhance({ sessionId: b.session.id, text: '  Draft  ' }, new AbortController().signal))
    .resolves.toBe('Clearer draft')
  expect(b.stream).toHaveBeenCalledOnce()
  expect(b.stream.mock.calls[0]?.[0]).toMatchObject({
    system: ENHANCE_SYSTEM,
    messages: [{ role: 'user', content: [{ type: 'text', text: enhanceUserInput('Draft') }] }],
    sessionId: b.session.id,
  })
  expect(b.session.snapshotEvents()).toMatchObject([
    { type: 'plugin:client-ui-prompt-enhance/request', data: {
      provider: 'fixture', model: 'fixture', system: ENHANCE_SYSTEM, input: enhanceUserInput('Draft'), maxTokens: 4096,
    }, ignorable: true },
    { type: 'plugin:client-ui-prompt-enhance/result', data: { requestSeq: 0, output: 'Clearer draft', finish: 'stop' }, ignorable: true },
  ])
  expect(b.session.deriveMessages()).toEqual([])
})

it.each([
  { text: '  ', code: 'promptEnhance/empty-input' },
  { text: 'a'.repeat(33), code: 'promptEnhance/input-too-large' },
])('rejects $code before preparing a model call', async ({ text, code }) => {
  const b = await fixture()
  await expect(b.controller.enhance({ sessionId: b.session.id, text }, new AbortController().signal))
    .rejects.toMatchObject({ code })
  expect(b.prepareCall).not.toHaveBeenCalled()
  expect(b.session.snapshotEvents()).toEqual([])
})

it('requires a live Session before preparing a model call', async () => {
  const b = await fixture()
  b.get.mockReturnValue(undefined)
  await expect(b.controller.enhance({ sessionId: b.session.id, text: 'Draft' }, new AbortController().signal))
    .rejects.toMatchObject({ code: 'promptEnhance/session-unavailable' })
  expect(b.prepareCall).not.toHaveBeenCalled()
})

it('does not return or record a truncated rewrite', async () => {
  const b = await fixture([
    { type: 'block-end', index: 0, block: { type: 'text', text: 'Partial rewrite' } },
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ])
  await expect(b.controller.enhance({ sessionId: b.session.id, text: 'Draft' }, new AbortController().signal))
    .rejects.toMatchObject({ code: 'promptEnhance/failed', details: { reason: 'finish:max-tokens' } })
  expect(b.session.snapshotEvents()).toHaveLength(1)
})

it('does not dispatch when cancelled during preparation', async () => {
  const b = await fixture(), lifetime = new AbortController(), reason = new Error('Session changed')
  b.prepareCall.mockImplementationOnce(async () => {
    lifetime.abort(reason)
    return { config: { provider: 'fixture', model: 'fixture' }, stream: b.stream }
  })
  await expect(b.controller.enhance({ sessionId: b.session.id, text: 'Draft' }, lifetime.signal)).rejects.toBe(reason)
  expect(b.stream).not.toHaveBeenCalled()
  expect(b.session.snapshotEvents()).toEqual([])
})

it('rejects with model-unavailable when no default model is selected', async () => {
  const b = await fixture()
  const ctx = new Context()
  roots.push(ctx)
  ctx.provide('llm', { prepareCall: b.prepareCall } as never)
  ctx.provide('sessions', { get: () => b.session } as never)
  ctx.provide('agentDefaultModel', { currentSelection: () => undefined } as never)
  const controller = new PromptEnhanceController(ctx, PromptEnhanceController.Config({ maxInputChars: 32 }))
  await expect(controller.enhance({ sessionId: b.session.id, text: 'Draft' }, new AbortController().signal))
    .rejects.toMatchObject({ code: 'promptEnhance/failed', details: { reason: 'model-unavailable' } })
  expect(b.prepareCall).not.toHaveBeenCalled()
  expect(b.session.snapshotEvents()).toEqual([])
})
