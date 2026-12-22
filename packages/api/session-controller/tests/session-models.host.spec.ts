/**
 * Session Controller model-directory and selection behavior: dynamic provider grouping,
 * provider-local catalog failures, logged-selection restoration without stale
 * catalog injection, unavailable-model refusals, and the prompt-assembly
 * boundary for a running selection change.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentModel, modelSelectionProjectionDefinition, type ModelSelection } from '@deepseek-ai/dsh-agent'
import { UserSelectionStore } from '@deepseek-ai/dsh-agent-default-model'
import { createInboxStub } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as IntranetSync from '@deepseek-ai/dsh-llm-intranet-sync'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'

import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import AttachmentStore from '@deepseek-ai/dsh-attachment'
import LlmRuntime, { LlmAdapter, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions, LlmCallConfigAdapterDefaults, LlmModelInfo,
  LlmModelReasoningInfo, LlmProviderInfo, LlmResolvedModelInfo, StreamChunk,
  UserMessage,
} from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionPromptRequest, SessionRequestId } from '../src/types.ts'
import { buildModelCatalog, hasProviderApiKey } from '../src/catalog.ts'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { createSessionTestController, createSessionTestRemote } from './test-remote.ts'

function request<P>(payload: P): P {
  return payload
}

let nextRequestId = 1

const originalDshHome = process.env['DSH_HOME']
let testDshHome = ''

beforeEach(async () => {
  testDshHome = await mkdtemp(join(tmpdir(), 'dsh-session-models-'))
  process.env['DSH_HOME'] = testDshHome
})

afterEach(async () => {
  if (originalDshHome === undefined) delete process.env['DSH_HOME']
  else process.env['DSH_HOME'] = originalDshHome
  if (testDshHome.length > 0) {
    await rm(testDshHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
    testDshHome = ''
  }
})
function promptRequest(
  payload: Omit<SessionPromptRequest, 'requestId'>,
): SessionPromptRequest {
  return {
    ...payload,
    requestId: `models-${String(nextRequestId++)}` as SessionRequestId,
  }
}

class CatalogAdapter extends LlmAdapter {
  constructor(
    private readonly name: string,
    private readonly models: readonly LlmModelInfo[] | Error,
    private readonly reasoning?: LlmModelReasoningInfo,
    private readonly exactError?: Error,
  ) {
    super()
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: this.name }
  }

  override listModels(): Promise<readonly LlmModelInfo[]> {
    return this.models instanceof Error
      ? Promise.reject(this.models)
      : Promise.resolve(this.models)
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    if (this.exactError !== undefined) return Promise.reject(this.exactError)
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      ...this.reasoning === undefined ? {} : { reasoning: this.reasoning },
    })
  }

  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    // Catalog tests never enter provider streaming.
  }
}

const REASONING: LlmModelReasoningInfo = {
  efforts: [
    { id: ReasoningEffortId('off'), name: 'Off' },
    { id: ReasoningEffortId('high'), name: 'High' },
    { id: ReasoningEffortId('max'), name: 'Max' },
  ],
  defaultEffort: ReasoningEffortId('high'),
}

async function harness(logged?: {
  provider: string
  model: string
  reasoningEffort?: ReasoningEffortId
  adapterDefaults?: LlmCallConfigAdapterDefaults
}, ctx = new Context()): Promise<{
  ctx: Context
  agent: Agent
  sessionId: SessionId
}> {
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt, { personaPrefix: '' })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  ctx.llm.registerAdapter(['deepseek-official'], new CatalogAdapter('DeepSeek', [
    { provider: 'deepseek-official', id: 'deepseek-chat', name: 'DeepSeek Chat' },
    { provider: 'deepseek-official', id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', description: 'Reasoning model' },
  ], REASONING))
  ctx.llm.registerAdapter(['broken'], new CatalogAdapter('Broken Provider', new Error('catalog offline')))
  ctx.llm.registerAdapter(['metadata-broken'], new CatalogAdapter('Metadata Broken', [
    { provider: 'metadata-broken', id: 'listed', name: 'Listed' },
  ], undefined, new Error('reasoning metadata offline')))
  ctx.llm.registerAdapter(['remote-rejected'], new CatalogAdapter(
    'Remote Rejected',
    [],
    undefined,
    new RemoteError('gateway/internal', 'fixture rejected the selection', {}),
  ))
  ctx.llm.registerAdapter(['empty'], new CatalogAdapter('Empty Provider', []))
  ctx.llm.registerAdapter(['duplicate'], new CatalogAdapter('Duplicate Provider', [
    { provider: 'duplicate', id: 'same', name: 'Same' },
    { provider: 'duplicate', id: 'same', name: 'Same Again' },
  ]))
  const session = ctx.sessions.create()
  if (logged !== undefined) {
    const { adapterDefaults, ...config } = logged
    session.append('request/header', {
      header: { config, ...adapterDefaults === undefined ? {} : { adapterDefaults } },
      reason: 'initial',
    })
  }
  const projection = await ctx.sessionProjections.register(modelSelectionProjectionDefinition)
  const options: AgentOptions = {}
  Object.defineProperties(options, {
    provider: { enumerable: true, get: () => ctx.agentDefaultModel.currentSelection()?.provider },
    model: { enumerable: true, get: () => ctx.agentDefaultModel.currentSelection()?.model },
    reasoningEffort: { enumerable: true, get: () => ctx.agentDefaultModel.currentSelection()?.reasoningEffort },
  })
  const agent = {
    id: session.id,
    options,
    model: new AgentModel(() => projection.stateOf(session), session, options),
    session,
    status: 'running',
    ctx,
    inbox: createInboxStub(),
    whenIdle: vi.fn(() => Promise.resolve()),
    runMaintenance: async () => { throw new Error('unexpected maintenance') },
    send: vi.fn(),
    inject: vi.fn(),
    cancel: vi.fn(),
    followup: vi.fn(),
    steer: vi.fn(),
  } satisfies Agent
  await ctx.agents.register(agent)
  return { ctx, agent, sessionId: session.id }
}

function expectValue<T>(result: { ok: true; value: T } | { ok: false }): T {
  if (!result.ok) throw new Error('expected successful response')
  return result.value
}

function registerTextOnly(ctx: Context): void {
  ctx.llm.registerAdapter(['text-only'], new class extends CatalogAdapter {
    override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
      return Promise.resolve({ provider, id: model, name: model, inputModalities: ['text'] })
    }
  }('Text Only', [{ provider: 'text-only', id: 'plain', name: 'Plain' }]))
}

/** Resolve the Client-visible next selection from durable state and the Host default. */
function currentSelection(ctx: Context, sessionId: SessionId) {
  const session = ctx.sessions.get(sessionId)
  if (session === undefined) throw new Error('expected a live test Session')
  return ctx.sessionProjections.snapshot(session).values.modelSelection?.next
    ?? ctx.agentDefaultModel.currentSelection()
}

describe('Web session model selection', () => {
  it('validates an ordered image batch before persisting any member', async () => {
    const { ctx, agent, sessionId } = await harness()
    const validateImage = vi.fn((_input: { data: Uint8Array }) => Promise.resolve())
    const saveImage = vi.fn((input: { data: Uint8Array; mediaType: 'image/png'; name?: string }) => Promise.resolve({
      attachmentId: `att-${String(input.data[0])}`,
      mediaType: input.mediaType,
      bytes: input.data.byteLength,
      width: 1,
      height: 1,
      ...input.name === undefined ? {} : { name: input.name },
    }))
    const attachments = {
      imageLimits: {
        maxImageBytes: 4,
        maxImagesPerMessage: 2,
        maxMessageImageBytes: 4,
        maxImagePixels: 4,
        maxImageDimension: 2000,
        mediaTypes: ['image/png'],
      },
      validateImage,
      saveImage,
    }
    ctx.provide('attachments', Object.setPrototypeOf(attachments, AttachmentStore.prototype) as never)
    const followup = vi.fn()
    Object.assign(agent, { followup })
    const remote = await createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })

    const result = await remote.prompt(promptRequest({
      sessionId,
      mode: 'queue' as const,
      content: [
        { type: 'image' as const, mediaType: 'image/png' as const, data: 'AQ==', name: 'first.png' },
        { type: 'text' as const, text: 'compare' },
        { type: 'image' as const, mediaType: 'image/png' as const, data: 'Ag==' },
      ],
    }))
    expect(result.ok).toBe(true)
    expect(validateImage.mock.calls.map(([input]) => [...input.data])).toEqual([[1], [2]])
    expect(saveImage.mock.calls.map(([input]) => [...input.data])).toEqual([[1], [2]])
    expect((followup.mock.calls[0]?.[0] as UserMessage).content).toEqual([
      {
        type: 'image',
        attachment: {
          attachmentId: 'att-1', mediaType: 'image/png', bytes: 1, width: 1, height: 1, name: 'first.png',
        },
      },
      { type: 'text', text: 'compare' },
      { type: 'image', attachment: { attachmentId: 'att-2', mediaType: 'image/png', bytes: 1, width: 1, height: 1 } },
    ])

    const denied = await remote.prompt(promptRequest({
      sessionId,
      mode: 'queue' as const,
      content: Array.from({ length: 3 }, () => ({
        type: 'image' as const, mediaType: 'image/png' as const, data: 'AQ==',
      })),
    }))
    expect(denied).toMatchObject({
      ok: false,
      error: { code: 'session/attachment-invalid', details: { reason: 'TOO_MANY_IMAGES' } },
    })
    expect(saveImage).toHaveBeenCalledTimes(2)
    await ctx.fiber.dispose()
  })

  it('delivers an admitted image batch through steer with the same ordered content as queue', async () => {
    const { ctx, agent, sessionId } = await harness()
    const attachments = {
      imageLimits: {
        maxImageBytes: 4,
        maxImagesPerMessage: 2,
        maxMessageImageBytes: 4,
        maxImagePixels: 4,
        maxImageDimension: 2000,
        mediaTypes: ['image/png'],
      },
      validateImage: vi.fn(() => Promise.resolve()),
      saveImage: vi.fn((input: { data: Uint8Array; mediaType: 'image/png'; name?: string }) => Promise.resolve({
        attachmentId: `att-${String(input.data[0])}`,
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: 1,
        height: 1,
        ...input.name === undefined ? {} : { name: input.name },
      })),
    }
    ctx.provide('attachments', Object.setPrototypeOf(attachments, AttachmentStore.prototype) as never)
    const steer = vi.fn()
    const followup = vi.fn()
    Object.assign(agent, { steer, followup })
    const remote = await createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })

    const result = await remote.prompt(promptRequest({
      sessionId,
      mode: 'steer' as const,
      content: [
        { type: 'text' as const, text: 'look at this' },
        { type: 'image' as const, mediaType: 'image/png' as const, data: 'AQ==', name: 'mid-turn.png' },
      ],
    }))
    expect(result.ok).toBe(true)
    expect((steer.mock.calls[0]?.[0] as UserMessage).content).toEqual([
      { type: 'text', text: 'look at this' },
      {
        type: 'image',
        attachment: {
          attachmentId: 'att-1', mediaType: 'image/png', bytes: 1, width: 1, height: 1, name: 'mid-turn.png',
        },
      },
    ])
    await ctx.fiber.dispose()
  })

  it('allows a text-only selection while durable or pending images remain available for later models', async () => {
    const { ctx, agent, sessionId } = await harness()
    registerTextOnly(ctx)
    const remote = await createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })
    const image = {
      type: 'image' as const,
      attachment: { attachmentId: 'att-history', mediaType: 'image/png' as const, bytes: 1, width: 1, height: 1 },
    }
    const imageEvent = agent.session.append('user/message', {
      id: 'image-message', role: 'user', source: { kind: 'user' }, content: [image],
    } as never, { surfaceOp: 'append' })
    expect(expectValue(await remote.selectModel(request({
      sessionId, provider: 'text-only', model: 'plain',
    }))).selected).toEqual({ provider: 'text-only', model: 'plain' })

    agent.session.append('user/message', {
      id: 'summary', role: 'user', source: { kind: 'compact-checkpoint', compactionId: 'model-selection-compaction' },
      content: [{ type: 'text', text: 'image summarized' }],
    } as never, {
      surfaceOp: { op: 'replace', startSeq: imageEvent.seq, endSeq: imageEvent.seq },
      sourceEventSeqs: [imageEvent.seq],
    })
    ;(agent.inbox.nextTurn as UserMessage[]).push({
      id: 'pending-image', role: 'user', source: { kind: 'user' }, content: [image],
    } as never)
    expect(expectValue(await remote.selectModel(request({
      sessionId, provider: 'text-only', model: 'plain',
    }))).selected).toEqual({ provider: 'text-only', model: 'plain' })
    await ctx.fiber.dispose()
  })

  it('checks configured key references even for empty catalogs and skips profiles without keys', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const describe = vi.fn(async () => ({ configured: true, writable: true }))
    ctx.provide('credentials', { describe } as never)
    ctx.provide('settings', { describe: () => [{ ns: 'profiles', value: {
      providers: { blank: { apiKeyEnv: '' }, absent: {}, configured: { apiKeyEnv: 'CUSTOM_KEY' } },
    } }] } as never)
    const routes = ['missing', 'blank', 'absent', 'configured']
    ctx.effect(() => ctx.llm.registerConfigurableProviders(routes.map(provider => ({
      provider, displayName: provider, settingsNs: 'profiles',
      settingsPath: provider === 'missing' ? ['missing', 'nested'] : ['providers', provider],
    }))))
    try {
      expect(await hasProviderApiKey(ctx)).toBe(true)
      expect(describe).toHaveBeenCalledExactlyOnceWith('CUSTOM_KEY')
      describe.mockRejectedValueOnce(new Error('credential read failed'))
      await expect(hasProviderApiKey(ctx)).rejects.toThrow('credential read failed')
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['settings', 'credentials'] as const)('refuses account initialization without %s inspection', async (missing) => {
    const ctx = new Context()
    if (missing !== 'settings') ctx.provide('settings', {} as never)
    if (missing !== 'credentials') ctx.provide('credentials', {} as never)
    try {
      await expect(hasProviderApiKey(ctx)).rejects.toMatchObject({ code: 'session/provider-credentials-unavailable' })
    } finally { await ctx.fiber.dispose() }
  })

  it('leaves saved or empty defaults untouched when initializeDefaultModel runs', async () => {
    const { configurationFixture } = await import('../../../settings/settings/tests/configuration-fixture.ts')
    const configured = await configurationFixture({ hmr: false })
    const { ctx } = await harness(undefined, configured.ctx)
    const controller = await createSessionTestController(ctx, {
      defaultModelSelection: () => ctx.agentDefaultModel.currentSelection(), cwd: '/tmp',
    })
    await ctx.agentDefaultModel.clearSelection()
    await controller.initializeDefaultModel()
    expect(ctx.agentDefaultModel.currentSelection()).toBeUndefined()

    await ctx.agentDefaultModel.saveSelection({ provider: 'origin-gateway', model: 'A' })
    await controller.initializeDefaultModel()
    expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'origin-gateway', model: 'A' })
    await ctx.fiber.dispose()
  })

  it('groups successful providers and leaves an unlisted current selection out of the catalog', async () => {
    const { ctx, sessionId } = await harness({
      provider: 'deepseek-official',
      model: 'private-preview',
      reasoningEffort: ReasoningEffortId('max'),
    })
    const remote = await createSessionTestRemote(ctx, { defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }), cwd: '/tmp' })

    const catalog = expectValue(await remote.modelCatalog())
    expect(currentSelection(ctx, sessionId)).toEqual({
      provider: 'deepseek-official',
      model: 'private-preview',
      reasoningEffort: 'max',
    })
    expect(catalog.groups).toEqual([{
      id: 'deepseek-official',
      name: 'DeepSeek',
      models: [
        { id: 'deepseek-chat', name: 'DeepSeek Chat', reasoning: REASONING },
        {
          id: 'deepseek-reasoner',
          name: 'DeepSeek Reasoner',
          description: 'Reasoning model',
          reasoning: REASONING,
        },
      ],
    }])
    expect(catalog.failures).toEqual([
      { id: 'broken', name: 'Broken Provider', message: 'catalog offline' },
      { id: 'metadata-broken', name: 'Metadata Broken', message: 'reasoning metadata offline' },
      {
        id: 'duplicate',
        name: 'Duplicate Provider',
        message: 'adapter returned invalid or duplicate model metadata for provider "duplicate"',
      },
    ])
    await ctx.fiber.dispose()
  })

  it('preserves optional catalog metadata and string provider failures', async () => {
    const { ctx } = await harness()
    ctx.llm.registerAdapter(['plain'], new CatalogAdapter('Plain', [
      { provider: 'plain', id: 'plain-model', name: 'Plain Model' },
      { provider: 'plain', id: 'vision-model', name: 'Vision Model', description: 'Vision description', inputModalities: ['text', 'image'] },
      { provider: 'plain', id: 'badged-model', name: 'Badged Model', badge: { text: { en: 'New', zh: '新' }, tone: 'info' } },
    ]))
    ctx.llm.registerAdapter(['described-reasoning'], new CatalogAdapter('Described Reasoning', [
      { provider: 'described-reasoning', id: 'reasoning-model', name: 'Reasoning Model' },
    ], {
      efforts: [{ id: ReasoningEffortId('high'), name: 'High', description: 'More thinking' }],
    }))
    ctx.llm.registerAdapter(['string-failure'], new class extends CatalogAdapter {
      override listModels(): Promise<readonly LlmModelInfo[]> {
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- non-Error provider normalization is the scenario.
        return Promise.reject('string catalog failure')
      }
    }('String Failure', []))
    await createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })

    const catalog = await buildModelCatalog(ctx)
    expect(catalog.groups).toEqual(expect.arrayContaining([
      { id: 'plain', name: 'Plain', models: [
        { id: 'plain-model', name: 'Plain Model' },
        { id: 'vision-model', name: 'Vision Model', description: 'Vision description', inputModalities: ['text', 'image'] },
        { id: 'badged-model', name: 'Badged Model', badge: { text: { en: 'New', zh: '新' }, tone: 'info' } },
      ] },
      {
        id: 'described-reasoning',
        name: 'Described Reasoning',
        models: [{
          id: 'reasoning-model',
          name: 'Reasoning Model',
          reasoning: {
            efforts: [{ id: 'high', name: 'High', description: 'More thinking' }],
          },
        }],
      },
    ]))
    expect(catalog.failures).toContainEqual({
      id: 'string-failure', name: 'String Failure', message: 'string catalog failure',
    })
    await ctx.fiber.dispose()
  })

  it('rejects unlisted models and records validated selections for the next step', async () => {
    const { ctx, agent, sessionId } = await harness()
    const remote = await createSessionTestRemote(ctx, { defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }), cwd: '/tmp' })

    expect(currentSelection(ctx, sessionId))
      .toEqual({ provider: 'deepseek-official', model: 'deepseek-chat' })

    const selected = expectValue(await remote.selectModel(request({
      sessionId,
      provider: 'deepseek-official',
      model: 'deepseek-reasoner',
      reasoningEffort: 'max',
    })))
    expect(selected.selected).toEqual({
      provider: 'deepseek-official',
      model: 'deepseek-reasoner',
      reasoningEffort: 'max',
    })
    expect(agent.model.current()).toEqual(selected.selected)
    expect(agent.session.snapshotEvents().at(-1)).toMatchObject({
      type: 'model/selection', data: selected.selected,
    })

    const unsupported = await remote.selectModel(request({
      sessionId,
      provider: 'deepseek-official',
      model: 'deepseek-reasoner',
      reasoningEffort: 'medium',
    }))
    expect(unsupported).toMatchObject({
      ok: false,
      error: {
        code: 'session/model-unavailable',
        message: 'provider "deepseek-official" model "deepseek-reasoner" does not support reasoning effort "medium"',
      },
    })

    const rejected = await remote.selectModel(request({
      sessionId,
      provider: 'missing',
      model: 'model',
    }))
    expect(rejected).toMatchObject({
      ok: false,
      error: {
        code: 'session/model-unavailable',
        message: 'Select an available model before sending a message.',
        details: { provider: 'missing', model: 'model' },
      },
    })
    expect(await remote.selectModel(request({
      sessionId,
      provider: 'remote-rejected',
      model: 'model',
    }))).toMatchObject({
      ok: false,
      error: {
        code: 'session/model-unavailable',
        message: 'Select an available model before sending a message.',
        details: { provider: 'remote-rejected', model: 'model' },
      },
    })
    expect(currentSelection(ctx, sessionId))
      .toEqual({ provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'max' })
    await ctx.fiber.dispose()
  })

  it('follows default changes until an explicit selection through the Web create entrypoint', async () => {
    const { ctx, agent: template } = await harness()
    onTestFinished(() => ctx.fiber.dispose())
    let stored = { provider: 'deepseek-official', model: 'deepseek-chat' }
    const remote = await createSessionTestRemote(ctx, {
      defaultModelSelection: () => stored,
      saveDefaultModelSelection: (selection) => { stored = selection },
      cwd: '/tmp',
    })
    ctx.agents.setFactory({
      async createAgent(ownerCtx, options) {
        const session = ctx.sessions.create(options.sessionId)
        const agentOptions = options.agentOptions ?? {}
        const projection = await ownerCtx.sessionProjections.register(modelSelectionProjectionDefinition)
        const model = new AgentModel(() => projection.stateOf(session), session, agentOptions)
        const agent: Agent = { ...template, id: session.id, session, ctx: ownerCtx, options: agentOptions, model }
        await options.setup?.(ownerCtx, agent)
        await ctx.agents.register(agent)
        return { agent, dispose: () => Promise.resolve() }
      },
      resume: () => Promise.reject(new Error('unexpected resume')),
    })
    const first = expectValue(await remote.create({ cwd: '/tmp' }))
    const second = expectValue(await remote.create({ cwd: '/tmp' }))
    const agent = ctx.agents.get(first.sessionId)!
    expect(agent.model.current()).toEqual(stored)
    stored = { provider: 'deepseek-official', model: 'deepseek-reasoner' }
    expect(agent.model.current()).toEqual(stored)
    const selection = { ...stored, reasoningEffort: ReasoningEffortId('high') }
    // The explicit selection is identical to the live fallback, including effort.
    stored = selection
    expectValue(await remote.selectModel({ sessionId: first.sessionId, ...selection }))
    expect(agent.session.snapshotEvents().filter(event => event.type === 'model/selection'))
      .toMatchObject([{ data: selection }])
    expectValue(await remote.selectModel({ sessionId: second.sessionId, provider: 'deepseek-official', model: 'deepseek-chat' }))
    expect(agent.model.current()).toEqual(selection)
    expect(currentSelection(ctx, first.sessionId)).toEqual(selection)
  })

  it('keeps a session on its logged selection when the Agent default differs', async () => {
    const { ctx, sessionId } = await harness({
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    })
    let stored = { provider: 'deepseek-official', model: 'deepseek-chat' }
    await createSessionTestRemote(ctx, {
      defaultModelSelection: () => stored,
      cwd: '/tmp',
    })

    stored = { provider: 'duplicate', model: 'same' }
    expect(currentSelection(ctx, sessionId))
      .toEqual({ provider: 'deepseek-official', model: 'deepseek-chat' })
    await ctx.fiber.dispose()
  })

  it('does not reinterpret an adapter-owned reasoning default as an explicit Web selection', async () => {
    const { ctx, agent } = await harness({
      provider: 'deepseek-official',
      model: 'deepseek-chat',
      reasoningEffort: ReasoningEffortId('high'),
      adapterDefaults: { reasoningEffort: true },
    })
    await createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'duplicate', model: 'same' }),
      cwd: '/tmp',
    })

    expect(agent.model.current())
      .toEqual({ provider: 'deepseek-official', model: 'deepseek-chat' })
    await ctx.fiber.dispose()
  })

  it('accepts consecutive model switches while default persistence is blocked', async () => {
    const { ctx, sessionId } = await harness()
    const release = Promise.withResolvers<undefined>()
    const saves: Promise<void>[] = []
    const operations: Promise<unknown>[] = []
    onTestFinished(async () => {
      release.resolve(undefined)
      await Promise.allSettled([...operations, ...saves])
      await ctx.fiber.dispose()
    })
    const remote = await createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      saveDefaultModelSelection: () => {
        saves.push(release.promise)
        return release.promise
      },
      cwd: '/tmp',
    })

    for (const model of ['deepseek-reasoner', 'deepseek-chat']) {
      let returned = false
      const operation = remote.selectModel({ sessionId, provider: 'deepseek-official', model })
        .then((result) => { expectValue(result); returned = true })
      operations.push(operation)
      await expect.poll(() => returned).toBe(true)
      expect(currentSelection(ctx, sessionId)).toMatchObject({ provider: 'deepseek-official', model })
    }
    expect(saves).toHaveLength(2)
  })

  it('saves an accepted selection as the default and survives a storage failure', async () => {
    const { ctx, sessionId } = await harness()
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    onTestFinished(() => { warn.mockRestore() })
    const saved: unknown[] = []
    let reject = false
    const remote = await createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      saveDefaultModelSelection: (selection) => {
        saved.push(selection)
        return reject ? Promise.reject(new Error('read-only document')) : Promise.resolve()
      },
      cwd: '/tmp',
    })

    expectValue(await remote.selectModel(request({
      sessionId, provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'max',
    })))
    expect(saved).toEqual([
      { provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'max' },
    ])

    // A refused selection never becomes anyone's default.
    await remote.selectModel(request({ sessionId, provider: 'missing', model: 'model' }))
    expect(saved).toHaveLength(1)

    // Storage failing is not the selection failing: the switch already applies
    // to this session, so the call still succeeds.
    reject = true
    const stillAccepted = expectValue(await remote.selectModel(request({
      sessionId, provider: 'deepseek-official', model: 'deepseek-chat',
    })))
    expect(stillAccepted.selected).toEqual({ provider: 'deepseek-official', model: 'deepseek-chat' })
    expect(currentSelection(ctx, sessionId))
      .toEqual({ provider: 'deepseek-official', model: 'deepseek-chat' })
    expect(saved[1]).toEqual({ provider: 'deepseek-official', model: 'deepseek-chat' })
    await expect.poll(() => warn.mock.calls).toContainEqual([
      'session-controller: model selection changed for the Session but the default was not saved: Error: read-only document',
    ])
    await ctx.fiber.dispose()
  })

  it('checks model availability at prompt admission and blocks when catalog lookup fails', async () => {
    const { ctx, sessionId, agent } = await harness()
    const followup = vi.fn()
    Object.assign(agent, { followup })
    const remote = await createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }), cwd: '/tmp',
    })
    const list = vi.spyOn(ctx.llm, 'listModels')
    list.mockRejectedValueOnce(new Error('credential storage offline'))
    try {
      expect(await remote.prompt(promptRequest({
        sessionId, mode: 'queue', content: [{ type: 'text', text: 'hello' }],
      }))).toMatchObject({ ok: false, error: { code: 'session/model-unavailable' } })
      expect(list).toHaveBeenCalledOnce()
      expect(followup).not.toHaveBeenCalled()

      expect(await remote.prompt(promptRequest({
        sessionId, mode: 'queue', content: [{ type: 'text', text: 'hello again' }],
      }))).toMatchObject({ ok: true, value: { accepted: true } })
      expect(followup).toHaveBeenCalledOnce()
    } finally {
      list.mockRestore()
      await ctx.fiber.dispose()
    }
  })

  it('leaves uncatalogued adapters usable by core callers but unavailable to GUI selection', async () => {
    const { ctx, sessionId } = await harness()
    ctx.llm.registerAdapter(['uncatalogued'], new class extends LlmAdapter {
      override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {}
    }())
    try {
      await expect(ctx.llm.resolveModelInfo('uncatalogued', 'custom-model')).resolves.toMatchObject({ id: 'custom-model' })
      const remote = await createSessionTestRemote(ctx, {
        defaultModelSelection: () => ({ provider: 'uncatalogued', model: 'custom-model' }), cwd: '/tmp',
      })
      expect(await remote.selectModel({ sessionId, provider: 'uncatalogued', model: 'custom-model' }))
        .toMatchObject({ ok: false, error: { code: 'session/model-unavailable' } })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('rejects an unavailable saved route at prompt admission without rewriting the selection', async () => {
    const { ctx, sessionId, agent } = await harness()
    const followup = vi.fn()
    Object.assign(agent, { followup })
    const remote = await createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deleted-gateway', model: 'deleted-model' }),
      cwd: '/tmp',
    })

    const refused = await remote.prompt(promptRequest({
      sessionId, mode: 'queue' as const, content: [{ type: 'text' as const, text: 'hi' }],
    }))
    expect(refused).toMatchObject({
      ok: false,
      error: {
        code: 'session/model-unavailable',
        details: { provider: 'deleted-gateway', model: 'deleted-model' },
      },
    })
    expect(followup).not.toHaveBeenCalled()
    const unavailableCatalog = await buildModelCatalog(ctx)
    expect(unavailableCatalog.routableProviders.includes(currentSelection(ctx, sessionId)?.provider ?? '')).toBe(false)

    expect(await remote.selectModel(request({
      sessionId, provider: 'deepseek-official', model: 'unlisted-but-served',
    }))).toMatchObject({ ok: false, error: { code: 'session/model-unavailable' } })
    expect(currentSelection(ctx, sessionId)).toEqual({ provider: 'deleted-gateway', model: 'deleted-model' })
    await ctx.fiber.dispose()
  })

  it('rejects a removed model at prompt admission without changing its saved selection', async () => {
    const { ctx, sessionId, agent } = await harness({ provider: 'deepseek-official', model: 'removed-model' })
    const remote = await createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }), cwd: '/tmp',
    })
    const events = [...agent.session.snapshotEvents()]
    const followup = vi.fn()
    Object.assign(agent, { followup })
    expect(await remote.prompt(promptRequest({ sessionId, mode: 'queue', content: [{ type: 'text', text: 'hi' }] })))
      .toMatchObject({
        ok: false,
        error: {
          code: 'session/model-unavailable',
          details: { provider: 'deepseek-official', model: 'removed-model' },
        },
      })
    expect(followup).not.toHaveBeenCalled()
    expect(agent.session.snapshotEvents()).toEqual(events)
    expect(currentSelection(ctx, sessionId)).toMatchObject({ provider: 'deepseek-official', model: 'removed-model' })
    await ctx.fiber.dispose()
  })

  it('admits Markdown blockquote text without source metadata', async () => {
    const { ctx, agent, sessionId } = await harness()
    const followup = vi.fn()
    Object.assign(agent, { followup })
    const remote = await createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })
    expectValue(await remote.prompt(promptRequest({
      sessionId,
      mode: 'queue',
      content: [
        { type: 'text', text: 'Question:\n\n' },
        { type: 'text', text: '> quoted source' },
      ],
    })))
    const message = followup.mock.calls[0]?.[0] as UserMessage
    expect(message.content).toEqual([
      { type: 'text', text: 'Question:\n\n' },
      { type: 'text', text: '> quoted source' },
    ])
    expect(message.source.kind).toBe('user')
    expect(message.source).not.toHaveProperty('quotes')

    await ctx.fiber.dispose()
  })

  it('serves a session and its catalog when the stored default names a route that is gone', async () => {
    const { ctx, sessionId } = await harness()
    await createSessionTestRemote(ctx, {
      // What a Models-page removal leaves behind: the settings document still
      // names the route the user last picked, and nothing serves it.
      defaultModelSelection: () => ({ provider: 'deleted-gateway', model: 'deleted-model' }),
      cwd: '/tmp',
    })

    const catalog = await buildModelCatalog(ctx)
    // Passed through rather than repaired: matching no group is precisely what
    // makes the composer seat prompt for a selection instead of naming a model
    // the deployment cannot reach.
    expect(currentSelection(ctx, sessionId)).toEqual({ provider: 'deleted-gateway', model: 'deleted-model' })
    expect(catalog.groups.flatMap(group => group.models.map(model => `${group.id}/${model.id}`)))
      .not.toContain('deleted-gateway/deleted-model')
    await ctx.fiber.dispose()
  })

  it('maps image admission failures and accepts image-capable selections', async () => {
    const { ctx, agent, sessionId } = await harness()
    registerTextOnly(ctx)
    ctx.llm.registerAdapter(['image-capable'], new class extends CatalogAdapter {
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({
          provider, id: model, name: model, inputModalities: ['text', 'image'],
        })
      }
    }('Image Capable', [{ provider: 'image-capable', id: 'vision', name: 'Vision' }]))
    ctx.llm.registerAdapter(['string-error'], new class extends CatalogAdapter {
      override resolveModel(): Promise<LlmResolvedModelInfo> {
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- non-Error provider normalization is the scenario.
        return Promise.reject('string selection failure')
      }
    }('String Error', [{ provider: 'string-error', id: 'plain', name: 'Plain' }]))
    let saveMode: 'success' | 'error' | 'remote' = 'success'
    const savedRef = {
      attachmentId: 'saved-image', mediaType: 'image/png' as const, bytes: 1, width: 1, height: 1,
    }
    ctx.provide('attachments', Object.setPrototypeOf({
      saveImages: () => {
        if (saveMode === 'error') return Promise.reject(new Error('image store offline'))
        if (saveMode === 'remote') {
          return Promise.reject(new RemoteError('gateway/internal', 'fixture rejected', {}))
        }
        return Promise.resolve([savedRef])
      },
    }, AttachmentStore.prototype) as never)
    const followup = vi.fn()
    Object.assign(agent, { followup })
    const remote = await createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }),
      cwd: '/tmp',
    })
    const image = { type: 'image' as const, mediaType: 'image/png' as const, data: 'AQ==' }

    expectValue(await remote.selectModel(request({
      sessionId, provider: 'text-only', model: 'plain',
    })))
    expect(await remote.prompt(promptRequest({
      sessionId, mode: 'queue', content: [image],
    }))).toMatchObject({
      ok: false,
      error: { code: 'session/attachment-invalid', details: { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' } },
    })

    expectValue(await remote.selectModel(request({
      sessionId, provider: 'image-capable', model: 'vision',
    })))
    expect(await remote.prompt(promptRequest({
      sessionId, mode: 'queue', content: [{ ...image, data: '' }],
    }))).toMatchObject({
      ok: false,
      error: { code: 'session/attachment-invalid', details: { reason: 'INVALID_IMAGE_BASE64' } },
    })

    saveMode = 'error'
    expect(await remote.prompt(promptRequest({
      sessionId, mode: 'queue', content: [image],
    }))).toMatchObject({ ok: false, error: { code: 'session/agent-busy' } })
    saveMode = 'remote'
    expect(await remote.prompt(promptRequest({
      sessionId, mode: 'queue', content: [image],
    }))).toMatchObject({ ok: false, error: { code: 'gateway/internal', message: 'fixture rejected' } })
    saveMode = 'success'
    expectValue(await remote.prompt(promptRequest({ sessionId, mode: 'queue', content: [image] })))
    expect(followup).toHaveBeenCalledOnce()

    ;(agent.inbox.nextTurn as UserMessage[]).push({
      id: 'pending-image', role: 'user', source: { kind: 'user' },
      content: [{ type: 'image', attachment: savedRef }],
    } as never)
    expectValue(await remote.selectModel(request({
      sessionId, provider: 'deepseek-official', model: 'deepseek-chat',
    })))
    expectValue(await remote.selectModel(request({
      sessionId, provider: 'image-capable', model: 'vision',
    })))
    expect(await remote.selectModel(request({
      sessionId, provider: 'metadata-broken', model: 'listed',
    }))).toMatchObject({
      ok: false, error: { code: 'session/model-unavailable', message: 'reasoning metadata offline' },
    })
    expect(await remote.selectModel(request({
      sessionId, provider: 'string-error', model: 'plain',
    }))).toMatchObject({
      ok: false,
      error: { code: 'session/model-unavailable', message: 'string selection failure' },
    })
    await ctx.fiber.dispose()
  })
})

it('enforces empty enterprise defaults until selection, blocks unselected prompts, and supports T1-T5', async () => {
  const { configurationFixture } = await import('../../../settings/settings/tests/configuration-fixture.ts')
  const configured = await configurationFixture({ hmr: false })
  const profile = { userId: 'usr_u1' }
  configured.ctx.provide('enterpriseIdentity', {
    profile,
  } as never)
  configured.ctx.provide('intranetModels', {
    catalogStatus: () => 'never-fetched' as const,
  } as never)

  const { ctx, agent, sessionId } = await harness(undefined, configured.ctx)
  onTestFinished(() => ctx.fiber.dispose())
  const saveImages = vi.fn(() => Promise.resolve([{
    attachmentId: 'unused', mediaType: 'image/png' as const, bytes: 1, width: 1, height: 1,
  }]))
  ctx.provide('attachments', Object.setPrototypeOf({ saveImages }, AttachmentStore.prototype) as never)
  const followup = vi.fn()
  Object.assign(agent, { followup })

  const windowA = await createSessionTestRemote(ctx, {
    defaultModelSelection: () => ctx.agentDefaultModel.currentSelection(), cwd: '/tmp',
  })
  const windowB = await createSessionTestRemote(ctx, {
    defaultModelSelection: () => ctx.agentDefaultModel.currentSelection(), cwd: '/tmp',
  })

  expect(await windowA.initializeDefaultModel()).toEqual({ ok: true, value: undefined })
  expect(ctx.agentDefaultModel.currentSelection()).toBeUndefined()
  expect(expectValue(await windowA.modelCatalog())).toMatchObject({
    default: null,
    catalogStatus: 'never-fetched',
  })

  const eventsBefore = agent.session.snapshotEvents().length
  const image = { type: 'image' as const, mediaType: 'image/png' as const, data: 'AQ==' }
  expect(await windowA.prompt(promptRequest({
    sessionId, mode: 'queue', content: [{ type: 'text', text: 'no model yet' }],
  }))).toMatchObject({ ok: false, error: { code: 'session/model-unavailable', details: {} } })
  expect(await windowA.prompt(promptRequest({
    sessionId, mode: 'queue', content: [image],
  }))).toMatchObject({ ok: false, error: { code: 'session/model-unavailable', details: {} } })
  expect(saveImages).not.toHaveBeenCalled()
  expect(followup).not.toHaveBeenCalled()
  expect(agent.session.snapshotEvents()).toHaveLength(eventsBefore)

  expectValue(await windowA.selectModel(request({
    sessionId, provider: 'deepseek-official', model: 'deepseek-chat',
  })))
  expect(await windowA.prompt(promptRequest({
    sessionId, mode: 'queue', content: [{ type: 'text', text: 'now selected' }],
  }))).toMatchObject({ ok: true, value: { accepted: true } })
  expect(followup).toHaveBeenCalledOnce()

  // T5: another window sharing the Host observes the updated default selection.
  await expect.poll(async () => expectValue(await windowB.modelCatalog()).default)
    .toEqual({ provider: 'deepseek-official', model: 'deepseek-chat' })

  // T4: re-running initializeDefaultModel never overwrites the chosen selection.
  expect(await windowB.initializeDefaultModel()).toEqual({ ok: true, value: undefined })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'deepseek-official', model: 'deepseek-chat' })
})

it('inherits source session model on fork, handles empty fork selection safely, and reads dynamic agentOptions', async () => {
  const { configurationFixture } = await import('../../../settings/settings/tests/configuration-fixture.ts')
  const configured = await configurationFixture({ hmr: false })
  const { ctx } = await harness(undefined, configured.ctx)
  onTestFinished(() => ctx.fiber.dispose())

  const projection = await ctx.sessionProjections.register(modelSelectionProjectionDefinition)
  const createdAgentOptions: Record<string, unknown>[] = []
  ctx.provide('workspaceRegistry', { list: () => [], archivedSessionIds: [] } as never)
  ctx.agents.setFactory({
    async createAgent(ownerCtx, createOptions) {
      createdAgentOptions.push({ ...createOptions.agentOptions })
      const session = ctx.sessions.create(createOptions.sessionId, {
        ...createOptions.seed === undefined ? {} : { seed: createOptions.seed },
        ...createOptions.inheritedEventCount === undefined ? {} : { inheritedEventCount: createOptions.inheritedEventCount },
        ...createOptions.meta === undefined ? {} : { meta: createOptions.meta },
      })
      const agentOptions = createOptions.agentOptions ?? {}
      const childAgent: Agent = {
        id: session.id,
        options: agentOptions,
        model: new AgentModel(() => projection.stateOf(session), session, agentOptions),
        session,
        status: 'idle',
        ctx: ownerCtx,
        inbox: createInboxStub(),
        whenIdle: vi.fn(() => Promise.resolve()),
        runMaintenance: async () => { throw new Error('unexpected maintenance') },
        send: vi.fn(),
        inject: vi.fn(),
        cancel: vi.fn(),
        followup: vi.fn(),
        steer: vi.fn(),
      } satisfies Agent
      await createOptions.setup?.(ownerCtx, childAgent)
      await ctx.agents.register(childAgent)
      return { agent: childAgent, dispose: () => Promise.resolve() }
    },
    async resume() { throw new Error('unexpected resume') },
  })

  const remote = await createSessionTestRemote(ctx, {
    defaultModelSelection: () => ctx.agentDefaultModel.currentSelection(), cwd: '/tmp',
  })

  // Create session while default model is empty; agentOptions getter tracks dynamic changes safely.
  await ctx.agentDefaultModel.clearSelection()
  const emptyCreated = expectValue(await remote.create({ cwd: '/tmp' }))
  const dynamicAgent = ctx.agents.get(emptyCreated.sessionId)!
  expect(dynamicAgent.options.provider).toBeUndefined()
  expect(dynamicAgent.options.model).toBeUndefined()
  expect(dynamicAgent.options.reasoningEffort).toBeUndefined()
  expect(Object.keys(dynamicAgent.options)).toEqual(expect.arrayContaining(['provider', 'model', 'reasoningEffort']))

  // Fork an unselected completed session while default is also empty: agentOptions is {} and prompts fail until selected.
  const emptySource = ctx.sessions.create()
  emptySource.append('turn/start', { turn: 1 })
  emptySource.append('user/message', { id: 'u1' as never, role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }, { surfaceOp: 'append' })
  emptySource.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const emptyForked = expectValue(await remote.fork({ sessionId: emptySource.id }))
  expect(createdAgentOptions.at(-1)).toEqual({})
  expect(await remote.prompt(promptRequest({
    sessionId: emptyForked.sessionId, mode: 'queue', content: [{ type: 'text', text: 'blocked' }],
  }))).toMatchObject({ ok: false, error: { code: 'session/model-unavailable', details: {} } })
  expectValue(await remote.selectModel({
    sessionId: emptyForked.sessionId, provider: 'deepseek-official', model: 'deepseek-chat',
  }))
  expect(await remote.prompt(promptRequest({
    sessionId: emptyForked.sessionId, mode: 'queue', content: [{ type: 'text', text: 'allowed' }],
  }))).toMatchObject({ ok: true, value: { accepted: true } })

  // Fork a session that used/selected models at different points, preserving boundary model despite empty/different default.
  const modelSource = ctx.sessions.create()
  modelSource.append('turn/start', { turn: 1 })
  modelSource.append('user/message', { id: 'u2' as never, role: 'user', content: [{ type: 'text', text: 'turn 1' }], source: { kind: 'user' } }, { surfaceOp: 'append' })
  modelSource.append('request/header', {
    header: { config: { provider: 'deepseek-official', model: 'deepseek-reasoner' } },
    reason: 'initial',
  })
  modelSource.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const firstTurnBoundary = modelSource.snapshotEvents().at(-1)!.seq
  modelSource.append('model/selection', { provider: 'deepseek-official', model: 'deepseek-chat' })
  modelSource.append('turn/start', { turn: 2 })
  modelSource.append('user/message', { id: 'u3' as never, role: 'user', content: [{ type: 'text', text: 'turn 2' }], source: { kind: 'user' } }, { surfaceOp: 'append' })
  modelSource.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

  await ctx.agentDefaultModel.clearSelection()
  await remote.fork({ sessionId: modelSource.id, atSeq: firstTurnBoundary })
  expect(createdAgentOptions.at(-1)).toEqual({ provider: 'deepseek-official', model: 'deepseek-reasoner' })

  await remote.fork({ sessionId: modelSource.id })
  expect(createdAgentOptions.at(-1)).toEqual({ provider: 'deepseek-official', model: 'deepseek-chat' })

  // Dynamic agentOptions on an unselected session follows subsequent default selection changes.
  await ctx.agentDefaultModel.saveSelection({
    provider: 'deepseek-official', model: 'deepseek-chat', reasoningEffort: ReasoningEffortId('high'),
  })
  expect(dynamicAgent.options.provider).toBe('deepseek-official')
  expect(dynamicAgent.options.model).toBe('deepseek-chat')
  expect(dynamicAgent.options.reasoningEffort).toBe('high')
})

it.each([new Error('catalog disconnected'), 'catalog disconnected'])('reports catalog rejection as an unavailable selection: %s', async (failure) => {
  const { ctx } = await harness()
  const { modelAvailable } = await import('../src/catalog.ts')
  const read = vi.spyOn(ctx.llm, 'listModels').mockRejectedValueOnce(failure)
  try {
    await expect(modelAvailable(ctx, { provider: 'deepseek-official', model: 'deepseek-chat' }))
      .rejects.toMatchObject({ code: 'session/model-unavailable', message: 'catalog disconnected' })
  } finally { read.mockRestore(); await ctx.fiber.dispose() }
})

async function createEnterpriseSessionHost(
  getProfile: () => { userId: string } | undefined,
  logged?: { provider: string; model: string; reasoningEffort?: ReasoningEffortId },
) {
  const { configurationFixture } = await import('../../../settings/settings/tests/configuration-fixture.ts')
  const configured = await configurationFixture({ hmr: false })
  configured.ctx.provide('enterpriseIdentity', {
    get profile() { return getProfile() },
  } as never)
  configured.ctx.provide('intranetModels', {
    catalogStatus: () => 'ready' as const,
  } as never)
  const result = await harness(logged, configured.ctx)
  onTestFinished(() => result.ctx.fiber.dispose())

  result.ctx.llm.registerAdapter(['intranet-alt'], new CatalogAdapter('Intranet Alt', [
    { provider: 'intranet-alt', id: 'alt-model', name: 'Alt Model' },
    { provider: 'intranet-alt', id: 'deepseek-chat', name: 'DeepSeek Chat Alt' },
  ], REASONING))
  const projection = await result.ctx.sessionProjections.register(modelSelectionProjectionDefinition)
  result.ctx.provide('workspaceRegistry', { list: () => [], archivedSessionIds: [] } as never)
  result.ctx.agents.setFactory({
    async createAgent(ownerCtx, createOptions) {
      const session = result.ctx.sessions.create(createOptions.sessionId, {
        ...createOptions.seed === undefined ? {} : { seed: createOptions.seed },
        ...createOptions.inheritedEventCount === undefined
          ? {}
          : { inheritedEventCount: createOptions.inheritedEventCount },
        ...createOptions.meta === undefined ? {} : { meta: createOptions.meta },
      })
      const agentOptions = createOptions.agentOptions ?? {}
      const createdAgent: Agent = {
        id: session.id,
        options: agentOptions,
        model: new AgentModel(() => projection.stateOf(session), session, agentOptions),
        session,
        status: 'idle',
        ctx: ownerCtx,
        inbox: createInboxStub(),
        whenIdle: vi.fn(() => Promise.resolve()),
        runMaintenance: async () => { throw new Error('unexpected maintenance') },
        send: vi.fn(),
        inject: vi.fn(),
        cancel: vi.fn(),
        followup: vi.fn(),
        steer: vi.fn(),
      } satisfies Agent
      await createOptions.setup?.(ownerCtx, createdAgent)
      await result.ctx.agents.register(createdAgent)
      return { agent: createdAgent, dispose: () => Promise.resolve() }
    },
    async resume() { throw new Error('unexpected resume') },
  })
  return result
}

interface UserSelectionFilePayload {
  schema: number
  byUser: Record<string, { provider: string; model: string; reasoningEffort?: string }>
}

async function readUserSelectionFile(): Promise<UserSelectionFilePayload> {
  const file = join(testDshHome, 'user-state', 'model-selections.json')
  return JSON.parse(await readFile(file, 'utf8')) as UserSelectionFilePayload
}

async function readPersistedUserSelection(
  userId: string,
): Promise<{ provider: string; model: string; reasoningEffort?: string } | undefined> {
  try {
    return (await readUserSelectionFile()).byUser[userId]
  } catch {
    return undefined
  }
}

it('model-access-T7: persists per-user selections across sign-out, account switch, and Host restart', async () => {
  let profile: { userId: string } | undefined = { userId: 'usr_u1' }
  const host1 = await createEnterpriseSessionHost(() => profile)
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-t7-cwd-'))
  onTestFinished(() => rm(cwd, { recursive: true, force: true }))
  const window1 = await createSessionTestRemote(host1.ctx, {
    defaultModelSelection: () => host1.ctx.agentDefaultModel.currentSelection(),
    cwd,
  })
  host1.ctx.emit('enterprise-identity/signed-in', profile as never)
  expect(expectValue(await window1.modelCatalog()).default).toBeNull()

  const sU1 = expectValue(await window1.create({ cwd })).sessionId
  expectValue(await window1.selectModel(request({
    sessionId: sU1,
    provider: 'deepseek-official',
    model: 'deepseek-reasoner',
    reasoningEffort: ReasoningEffortId('high'),
  })))
  await expect.poll(() => readPersistedUserSelection('usr_u1'))
    .toEqual({ provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high' })

  profile = undefined
  host1.ctx.emit('enterprise-identity/signed-out', 'user')
  expect(host1.ctx.agentDefaultModel.currentSelection()).toBeUndefined()
  expect(expectValue(await window1.modelCatalog()).default).toBeNull()
  expect((await readUserSelectionFile()).byUser['usr_u1']).toEqual({
    provider: 'deepseek-official',
    model: 'deepseek-reasoner',
    reasoningEffort: 'high',
  })

  profile = { userId: 'usr_u2' }
  host1.ctx.emit('enterprise-identity/signed-in', profile as never)
  expect(expectValue(await window1.modelCatalog()).default).toBeNull()
  const sU2 = expectValue(await window1.create({ cwd })).sessionId
  expectValue(await window1.selectModel(request({
    sessionId: sU2,
    provider: 'deepseek-official',
    model: 'deepseek-chat',
  })))
  await expect.poll(() => readPersistedUserSelection('usr_u2'))
    .toEqual({ provider: 'deepseek-official', model: 'deepseek-chat' })

  profile = undefined
  host1.ctx.emit('enterprise-identity/signed-out', 'user')
  await host1.ctx.fiber.dispose()

  const host2 = await createEnterpriseSessionHost(() => profile)
  const window2 = await createSessionTestRemote(host2.ctx, {
    defaultModelSelection: () => host2.ctx.agentDefaultModel.currentSelection(),
    cwd,
  })

  profile = { userId: 'usr_u1' }
  host2.ctx.emit('enterprise-identity/signed-in', profile as never)
  expect(expectValue(await window2.modelCatalog()).default).toEqual({
    provider: 'deepseek-official',
    model: 'deepseek-reasoner',
    reasoningEffort: 'high',
  })
  const restartedU1 = expectValue(await window2.create({ cwd }))
  expect(host2.ctx.agents.get(restartedU1.sessionId)!.model.current()).toEqual({
    provider: 'deepseek-official',
    model: 'deepseek-reasoner',
    reasoningEffort: 'high',
  })

  profile = undefined
  host2.ctx.emit('enterprise-identity/signed-out', 'user')
  profile = { userId: 'usr_u2' }
  host2.ctx.emit('enterprise-identity/signed-in', profile as never)
  expect(expectValue(await window2.modelCatalog()).default).toEqual({
    provider: 'deepseek-official',
    model: 'deepseek-chat',
  })
  const restartedU2 = expectValue(await window2.create({ cwd }))
  expect(host2.ctx.agents.get(restartedU2.sessionId)!.model.current()).toEqual({
    provider: 'deepseek-official',
    model: 'deepseek-chat',
  })
})

it('model-access-T9: keeps active session selection on save failure and logs redacted failure without blocking', async () => {
  const secretUserId = 'usr_t9_secret_user'
  const profile: { userId: string } = { userId: secretUserId }
  const host1 = await createEnterpriseSessionHost(
    () => profile,
    { provider: 'deepseek-official', model: 'deepseek-chat' },
  )
  const warnings: string[] = []
  const warnSpy = vi.spyOn(host1.ctx.logger, 'warn').mockImplementation((...args) => {
    warnings.push(args.map(String).join(' '))
  })
  onTestFinished(() => { warnSpy.mockRestore() })

  await writeFile(join(testDshHome, 'user-state'), 'blocker', 'utf8')

  const window1 = await createSessionTestRemote(host1.ctx, {
    defaultModelSelection: () => host1.ctx.agentDefaultModel.currentSelection(),
    cwd: testDshHome,
  })
  host1.ctx.emit('enterprise-identity/signed-in', profile as never)

  const selected = expectValue(await window1.selectModel(request({
    sessionId: host1.sessionId,
    provider: 'deepseek-official',
    model: 'deepseek-reasoner',
    reasoningEffort: ReasoningEffortId('high'),
  })))
  expect(selected).toEqual({
    selected: {
      provider: 'deepseek-official',
      model: 'deepseek-reasoner',
      reasoningEffort: 'high',
    },
  })
  expect(host1.agent.model.current()).toEqual({
    provider: 'deepseek-official',
    model: 'deepseek-reasoner',
    reasoningEffort: 'high',
  })

  await expect.poll(() => warnings.some(line => line.includes('model.selection.save_failed'))).toBe(true)
  const saveFailedLog = warnings.find(line => line.includes('model.selection.save_failed'))!
  expect(saveFailedLog).toContain('provider=deepseek-official')
  expect(saveFailedLog).toContain('model=deepseek-reasoner')
  expect(saveFailedLog).toContain('code=')
  expect(warnings.every(line => !line.includes(secretUserId) && !line.includes(testDshHome))).toBe(true)

  await host1.ctx.fiber.dispose()

  const host2 = await createEnterpriseSessionHost(() => profile)
  const window2 = await createSessionTestRemote(host2.ctx, {
    defaultModelSelection: () => host2.ctx.agentDefaultModel.currentSelection(),
    cwd: testDshHome,
  })
  host2.ctx.emit('enterprise-identity/signed-in', profile as never)
  expect(host2.ctx.agentDefaultModel.currentSelection()).toBeUndefined()
  expect(expectValue(await window2.modelCatalog()).default).toBeNull()
})

it('model-access-T10: deduplicates consecutive identical selectModel writes while preserving recovery', async () => {
  const profile = { userId: 'usr_t10' }
  const host1 = await createEnterpriseSessionHost(() => profile)
  const window1 = await createSessionTestRemote(host1.ctx, {
    defaultModelSelection: () => host1.ctx.agentDefaultModel.currentSelection(),
    cwd: testDshHome,
  })
  host1.ctx.emit('enterprise-identity/signed-in', profile as never)

  expectValue(await window1.selectModel(request({
    sessionId: host1.sessionId,
    provider: 'deepseek-official',
    model: 'deepseek-chat',
  })))
  await expect.poll(() => readPersistedUserSelection('usr_t10'))
    .toEqual({ provider: 'deepseek-official', model: 'deepseek-chat' })

  const writeSpy = vi.spyOn(UserSelectionStore.prototype, 'write')
  onTestFinished(() => { writeSpy.mockRestore() })

  const duplicateResults = await Promise.all([
    window1.selectModel(request({
      sessionId: host1.sessionId,
      provider: 'deepseek-official',
      model: 'deepseek-reasoner',
    })),
    window1.selectModel(request({
      sessionId: host1.sessionId,
      provider: 'deepseek-official',
      model: 'deepseek-reasoner',
    })),
  ])
  expect(duplicateResults.every(result => result.ok)).toBe(true)
  expectValue(await window1.selectModel(request({
    sessionId: host1.sessionId,
    provider: 'deepseek-official',
    model: 'deepseek-reasoner',
  })))
  await expect.poll(() => readPersistedUserSelection('usr_t10'))
    .toEqual({ provider: 'deepseek-official', model: 'deepseek-reasoner' })
  expect(writeSpy).toHaveBeenCalledTimes(1)

  await host1.ctx.fiber.dispose()

  const host2 = await createEnterpriseSessionHost(() => profile)
  const window2 = await createSessionTestRemote(host2.ctx, {
    defaultModelSelection: () => host2.ctx.agentDefaultModel.currentSelection(),
    cwd: testDshHome,
  })
  host2.ctx.emit('enterprise-identity/signed-in', profile as never)
  expect(expectValue(await window2.modelCatalog()).default).toEqual({
    provider: 'deepseek-official',
    model: 'deepseek-reasoner',
  })
})

it('model-access-T11: serializes concurrent selectModel calls from multiple windows without mixing fields', async () => {
  const profile = { userId: 'usr_t11' }
  const host1 = await createEnterpriseSessionHost(() => profile)
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-t11-cwd-'))
  onTestFinished(() => rm(cwd, { recursive: true, force: true }))
  const windowA = await createSessionTestRemote(host1.ctx, {
    defaultModelSelection: () => host1.ctx.agentDefaultModel.currentSelection(),
    cwd,
  })
  const windowB = await createSessionTestRemote(host1.ctx, {
    defaultModelSelection: () => host1.ctx.agentDefaultModel.currentSelection(),
    cwd,
  })
  host1.ctx.emit('enterprise-identity/signed-in', profile as never)

  const sA = expectValue(await windowA.create({ cwd })).sessionId
  const sB = expectValue(await windowB.create({ cwd })).sessionId

  let pauseFirst = true
  let interceptActive = true
  const firstEntered = Promise.withResolvers<undefined>()
  const releaseFirst = Promise.withResolvers<undefined>()
  const recordedWrites: Array<{ provider: string; model: string; reasoningEffort?: string }> = []
  let writeSpy = vi.spyOn(UserSelectionStore.prototype, 'write')
  async function interceptWrite(
    this: UserSelectionStore,
    userId: string,
    selection: ModelSelection,
  ): Promise<void> {
    recordedWrites.push({ ...selection })
    if (pauseFirst) {
      pauseFirst = false
      firstEntered.resolve(undefined)
      await releaseFirst.promise
    }
    writeSpy.mockRestore()
    const pending = this.write(userId, selection)
    if (interceptActive) {
      writeSpy = vi.spyOn(UserSelectionStore.prototype, 'write').mockImplementation(interceptWrite)
    }
    return pending
  }
  writeSpy.mockImplementation(interceptWrite)
  onTestFinished(() => {
    interceptActive = false
    releaseFirst.resolve(undefined)
    writeSpy.mockRestore()
  })

  expectValue(await windowA.selectModel(request({
    sessionId: sA,
    provider: 'deepseek-official',
    model: 'deepseek-reasoner',
    reasoningEffort: ReasoningEffortId('high'),
  })))
  await firstEntered.promise

  expectValue(await windowB.selectModel(request({
    sessionId: sB,
    provider: 'intranet-alt',
    model: 'alt-model',
  })))
  releaseFirst.resolve(undefined)

  await expect.poll(() => recordedWrites.length).toBe(2)
  expect(recordedWrites).toEqual([
    { provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high' },
    { provider: 'intranet-alt', model: 'alt-model' },
  ])
  await expect.poll(() => readPersistedUserSelection('usr_t11'))
    .toEqual({ provider: 'intranet-alt', model: 'alt-model' })

  await host1.ctx.fiber.dispose()

  const host2 = await createEnterpriseSessionHost(() => profile)
  const window2 = await createSessionTestRemote(host2.ctx, {
    defaultModelSelection: () => host2.ctx.agentDefaultModel.currentSelection(),
    cwd,
  })
  host2.ctx.emit('enterprise-identity/signed-in', profile as never)
  const recovered = expectValue(await window2.modelCatalog()).default
  expect(recovered).toEqual({ provider: 'intranet-alt', model: 'alt-model' })
  expect('reasoningEffort' in (recovered ?? {})).toBe(false)
})

class DynamicCatalogAdapter extends LlmAdapter {
  constructor(
    private readonly name: string,
    private currentModels: readonly LlmModelInfo[],
  ) {
    super()
  }

  setModels(models: readonly LlmModelInfo[]): void {
    this.currentModels = models
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: this.name }
  }

  override listModels(): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve(this.currentModels)
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    // Host model-catalog tests never stream model output.
  }
}

async function createConfigurableEnterpriseHost(options: {
  getProfile: () => { userId: string } | undefined
  getCatalogStatus?: () => 'ok' | 'cached' | 'never-fetched' | 'invalid-client-config' | 'signed-out'
  initialIntranetModels?: readonly LlmModelInfo[]
  useRealIntranetSync?: boolean
}) {
  const { configurationFixture } = await import('../../../settings/settings/tests/configuration-fixture.ts')
  const configured = await configurationFixture({ hmr: false })
  if (options.useRealIntranetSync) {
    configured.ctx.provide('enterpriseConfig', {
      authBase: 'https://auth.intra.test',
      gatewayBase: 'https://gateway.intra.test',
      clientKey: 'k-fixture',
      models: [],
    })
    configured.ctx.provide('enterpriseIdentity', {
      get profile() { return options.getProfile() },
      accessToken: async () => 'fixture-access',
      invalidateAccessToken: async () => undefined,
    } as never)
  } else {
    configured.ctx.provide('enterpriseIdentity', {
      get profile() { return options.getProfile() },
    } as never)
    configured.ctx.provide('intranetModels', {
      catalogStatus: () => options.getCatalogStatus?.() ?? 'ok',
    } as never)
  }
  const result = await harness(undefined, configured.ctx)
  onTestFinished(() => result.ctx.fiber.dispose())

  let dynamicAdapter: DynamicCatalogAdapter | undefined
  if (options.useRealIntranetSync) {
    await result.ctx.plugin(IntranetSync, {})
  } else {
    dynamicAdapter = new DynamicCatalogAdapter(
      'Intranet',
      options.initialIntranetModels ?? [
        { provider: 'intranet', id: 'A', name: 'A' },
        { provider: 'intranet', id: 'B', name: 'B' },
      ],
    )
    result.ctx.llm.registerAdapter(['intranet'], dynamicAdapter)
  }

  const projection = await result.ctx.sessionProjections.register(modelSelectionProjectionDefinition)
  const followups = new Map<SessionId, ReturnType<typeof vi.fn>>()
  result.ctx.provide('workspaceRegistry', { list: () => [], archivedSessionIds: [] } as never)
  result.ctx.agents.setFactory({
    async createAgent(ownerCtx, createOptions) {
      const session = result.ctx.sessions.create(createOptions.sessionId, {
        ...createOptions.seed === undefined ? {} : { seed: createOptions.seed },
        ...createOptions.inheritedEventCount === undefined
          ? {}
          : { inheritedEventCount: createOptions.inheritedEventCount },
        ...createOptions.meta === undefined ? {} : { meta: createOptions.meta },
      })
      const agentOptions = createOptions.agentOptions ?? {}
      const followup = vi.fn()
      followups.set(session.id, followup)
      const createdAgent: Agent = {
        id: session.id,
        options: agentOptions,
        model: new AgentModel(() => projection.stateOf(session), session, agentOptions),
        session,
        status: 'idle',
        ctx: ownerCtx,
        inbox: createInboxStub(),
        whenIdle: vi.fn(() => Promise.resolve()),
        runMaintenance: async () => { throw new Error('unexpected maintenance') },
        send: vi.fn(),
        inject: vi.fn(),
        cancel: vi.fn(),
        followup,
        steer: vi.fn(),
      } satisfies Agent
      await createOptions.setup?.(ownerCtx, createdAgent)
      await result.ctx.agents.register(createdAgent)
      return { agent: createdAgent, dispose: () => Promise.resolve() }
    },
    async resume() { throw new Error('unexpected resume') },
  })
  return { ...result, dynamicAdapter, followups }
}

it('model-access-T8: clears persisted selection on sign-in when previously selected model is missing from online catalog', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-t8-cwd-'))
  onTestFinished(() => rm(cwd, { recursive: true, force: true }))
  const profile: { userId: string } | undefined = { userId: 'usr_t8' }

  const host1 = await createConfigurableEnterpriseHost({ getProfile: () => profile })
  const window1 = await createSessionTestRemote(host1.ctx, {
    defaultModelSelection: () => host1.ctx.agentDefaultModel.currentSelection(),
    cwd,
  })
  host1.ctx.emit('enterprise-identity/signed-in', profile as never)
  const s1 = expectValue(await window1.create({ cwd })).sessionId
  expectValue(await window1.selectModel(request({
    sessionId: s1,
    provider: 'intranet',
    model: 'B',
  })))
  await expect.poll(() => readPersistedUserSelection('usr_t8'))
    .toEqual({ provider: 'intranet', model: 'B' })
  await host1.ctx.fiber.dispose()

  let host2Status: 'ok' | 'signed-out' = 'signed-out'
  const host2 = await createConfigurableEnterpriseHost({
    getProfile: () => profile,
    getCatalogStatus: () => host2Status,
    initialIntranetModels: [{ provider: 'intranet', id: 'A', name: 'A' }],
  })
  const window2 = await createSessionTestRemote(host2.ctx, {
    defaultModelSelection: () => host2.ctx.agentDefaultModel.currentSelection(),
    cwd,
  })
  host2.ctx.emit('enterprise-identity/signed-in', profile as never)
  host2Status = 'ok'
  host2.ctx.emit('llm/models-updated', 'intranet')

  const catalog = expectValue(await window2.modelCatalog())
  expect(catalog.default).toBeNull()
  expect(catalog.clearedSelection).toEqual({ provider: 'intranet', model: 'B', seq: 1 })
  expect(catalog.groups.find(group => group.id === 'intranet')?.models.map(model => model.id)).toEqual(['A'])

  const reopened = expectValue(await window2.create({ cwd }))
  expect(host2.ctx.agents.get(reopened.sessionId)?.model.current()).toBeUndefined()
  expect(await window2.prompt(promptRequest({
    sessionId: reopened.sessionId,
    mode: 'queue',
    content: [{ type: 'text', text: 'hi' }],
  }))).toMatchObject({ ok: false, error: { code: 'session/model-unavailable' } })
  await expect.poll(() => readPersistedUserSelection('usr_t8')).toBeUndefined()
})

it('model-access-T13: isolates offline-cleared active sessions across comeback and sibling sessions until reselected', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-t13-host-cwd-'))
  onTestFinished(() => rm(cwd, { recursive: true, force: true }))
  const profile = { userId: 'usr_t13_host' }

  const host1 = await createConfigurableEnterpriseHost({ getProfile: () => profile })
  const window1 = await createSessionTestRemote(host1.ctx, {
    defaultModelSelection: () => host1.ctx.agentDefaultModel.currentSelection(),
    cwd,
  })
  host1.ctx.emit('enterprise-identity/signed-in', profile as never)

  const s1 = expectValue(await window1.create({ cwd })).sessionId
  const s2 = expectValue(await window1.create({ cwd })).sessionId
  expectValue(await window1.selectModel(request({ sessionId: s2, provider: 'intranet', model: 'A' })))
  expectValue(await window1.selectModel(request({ sessionId: s1, provider: 'intranet', model: 'B' })))
  const s1Session = host1.ctx.sessions.get(s1)!
  s1Session.append('turn/start', { turn: 1 })
  s1Session.append('user/message', { id: 'u-t13' as never, role: 'user', content: [{ type: 'text', text: 'turn 1' }], source: { kind: 'user' } }, { surfaceOp: 'append' })
  s1Session.append('request/header', { header: { config: { provider: 'intranet', model: 'B' } }, reason: 'initial' })
  s1Session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

  // Model B goes offline while s1 selected B and s2 selected A.
  host1.dynamicAdapter!.setModels([{ provider: 'intranet', id: 'A', name: 'A' }])
  host1.ctx.emit('llm/models-updated', 'intranet')

  const afterOfflineCatalog = expectValue(await window1.modelCatalog())
  expect(afterOfflineCatalog.default).toBeNull()
  expect(afterOfflineCatalog.clearedSelection).toEqual({ provider: 'intranet', model: 'B', seq: 1 })

  expect(await window1.prompt(promptRequest({
    sessionId: s1,
    mode: 'queue',
    content: [{ type: 'text', text: 'use offline B' }],
  }))).toMatchObject({ ok: false, error: { code: 'session/model-unavailable' } })
  expect(host1.followups.get(s1)).not.toHaveBeenCalled()

  // Unrelated session s2 still runs normally with A.
  expectValue(await window1.prompt(promptRequest({
    sessionId: s2,
    mode: 'queue',
    content: [{ type: 'text', text: 'still uses A' }],
  })))
  expect(host1.followups.get(s2)).toHaveBeenCalledTimes(1)

  // Model B comes back online; s1 must stay blocked and fork must not inherit stale B before reselection.
  host1.dynamicAdapter!.setModels([
    { provider: 'intranet', id: 'A', name: 'A' },
    { provider: 'intranet', id: 'B', name: 'B' },
  ])
  host1.ctx.emit('llm/models-updated', 'intranet')

  expect(await window1.prompt(promptRequest({
    sessionId: s1,
    mode: 'queue',
    content: [{ type: 'text', text: 'still unconfirmed' }],
  }))).toMatchObject({ ok: false, error: { code: 'session/model-unavailable' } })
  expect(host1.followups.get(s1)).not.toHaveBeenCalled()

  const forkedFromS1 = expectValue(await window1.fork({ sessionId: s1 }))
  expect(await window1.prompt(promptRequest({
    sessionId: forkedFromS1.sessionId,
    mode: 'queue',
    content: [{ type: 'text', text: 'blocked forked prompt' }],
  }))).toMatchObject({ ok: false, error: { code: 'session/model-unavailable' } })
  expect(host1.followups.get(forkedFromS1.sessionId)).not.toHaveBeenCalled()

  // Explicit selectModel unlocks s1 and clears clearedSelection.
  expectValue(await window1.selectModel(request({ sessionId: s1, provider: 'intranet', model: 'B' })))
  expectValue(await window1.prompt(promptRequest({
    sessionId: s1,
    mode: 'queue',
    content: [{ type: 'text', text: 'confirmed B' }],
  })))
  expect(host1.followups.get(s1)).toHaveBeenCalledTimes(1)
  expect(expectValue(await window1.modelCatalog()).clearedSelection).toBeUndefined()
})

it('model-access-T16: clears persisted selection only once across concurrent offline updates in two windows', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-t16-cwd-'))
  onTestFinished(() => rm(cwd, { recursive: true, force: true }))
  const profile = { userId: 'usr_t16' }

  const host1 = await createConfigurableEnterpriseHost({ getProfile: () => profile })
  const windowA = await createSessionTestRemote(host1.ctx, {
    defaultModelSelection: () => host1.ctx.agentDefaultModel.currentSelection(),
    cwd,
  })
  const windowB = await createSessionTestRemote(host1.ctx, {
    defaultModelSelection: () => host1.ctx.agentDefaultModel.currentSelection(),
    cwd,
  })
  host1.ctx.emit('enterprise-identity/signed-in', profile as never)

  const sA = expectValue(await windowA.create({ cwd })).sessionId
  const sB = expectValue(await windowB.create({ cwd })).sessionId
  expectValue(await windowA.selectModel(request({ sessionId: sA, provider: 'intranet', model: 'B' })))
  expectValue(await windowB.selectModel(request({ sessionId: sB, provider: 'intranet', model: 'B' })))
  await expect.poll(() => readPersistedUserSelection('usr_t16'))
    .toEqual({ provider: 'intranet', model: 'B' })

  const clearSelectionSpy = vi.spyOn(host1.ctx.agentDefaultModel, 'clearSelection')
  const clearStoreSpy = vi.spyOn(UserSelectionStore.prototype, 'clear')
  const infoSpy = vi.spyOn(host1.ctx.logger, 'info')
  onTestFinished(() => {
    clearSelectionSpy.mockRestore()
    clearStoreSpy.mockRestore()
    infoSpy.mockRestore()
  })

  host1.dynamicAdapter!.setModels([{ provider: 'intranet', id: 'A', name: 'A' }])
  host1.ctx.emit('llm/models-updated', 'intranet')
  host1.ctx.emit('llm/models-updated', 'intranet')

  const [catalogA, catalogB] = await Promise.all([windowA.modelCatalog(), windowB.modelCatalog()])
  expect(expectValue(catalogA)).toMatchObject({
    default: null,
    clearedSelection: { provider: 'intranet', model: 'B', seq: 1 },
  })
  expect(expectValue(catalogB)).toMatchObject({
    default: null,
    clearedSelection: { provider: 'intranet', model: 'B', seq: 1 },
  })

  expect(clearSelectionSpy).toHaveBeenCalledTimes(1)
  expect(clearStoreSpy).toHaveBeenCalledTimes(1)
  const offlineLogs = infoSpy.mock.calls.map(args => String(args[0])).filter(line => line.includes('model.selection.cleared_offline'))
  expect(offlineLogs).toHaveLength(1)
})

it('model-access-T20: isolates session.modelCatalog across account switch and restores per-user catalog and selection on re-login', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-t20-host-cwd-'))
  onTestFinished(() => rm(cwd, { recursive: true, force: true }))
  let profile: { userId: string } | undefined

  const listing = (...ids: string[]) => Response.json({ data: ids.map(id => ({ id })) })
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
  onTestFinished(() => { fetchSpy.mockRestore() })

  const host1 = await createConfigurableEnterpriseHost({
    getProfile: () => profile,
    useRealIntranetSync: true,
  })
  const window1 = await createSessionTestRemote(host1.ctx, {
    defaultModelSelection: () => host1.ctx.agentDefaultModel.currentSelection(),
    cwd,
  })
  profile = { userId: 'usr_s47_u1' }
  fetchSpy.mockResolvedValueOnce(listing('A', 'B'))
  await host1.ctx.parallel('enterprise-identity/signed-in', profile as never)
  await expect.poll(async () => expectValue(await window1.modelCatalog()).catalogStatus).toBe('ok')
  const s1 = expectValue(await window1.create({ cwd })).sessionId
  expectValue(await window1.selectModel(request({ sessionId: s1, provider: 'intranet', model: 'B' })))
  await expect.poll(() => readPersistedUserSelection('usr_s47_u1'))
    .toEqual({ provider: 'intranet', model: 'B' })

  // U1 signs out: modelCatalog clears intranet models and default, while persisted U1 choice stays on disk.
  profile = undefined
  host1.ctx.emit('enterprise-identity/signed-out', 'user')
  const signedOutCatalog = expectValue(await window1.modelCatalog())
  expect(signedOutCatalog.catalogStatus).toBe('signed-out')
  expect(signedOutCatalog.default).toBeNull()
  expect(signedOutCatalog.clearedSelection).toBeUndefined()
  expect(signedOutCatalog.groups.find(group => group.id === 'intranet')).toBeUndefined()
  expect(await readPersistedUserSelection('usr_s47_u1')).toEqual({ provider: 'intranet', model: 'B' })

  // U2 signs in: only U2's model C is visible and U1's default B is not leaked.
  profile = { userId: 'usr_s47_u2' }
  fetchSpy.mockResolvedValueOnce(listing('C'))
  await host1.ctx.parallel('enterprise-identity/signed-in', profile as never)
  await expect.poll(async () => expectValue(await window1.modelCatalog()).catalogStatus).toBe('ok')
  const u2Catalog = expectValue(await window1.modelCatalog())
  expect(u2Catalog.default).toBeNull()
  expect(u2Catalog.clearedSelection).toBeUndefined()
  expect(u2Catalog.groups.find(group => group.id === 'intranet')?.models.map(model => model.id)).toEqual(['C'])

  // U2 signs out and U1 signs back in: U1 sees A, B once each and default B is restored automatically.
  profile = undefined
  host1.ctx.emit('enterprise-identity/signed-out', 'user')
  profile = { userId: 'usr_s47_u1' }
  fetchSpy.mockResolvedValueOnce(listing('A', 'B'))
  await host1.ctx.parallel('enterprise-identity/signed-in', profile as never)
  await expect.poll(async () => expectValue(await window1.modelCatalog()).catalogStatus).toBe('ok')

  const restoredCatalog = expectValue(await window1.modelCatalog())
  expect(restoredCatalog.groups.filter(group => group.id === 'intranet')).toHaveLength(1)
  expect(restoredCatalog.groups.find(group => group.id === 'intranet')?.models.map(model => model.id)).toEqual(['A', 'B'])
  expect(restoredCatalog.default).toEqual({ provider: 'intranet', model: 'B' })
  const reopenedU1 = expectValue(await window1.create({ cwd })).sessionId
  expectValue(await window1.prompt(promptRequest({
    sessionId: reopenedU1,
    mode: 'queue',
    content: [{ type: 'text', text: 'resumed B' }],
  })))
  expect(host1.followups.get(reopenedU1)).toHaveBeenCalledTimes(1)
})

it('app-boot-T55: initializes defaults and creates sessions without deepseek-account', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-t55-cwd-'))
  onTestFinished(() => rm(cwd, { recursive: true, force: true }))
  const profile = { userId: 'usr_t55' }

  const host1 = await createConfigurableEnterpriseHost({
    getProfile: () => profile,
    initialIntranetModels: [{ provider: 'intranet', id: 'A', name: 'A' }],
  })
  expect(host1.ctx.get('deepseekAccount')).toBeUndefined()
  const window1 = await createSessionTestRemote(host1.ctx, {
    defaultModelSelection: () => host1.ctx.agentDefaultModel.currentSelection(),
    cwd,
  })
  host1.ctx.emit('enterprise-identity/signed-in', profile as never)
  expect(await window1.initializeDefaultModel()).toEqual({ ok: true, value: undefined })
  const initialSession = expectValue(await window1.create({ cwd })).sessionId
  expect(currentSelection(host1.ctx, initialSession)).toBeUndefined()
  expect(expectValue(await window1.modelCatalog()).default).toBeNull()

  expectValue(await window1.selectModel(request({ sessionId: initialSession, provider: 'intranet', model: 'A' })))
  await expect.poll(() => readPersistedUserSelection('usr_t55')).toEqual({ provider: 'intranet', model: 'A' })
  await host1.ctx.fiber.dispose()

  const host2 = await createConfigurableEnterpriseHost({
    getProfile: () => profile,
    initialIntranetModels: [{ provider: 'intranet', id: 'A', name: 'A' }],
  })
  expect(host2.ctx.get('deepseekAccount')).toBeUndefined()
  const window2 = await createSessionTestRemote(host2.ctx, {
    defaultModelSelection: () => host2.ctx.agentDefaultModel.currentSelection(),
    cwd,
  })
  host2.ctx.emit('enterprise-identity/signed-in', profile as never)
  expect(await window2.initializeDefaultModel()).toEqual({ ok: true, value: undefined })
  expect(expectValue(await window2.modelCatalog()).default).toEqual({ provider: 'intranet', model: 'A' })
  const resumedSession = expectValue(await window2.create({ cwd })).sessionId
  expect(currentSelection(host2.ctx, resumedSession)).toEqual({ provider: 'intranet', model: 'A' })
})
