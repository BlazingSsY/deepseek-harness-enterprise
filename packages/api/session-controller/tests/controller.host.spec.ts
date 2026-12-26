import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AgentModel, modelSelectionProjectionDefinition } from '@deepseek-ai/dsh-agent'
import { createInboxStub, createLiveSession, mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { type LlmAttemptId, createUserMessage } from '@deepseek-ai/dsh-llm'
import type TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import { SESSION_FORMAT_VERSION, type SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import SessionController from '../src/index.ts'
import type { ApiSessionAgentController } from '../src/agent.ts'
import { createSessionTestController, mountTestPersistence, testSessionPersistence } from './test-remote.ts'

const defaults = {
  defaultModelSelection: () => ({ provider: 'fixture', model: 'fixture-model' }),
  cwd: '/tmp',
}

describe('SessionController facade', () => {
  it('does not require the Tools service', () => {
    expect(SessionController.inject).not.toContain('tools')
  })

  it('keeps assistant stream observation live while list initialization awaits', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx)
    await mountAgentLoopTestHarness(ctx)
    const gateway: Partial<TypertGatewayService> = { getPendingRemoteEvents: () => [] }
    ctx.provide('typertGateway', gateway as TypertGatewayService)
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('assistant-interleave'), meta: { cwd: '/workspace' } })
    const partial: Partial<Agent> = { id: session.id, session, status: 'running', ctx }
    const agent = partial as Agent
    const entered = Promise.withResolvers<undefined>()
    const gate = Promise.withResolvers<undefined>()
    const original = ctx.sessionProjections.register.bind(ctx.sessionProjections)
    let first = true
    vi.spyOn(ctx.sessionProjections, 'register').mockImplementation(async (...args: Parameters<typeof original>) => {
      if (first && args[0].key === 'imageLimits') {
        first = false
        entered.resolve(undefined)
        await gate.promise
      }
      return original(...args)
    })
    const mounting = createSessionTestController(ctx, defaults)
    await entered.promise
    // An Agent start racing the list read must not be lost before the controller publishes.
    ctx.emit('agent/assistant-stream', {
      agent,
      frame: { type: 'start', attemptId: brandString<LlmAttemptId>('boot-attempt'), revision: 1, turn: 1, step: 1 },
    })
    gate.resolve(undefined)
    const controller = await mounting
    const frames = controller.follow({
      address: { kind: 'session', sessionId: session.id }, assistantStream: true,
    }, new AbortController().signal)[Symbol.asyncIterator]()
    await expect(frames.next()).resolves.toMatchObject({
      value: { type: 'snapshot', assistantStream: { revision: 1 } },
    })
    await frames.return?.(undefined)
  })

  it('serves passive reads, subscriptions and waits through its plain controllers', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx)
    await mountAgentLoopTestHarness(ctx)
    const gateway: Partial<TypertGatewayService> = { getPendingRemoteEvents: () => [] }
    ctx.provide('typertGateway', gateway as TypertGatewayService)
    const controller = await createSessionTestController(ctx, defaults)
    const sessionId = brandString<SessionId>('passive-facade')
    await createLiveSession(ctx, { id: sessionId, meta: { cwd: '/workspace' } })
    const address = { kind: 'session' as const, sessionId }
    const signal = new AbortController().signal

    await expect(controller.events({ address }, signal)).resolves.toMatchObject({ records: [], hasMore: false })
    const historyFrames = controller.observeEvent({ address }, signal)[Symbol.asyncIterator]()
    await expect(historyFrames.next()).resolves.toMatchObject({ value: { type: 'ready' } })
    await historyFrames.return?.(undefined)
    const projectionFrames = controller.observeProjections({ sessionId }, signal)[Symbol.asyncIterator]()
    await expect(projectionFrames.next()).resolves.toMatchObject({ value: { type: 'ready' } })
    await projectionFrames.return?.(undefined)
    await expect(controller.state({ sessionId }, signal))
      .resolves.toMatchObject({ active: false, running: false, queue: null })
    const stateFrames = controller.observeState({ sessionId }, signal)[Symbol.asyncIterator]()
    await expect(stateFrames.next()).resolves.toMatchObject({ value: { active: false } })
    await stateFrames.return?.(undefined)
    await expect(controller.wait({ sessionId, afterSeq: -1, maxMessages: 10, timeoutMs: 50 }, signal))
      .resolves.toMatchObject({ reason: 'idle' })
  })

  it('owns Host service methods and publishes Agent lifecycle projections', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx)
    await mountAgentLoopTestHarness(ctx)
    const sessionId = brandString<SessionId>('controller-session')
    const header: SessionHeader = {
      version: SESSION_FORMAT_VERSION,
      id: sessionId,
      createdAt: 1,
      cwd: '/workspace',
      isSeeded: false,
    }
    await mountTestPersistence(ctx)
    let uploadResolver: ((sessionId: SessionId) => Promise<Agent>) | undefined
    ctx.provide('fileUploads', {
      registerAgentResolver: (resolve: (sessionId: SessionId) => Promise<Agent>) => {
        uploadResolver = resolve
        return () => {}
      },
      resolve: () => undefined,
      bindPrompt: () => ({ commit: () => {}, [Symbol.dispose]: () => {} }),
      retirePrompt: () => {},
    } as never)
    const controller = await createSessionTestController(ctx, defaults)
    const status = vi.fn()
    const failure = vi.fn()
    const activity = vi.fn()
    ctx.on('api-session/status', status)
    ctx.on('api-session/error', failure)
    ctx.on('api-session/activity', activity)

    const session = await createLiveSession(ctx, { id: sessionId, meta: header })
    const agent = {
      id: sessionId,
      session,
      status: 'idle',
      ctx,
    } as Agent
    await ctx.agents.register(agent)
    const resolveUploadAgent = (id: SessionId): Promise<Agent> => {
      if (uploadResolver === undefined) throw new Error('file upload resolver was not registered')
      return uploadResolver(id)
    }
    await expect(resolveUploadAgent(sessionId)).resolves.toBe(agent)
    const activationError = new RemoteError('session/not-found', 'missing upload session', { sessionId })
    vi.spyOn(
      (controller as unknown as { agents: ApiSessionAgentController }).agents,
      'resolveAgent',
    ).mockResolvedValueOnce({ error: activationError })
    await expect(resolveUploadAgent(sessionId)).rejects.toBe(activationError)

    await expect(controller.resolveAgent(sessionId)).resolves.toEqual({ agent })
    ctx.emit('agent/status', { agent, status: 'running' })
    ctx.emit('agent/error', { agent, turn: 1, step: 0, error: new Error('fixture failure') })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'hello' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'browser prompt' }],
      source: { kind: 'user', rpcId: 'controller-rpc' as never },
    }), { surfaceOp: 'append' })
    expect(status).toHaveBeenCalledWith(sessionId, true)
    expect(failure).toHaveBeenCalledWith(sessionId, expect.stringContaining('fixture failure'))
    expect(activity).toHaveBeenCalledWith(sessionId, expect.any(Number))
    session.append('request/header', {
      header: { config: { provider: 'fixture', model: 'fixture-model' } },
      reason: 'initial',
    })
    expect(ctx.sessionProjections.getProjections(session).values.modelSelection).toEqual({
      lastUsed: { provider: 'fixture', model: 'fixture-model' }, next: { provider: 'fixture', model: 'fixture-model' },
    })
    const unowned = await createLiveSession(ctx, {
      id: brandString<SessionId>('controller-unowned'),
      meta: { cwd: '/workspace' },
    })
    unowned.append('request/header', {
      header: { config: { provider: 'fixture', model: 'other-model' } },
      reason: 'initial',
    })
    expect(ctx.sessionProjections.getProjections(unowned).values.modelSelection).toEqual({
      lastUsed: { provider: 'fixture', model: 'other-model' }, next: { provider: 'fixture', model: 'other-model' },
    })

    const abort = new AbortController()
    const iterator = controller.follow({
      address: { kind: 'session', sessionId },
    }, abort.signal)[Symbol.asyncIterator]()
    await expect(iterator.next()).resolves.toMatchObject({
      done: false,
      value: { type: 'snapshot', cursor: 2 },
    })
    abort.abort()
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined })
  })

  it.each(['success', 'domain-error', 'throw'] as const)(
    'promotes a prepared follow observation in the background: %s',
    async (outcome) => {
      const ctx = new Context()
      await ctx.plugin(SessionStore)
      await ctx.plugin(PersistedSessionDataService)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(AgentRegistry)
      const sessionId = brandString<SessionId>(`background-${outcome}`)
      const header: SessionHeader = {
        version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: 1, cwd: '/workspace', isSeeded: false,
      }
      ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
        list: () => Promise.resolve([header]),
        inspect: () => Promise.resolve({
          meta: header,
          inheritedEventCount: SessionLogOffset(0),
          events: [],
        }),
      }) as never)
      const controller = await createSessionTestController(ctx, defaults)
      const agents = (controller as unknown as { agents: ApiSessionAgentController }).agents
      const apiError = vi.fn()
      ctx.on('api-session/error', apiError)
      const logError = vi.spyOn(ctx.logger, 'error').mockImplementation(() => {})
      const live = { id: sessionId, session: { id: sessionId }, ctx, status: 'idle' } as unknown as Agent
      const resolve = vi.spyOn(agents, 'resolveObservedAgent')
      if (outcome === 'success') resolve.mockResolvedValue({ agent: live })
      else if (outcome === 'domain-error') {
        resolve.mockResolvedValue({
          error: new RemoteError('gateway/internal', 'activation unavailable', {}),
        })
      } else {
        resolve.mockRejectedValue(new Error('activation crashed'))
      }
      const abort = new AbortController()
      const iterator = controller.follow({
        address: { kind: 'session', sessionId },
        activate: true,
      }, abort.signal)[Symbol.asyncIterator]()

      await expect(iterator.next()).resolves.toMatchObject({ value: { type: 'snapshot' } })
      const waiting = iterator.next()
      await vi.waitFor(() => { expect(resolve).toHaveBeenCalledOnce() })
      if (outcome === 'domain-error') {
        await vi.waitFor(() => {
          expect(apiError).toHaveBeenCalledWith(sessionId, 'activation unavailable')
        })
      } else if (outcome === 'throw') {
        await vi.waitFor(() => {
          expect(logError).toHaveBeenCalledWith(expect.stringContaining('activation crashed'))
        })
      } else {
        expect(apiError).not.toHaveBeenCalled()
      }
      abort.abort()
      await expect(waiting).resolves.toMatchObject({ done: true })
      await ctx.fiber.dispose()
    },
  )

  it('waits for an admitted background promotion during teardown', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    const sessionId = brandString<SessionId>('background-disposal')
    const header: SessionHeader = {
      version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: 1, cwd: '/workspace', isSeeded: false,
    }
    ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
      list: () => Promise.resolve([header]),
      inspect: () => Promise.resolve({
        meta: header,
        inheritedEventCount: SessionLogOffset(0),
        events: [],
      }),
    }) as never)
    const controller = await createSessionTestController(ctx, defaults)
    const agents = (controller as unknown as { agents: ApiSessionAgentController }).agents
    const started = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    vi.spyOn(agents, 'resolveObservedAgent').mockImplementation(async () => {
      started.resolve(undefined)
      await release.promise
      return {
        agent: { id: sessionId, session: { id: sessionId }, ctx, status: 'idle' } as unknown as Agent,
      }
    })
    const iterator = controller.follow({
      address: { kind: 'session', sessionId },
      activate: true,
    }, new AbortController().signal)[Symbol.asyncIterator]()

    await expect(iterator.next()).resolves.toMatchObject({ value: { type: 'snapshot' } })
    const waiting = iterator.next()
    await started.promise
    let disposed = false
    const disposal = ctx.fiber.dispose().then(() => { disposed = true })
    await Promise.resolve()
    expect(disposed).toBe(false)

    release.resolve(undefined)
    await disposal
    await expect(waiting).resolves.toMatchObject({ done: true })
  })

  it('clears offline default models with monotonic clearedSelection seq and resets across lifecycle events (model-access-T8/T13/T16)', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx)
    await mountAgentLoopTestHarness(ctx)

    let defaultSelection: { provider: string; model: string } | undefined = { provider: 'intranet', model: 'legacy-a' }
    const clearSelection = vi.fn(() => {
      defaultSelection = undefined
      return Promise.resolve()
    })
    const saveSelection = vi.fn((next: { provider: string; model: string }) => {
      defaultSelection = { provider: next.provider, model: next.model }
      return Promise.resolve()
    })
    ctx.provide('agentDefaultModel', {
      currentSelection: () => defaultSelection,
      saveSelection,
      clearSelection,
    } as never)

    const availableModels = new Set<string>(['intranet/live-model'])
    let checkGate: Promise<void> | undefined
    const checkEntered = Promise.withResolvers<undefined>()
    vi.spyOn(ctx.llm, 'isModelInCatalog').mockImplementation(async (provider: string, model: string) => {
      if (checkGate !== undefined) {
        checkEntered.resolve(undefined)
        await checkGate
      }
      return availableModels.has(`${provider}/${model}`)
    })
    vi.spyOn(ctx.llm, 'resolveCallConfig').mockImplementation(selection => Promise.resolve(selection as never))
    vi.spyOn(ctx.llm, 'listModels').mockResolvedValue([{ provider: 'intranet', id: 'live-model', name: 'Live Model' }])
    vi.spyOn(ctx.llm, 'listProviders').mockReturnValue([{ id: 'intranet', name: 'Intranet' }])
    vi.spyOn(ctx.llm, 'resolveModelInfo').mockImplementation((provider, model) => Promise.resolve({ provider, id: model, name: model }))

    const clearedUpdates: Array<{ provider: string; model: string; seq: number } | undefined> = []
    const registeredBarriers: Array<() => Promise<void>> = []
    ctx.provide('modelController', {
      setClearedSelection: (next: { provider: string; model: string; seq: number } | undefined) => {
        clearedUpdates.push(next)
      },
      registerOfflineChecksBarrier: (barrier: () => Promise<void>) => {
        registeredBarriers.push(barrier)
        return () => {
          const idx = registeredBarriers.indexOf(barrier)
          if (idx >= 0) registeredBarriers.splice(idx, 1)
        }
      },
    } as never)

    ctx.provide('intranetModels', {
      catalogStatus: () => 'ok',
    } as never)

    const controller = await createSessionTestController(ctx, defaults)
    await controller.waitForOfflineModelChecks()
    expect(registeredBarriers).toHaveLength(1)
    expect(clearSelection).toHaveBeenCalledOnce()
    expect(clearedUpdates).toEqual([{ provider: 'intranet', model: 'legacy-a', seq: 1 }])

    // model-access-T13: manual model selection resets clearedSelection
    const sessionId = brandString<SessionId>('cleared-lifecycle')
    const session = await createLiveSession(ctx, { id: sessionId, meta: { cwd: '/workspace' } })
    const projection = await ctx.sessionProjections.register(modelSelectionProjectionDefinition)
    const options = {
      get provider() { return defaultSelection?.provider ?? 'intranet' },
      get model() { return defaultSelection?.model ?? 'live-model' },
      get reasoningEffort() { return undefined },
    }
    const agent = {
      id: sessionId,
      options,
      model: new AgentModel(() => projection.stateOf(session), session, options),
      session,
      status: 'idle',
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
    await controller.selectModel({ sessionId, provider: 'intranet', model: 'live-model' })
    expect(clearedUpdates.at(-1)).toBeUndefined()

    // model-access-T8 + T16: second offline default increments seq and barrier waits for appended checks
    defaultSelection = { provider: 'intranet', model: 'legacy-b' }
    const gate = Promise.withResolvers<undefined>()
    checkGate = gate.promise
    ctx.emit('llm/models-updated', { provider: 'intranet' } as never)
    await checkEntered.promise
    let barrierResolved = false
    const barrier = registeredBarriers[0]
    if (barrier === undefined) throw new Error('expected offline-checks barrier to be registered')
    const waitingBarrier = barrier().then(() => { barrierResolved = true })
    await Promise.resolve()
    expect(barrierResolved).toBe(false)
    // Append a concurrent second check while the first is still in flight
    ctx.emit('llm/models-updated', { provider: 'intranet' } as never)
    checkGate = undefined
    gate.resolve(undefined)
    await waitingBarrier
    expect(clearedUpdates.at(-1)).toEqual({ provider: 'intranet', model: 'legacy-b', seq: 2 })

    // model-access-T13: sign-in with same user keeps clearedSelection; switching user resets it
    const beforeSameSignIn = clearedUpdates.length
    ctx.emit('enterprise-identity/signed-in', {
      userId: 'user-a' as never, username: 'user-a', displayName: 'User A',
      employeeNo: 'user-a', company: 'DeepSeek', department: 'Engineering',
    })
    expect(clearedUpdates.at(-1)).toBeUndefined()
    const afterFirstUser = clearedUpdates.length
    expect(afterFirstUser).toBeGreaterThan(beforeSameSignIn)

    defaultSelection = { provider: 'intranet', model: 'legacy-c' }
    ctx.emit('llm/models-updated', { provider: 'intranet' } as never)
    await controller.waitForOfflineModelChecks()
    expect(clearedUpdates.at(-1)).toEqual({ provider: 'intranet', model: 'legacy-c', seq: 3 })
    const afterSeq3 = clearedUpdates.length
    ctx.emit('enterprise-identity/signed-in', {
      userId: 'user-a' as never, username: 'user-a', displayName: 'User A',
      employeeNo: 'user-a', company: 'DeepSeek', department: 'Engineering',
    })
    expect(clearedUpdates.length).toBe(afterSeq3)
    ctx.emit('enterprise-identity/signed-in', {
      userId: 'user-b' as never, username: 'user-b', displayName: 'User B',
      employeeNo: 'user-b', company: 'DeepSeek', department: 'Engineering',
    })
    expect(clearedUpdates.at(-1)).toBeUndefined()

    // model-access-T13: sign-out and dispose reset clearedSelection
    defaultSelection = { provider: 'intranet', model: 'legacy-d' }
    ctx.emit('llm/models-updated', { provider: 'intranet' } as never)
    await controller.waitForOfflineModelChecks()
    expect(clearedUpdates.at(-1)).toEqual({ provider: 'intranet', model: 'legacy-d', seq: 4 })
    ctx.emit('enterprise-identity/signed-out', 'user')
    expect(clearedUpdates.at(-1)).toBeUndefined()

    defaultSelection = { provider: 'intranet', model: 'legacy-e' }
    ctx.emit('llm/models-updated', { provider: 'intranet' } as never)
    await controller.waitForOfflineModelChecks()
    expect(clearedUpdates.at(-1)).toEqual({ provider: 'intranet', model: 'legacy-e', seq: 5 })
    await ctx.fiber.dispose()
    expect(clearedUpdates.at(-1)).toBeUndefined()
    expect(registeredBarriers).toHaveLength(0)
  })
})
