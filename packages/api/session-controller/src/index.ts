/** Session Remote owner: cold reads, explicit Agent commands, and live control state. */

import type { Agent } from '@deepseek-ai/dsh-agent'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { errorChain, type MessageSource } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-client-file-upload'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import { Remote, RemoteError, TypertRemoteService, principalOf } from '@deepseek-ai/dsh-typert-protocol'
import { canonicalClientTimeZone } from '@deepseek-ai/dsh-util-time'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type {} from '@deepseek-ai/dsh-api-remote-access'
import {
  ApiSessionAgentController,
  type ApiSessionAgentResult,
} from './agent.ts'
import { SessionCommandController, hasPromptContent } from './commands.ts'
import { resolveSessionResource } from './session-resource.ts'
import { SessionControlController } from './control.ts'
import { HistoryController } from './history/controller.ts'
import { StateController } from './state/controller.ts'
import { WebController } from './web/controller.ts'
import { ApiSessionList } from './list.ts'
import { modelAvailable } from './catalog.ts'
import type {} from '@deepseek-ai/dsh-llm-intranet-sync'
import { SessionSkillCatalog } from './skill-catalog.ts'
import { SessionMediaReferences } from './media-references.ts'
import { ArchivedSessionGate } from './archived-session-gate.ts'
import type {
  SessionAttachmentRequest,
  SessionAttachmentValue,
  SessionCancelRequest,
  SessionCancelValue,
  SessionControlFrame,
  SessionCreateRequest,
  SessionCreateValue,
  SessionFollowFrame,
  SessionFollowRequest,
  SessionForkRequest,
  SessionForkValue,
  SessionListRequest,
  SessionListValue,
  SessionEventsPage, SessionPageRequest, SessionEventFrame, SessionObserveEventRequest,
  SessionProjectionFrame, SessionStateRequest, SessionState, SessionWaitRequest, SessionWaitValue,
  SessionPromptRequest,
  SessionPromptValue,
  SessionRenameRequest,
  SessionRenameValue,
  SessionSearchRequest,
  SessionSearchValue,
  SessionSelectModelRequest,
  SessionSelectModelValue,
  SessionProjectionsRequest,
  SessionProjectionsValue,
  SessionUpdateQueueRequest,
  SessionUpdateQueueValue,
} from './types.ts'

export type * from './types.ts'
export { ApiSessionNotFound } from './agent.ts'
export { SessionSkillCatalog } from './skill-catalog.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host Session business API and Remote namespace owner. */
    sessionController: SessionController
  }
}

/** Session Controller deployment policy. */
export interface Config {
  /** Moved to the `workspace-files` plugin; a value here fails configuration loading. */
  readonly nativeOpen?: never
  /** Positive integral milliseconds of list work before yielding between complete rows. */
  readonly listWorkSliceMs?: number
}

/** Deployment policy after schema defaults have been applied. */
type ResolvedConfig = Config & { readonly listWorkSliceMs: number }

/** Host service backing the generated `ctx.remote.session` namespace. */
export class SessionController extends TypertRemoteService {
  static inject = [
    'agentDefaultModel',
    'agents',
    'attachments',
    'fileUploads',
    'llm',
    'remoteAccess',
    'sessions',
    'sessionProjections',
    'sessionQuery',
    'typert',
    'typertGateway',
    'workspaceRegistry',
  ]

  static Config: z<Config, ResolvedConfig> = z.object({
    nativeOpen: z.never().description('Moved to the workspace-files plugin configuration.'),
    listWorkSliceMs: z.natural().min(1).default(16),
  })

  private historyController!: HistoryController
  private stateController!: StateController
  private webController!: WebController

  private agents!: ApiSessionAgentController
  private commands!: SessionCommandController
  private controlState!: SessionControlController
  private listState!: ApiSessionList
  private readonly listWorkSliceMs: number
  private readonly promotions = new Set<Promise<void>>()
  private clearSeq = 0
  private lastModelController: object | undefined
  private readonly offlineClearedSessionModels = new Map<SessionId, { readonly provider: string; readonly model: string }>()
  private readonly evictingSessions = new Set<SessionId>()
  private readonly pendingDefaultSaves = new Set<Promise<void>>()
  private activeEnterpriseUserId: string | undefined
  private authEpoch = 0
  private selectionEpoch = 0
  private offlineChecks: Promise<void> = Promise.resolve()

  /**
   * @param ctx - Host context containing the Session capability assembly.
   * @param config - list-scheduling deployment policy.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx, 'sessionController', { namespace: 'session' })
    this.listWorkSliceMs = SessionController.Config(config).listWorkSliceMs
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.ctx
    ctx.typert.resources.register('session', { resolve: resolveSessionResource })
    this.agents = new ApiSessionAgentController(ctx)
    this.agents.initialize()
    this.commands = new SessionCommandController(ctx, this.agents, process.cwd(), {
      isOfflineCleared: sessionId => this.offlineClearedSessionModels.has(sessionId),
      onModelSelected: (sessionId) => {
        this.selectionEpoch += 1
        this.offlineClearedSessionModels.delete(sessionId)
        this.setModelClearedSelection(undefined)
      },
      trackDefaultSave: (task) => {
        this.pendingDefaultSaves.add(task)
        void task.finally(() => {
          this.pendingDefaultSaves.delete(task)
        })
      },
      markOfflineCleared: (sessionId, selection) => {
        this.offlineClearedSessionModels.set(sessionId, {
          provider: selection.provider,
          model: selection.model,
        })
      },
      onUnavailableModelDetected: (sessionId) => {
        if (this.ctx.get('intranetModels')?.catalogStatus() !== 'ok') return
        const current = this.ctx.agents.get(sessionId)?.model.current()
        if (current !== undefined) {
          this.offlineClearedSessionModels.set(sessionId, {
            provider: current.provider,
            model: current.model,
          })
        }
        this.scheduleOfflineModelCheck()
      },
    })
    ctx.effect(() => ctx.fileUploads.registerAgentResolver(async (sessionId) => {
      const result = await this.agents.resolveAgent(sessionId)
      if ('error' in result) throw result.error
      return result.agent
    }), 'session-controller: file-upload Agent resolver')
    this.controlState = new SessionControlController(ctx)
    // Registered before history so reverse-order teardown closes every
    // follower before waiting for already-admitted promotions.
    ctx.effect(() => async () => {
      await Promise.allSettled([...this.promotions])
    }, 'session-controller.promotions')
    // Assistant-stream observation must be live before the list read yields: an Agent's
    // opening frame arriving during that await would otherwise have no listener.
    this.historyController = new HistoryController(ctx)
    this.stateController = new StateController(ctx, this.historyController)
    this.webController = new WebController(ctx, this.historyController, (observation) => { this.promote(observation) })
    this.listState = new ApiSessionList(ctx, this.listWorkSliceMs)
    await this.commands.initialize()
    ctx.fiber.assertActive()
    await this.listState.initialize()
    ctx.fiber.assertActive()
    ctx.plugin(SessionMediaReferences)
    ctx.plugin(SessionSkillCatalog)
    // An archived Session, or a subagent descendant of one, runs no model step
    // until it is restored; what it still runs is stopped by the owners that
    // answer the Workspace registry's archive-admission events.
    ctx.plugin(ArchivedSessionGate)

    ctx.on('session/created', (session) => {
      ctx.emit('api-session/added', this.listState.summaryFor(session))
    })
    ctx.on('session/disposed', (session) => {
      this.offlineClearedSessionModels.delete(session.id)
      if (this.evictingSessions.has(session.id)) return
      ctx.emit('api-session/removed', session.id)
    })
    ctx.on('workspace/session-evict', async ({ sessionId }) => {
      await this.evictSession(sessionId)
    })
    ctx.on('agent/created', ({ agent }) => {
      if (ctx.get('intranetModels')?.catalogStatus() === 'ok' && agent.model.current() !== undefined) {
        this.scheduleOfflineModelCheck()
      }
    })
    ctx.on('llm/models-updated', () => {
      this.scheduleOfflineModelCheck()
    })
    ctx.on('enterprise-identity/signed-out', () => {
      this.authEpoch += 1
      this.selectionEpoch += 1
      this.activeEnterpriseUserId = undefined
      this.setModelClearedSelection(undefined)
      this.offlineClearedSessionModels.clear()
      this.pendingDefaultSaves.clear()
    })
    ctx.on('enterprise-identity/signed-in', (profile) => {
      if (this.activeEnterpriseUserId !== profile.userId) {
        this.authEpoch += 1
        this.selectionEpoch += 1
        this.activeEnterpriseUserId = profile.userId
        this.setModelClearedSelection(undefined)
        this.offlineClearedSessionModels.clear()
        this.pendingDefaultSaves.clear()
      }
    })
    ctx.effect(() => () => {
      this.authEpoch += 1
      this.selectionEpoch += 1
      this.setModelClearedSelection(undefined, true)
      this.lastModelController = undefined
      this.offlineClearedSessionModels.clear()
      this.pendingDefaultSaves.clear()
    }, 'session-controller: offline model state reset')
    const unregisterBarrier = this.registerOfflineChecksBarrier()
    if (unregisterBarrier !== undefined) {
      ctx.effect(() => unregisterBarrier, 'session-controller: offline-checks barrier')
    }
    if (ctx.get('intranetModels')?.catalogStatus() === 'ok') {
      this.scheduleOfflineModelCheck()
    }
    const publishAgentAvailability = ({ agent }: { agent: Agent }): undefined => {
      if (ctx.sessions.get(agent.id) === agent.session) {
        ctx.emit('api-session/added', this.listState.summaryFor(agent.session))
      }
    }
    ctx.on('agent/created', publishAgentAvailability)
    ctx.on('agent/disposed', publishAgentAvailability)
    ctx.on('agent/status', ({ agent, status }) => {
      ctx.emit('api-session/status', agent.id, status === 'running')
    })
    ctx.on('agent/error', ({ agent, error }) => {
      ctx.emit('api-session/error', agent.id, errorChain(error))
    })
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'user/message' || event.data.source.kind !== 'user') return
      ctx.emit('api-session/activity', session.id, event.time)
    })
  }

  /**
   * Release every resident Agent, Session, and derived cache for one Session
   * and its live subagent descendants, then broadcast one `api-session/removed`
   * event per released identity so connected Clients drop the rows instead of
   * reclassifying them as Ungrouped.
   * @param sessionId - Session identity being permanently deleted.
   * @returns resolution after all resident state is released and announced.
   */
  async evictSession(sessionId: SessionId): Promise<void> {
    const ids = new Set<SessionId>([sessionId])
    let added = true
    while (added) {
      added = false
      for (const session of this.ctx.sessions.list()) {
        if (ids.has(session.id)) continue
        const parent = session.header.parentSession
        if (parent !== undefined && ids.has(parent)) {
          ids.add(session.id)
          added = true
        }
      }
      for (const agent of this.ctx.agents.list()) {
        if (ids.has(agent.id)) continue
        const parent = agent.session.header.parentSession
        if (parent !== undefined && ids.has(parent)) {
          ids.add(agent.id)
          added = true
        }
      }
    }
    for (const id of ids) this.evictingSessions.add(id)
    const failures: unknown[] = []
    try {
      for (const id of ids) {
        try {
          await this.agents.evictSession(id)
        } catch (error: unknown) {
          failures.push(error)
        }
      }
      for (const id of ids) {
        if (this.ctx.sessions.get(id) === undefined && this.ctx.agents.get(id) === undefined) {
          this.offlineClearedSessionModels.delete(id)
          this.ctx.emit('api-session/removed', id)
        }
      }
    } finally {
      for (const id of ids) this.evictingSessions.delete(id)
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) {
      throw new AggregateError(failures, `session-controller: evicting session "${sessionId}" failed`)
    }
  }

  /**
   * Wait until all scheduled offline model reconciliation checks settle,
   * including checks appended concurrently while waiting.
   * @returns resolution after the offline-check queue drains.
   */
  async waitForOfflineModelChecks(): Promise<void> {
    let pending = this.offlineChecks
    while (true) {
      await pending
      if (pending === this.offlineChecks) return
      pending = this.offlineChecks
    }
  }

  private resolveModelController(allowCached = false): object | undefined {
    const current: unknown = this.ctx.get('modelController')
    if (typeof current === 'object' && current !== null) {
      this.lastModelController = current
      return current
    }
    return allowCached ? this.lastModelController : undefined
  }

  private setModelClearedSelection(
    next: { readonly provider: string; readonly model: string; readonly seq: number } | undefined,
    allowCached = false,
  ): void {
    const modelController = this.resolveModelController(allowCached)
    if (modelController === undefined) return
    const setter: unknown = Reflect.get(modelController, 'setClearedSelection')
    if (typeof setter === 'function') {
      Reflect.apply(setter, modelController, [next])
    }
  }

  private registerOfflineChecksBarrier(): (() => void) | undefined {
    const modelController = this.resolveModelController()
    if (modelController === undefined) return undefined
    const register: unknown = Reflect.get(modelController, 'registerOfflineChecksBarrier')
    if (typeof register !== 'function') return undefined
    const unregister: unknown = Reflect.apply(register, modelController, [() => this.waitForOfflineModelChecks()])
    return typeof unregister === 'function' ? () => { Reflect.apply(unregister, undefined, []) } : undefined
  }

  private scheduleOfflineModelCheck(): void {
    const task = this.offlineChecks.then(
      () => this.reconcileOfflineModels(),
      () => this.reconcileOfflineModels(),
    )
    this.offlineChecks = task.catch((error: unknown) => {
      this.ctx.logger.warn(`session-controller: offline model check failed: ${String(error)}`)
    })
  }

  private async reconcileOfflineModels(): Promise<void> {
    if (this.ctx.get('intranetModels')?.catalogStatus() !== 'ok') return
    const epoch = this.authEpoch
    const selEpoch = this.selectionEpoch

    const inFlight = [...this.pendingDefaultSaves]
    if (inFlight.length > 0) {
      await Promise.allSettled(inFlight)
      if (epoch !== this.authEpoch || this.ctx.get('intranetModels')?.catalogStatus() !== 'ok') return
    }

    const saved = this.ctx.agentDefaultModel.currentSelection()
    if (saved !== undefined && !await modelAvailable(this.ctx, saved)) {
      if (
        epoch !== this.authEpoch
        || selEpoch !== this.selectionEpoch
        || this.ctx.get('intranetModels')?.catalogStatus() !== 'ok'
      ) return
      const currentSaved = this.ctx.agentDefaultModel.currentSelection()
      if (currentSaved !== undefined
        && currentSaved.provider === saved.provider
        && currentSaved.model === saved.model) {
        await this.ctx.agentDefaultModel.clearSelection()
        if (epoch !== this.authEpoch || selEpoch !== this.selectionEpoch) return
        this.setModelClearedSelection({
          provider: saved.provider,
          model: saved.model,
          seq: ++this.clearSeq,
        })
        this.ctx.logger.info(
          `model.selection.cleared_offline provider=${saved.provider} model=${saved.model} reason=offline`,
        )
      }
    }

    for (const agent of this.ctx.agents.list()) {
      if (epoch !== this.authEpoch || this.ctx.get('intranetModels')?.catalogStatus() !== 'ok') return
      if (this.offlineClearedSessionModels.has(agent.id)) continue
      const current = agent.model.current()
      if (current === undefined) continue
      if (!await modelAvailable(this.ctx, current)) {
        if (epoch !== this.authEpoch || this.ctx.get('intranetModels')?.catalogStatus() !== 'ok') return
        this.offlineClearedSessionModels.set(agent.id, {
          provider: current.provider,
          model: current.model,
        })
      }
    }
  }

  /**
   * Request background activation through the existing Session Agent controller.
   * @param observation - owned lease disposed by the background task; callers retain their own lease separately.
   */
  private promote(observation: SessionObservation): void {
    const sessionId = observation.header.id
    const task = (async () => {
      using ownedObservation = observation
      const result = await this.agents.resolveObservedAgent(ownedObservation)
      if ('error' in result) this.ctx.emit('api-session/error', sessionId, result.error.message)
    })().catch((error: unknown) => {
      this.ctx.logger.error(`session-controller: background activation for "${sessionId}" failed: ${errorChain(error)}`)
    })
    this.promotions.add(task)
    void task.finally(() => { this.promotions.delete(task) })
  }

  /**
   * Resolve or resume one ordinary Session for another Host API domain.
   * @param sessionId - Session identity whose Agent owns the operation.
   * @returns the live Agent or the stable Session-domain failure.
   */
  resolveAgent(sessionId: SessionId): Promise<ApiSessionAgentResult> {
    return this.agents.resolveAgent(sessionId)
  }

  /**
   * Read all visible Session rows without resuming an Agent.
   * @param _request - reserved empty list request.
   * @param signal - cancellation for persistence reads and summary generation.
   * @returns visible Session summaries ordered by activity.
   */
  @Remote('list')
  async list(_request: SessionListRequest, signal: AbortSignal): Promise<SessionListValue> {
    const items = await this.listState.list(signal)
    return { items: items.filter(item => this.ctx.remoteAccess.allows({ kind: 'session', id: item.sessionId })) }
  }

  /**
   * Search visible Session content without resuming an Agent. A non-owner
   * receives only the hits whose Session `allows()` admits; `hasMore`
   * describes the bounded result before that filtering.
   * @param request - literal message-content query.
   * @param signal - cancellation for list and search reads.
   * @returns authorized bounded Session search results.
   */
  @Remote('search')
  async search(request: SessionSearchRequest, signal: AbortSignal): Promise<SessionSearchValue> {
    const result = await this.listState.search(request.query, signal)
    return { ...result, items: result.items.filter(item => this.ctx.remoteAccess.allows({ kind: 'session', id: item.sessionId })) }
  }

  /**
   * Create one ordinary Session for a new conversation, reusing the named blank Session while it is reusable.
   * @param request - optional blank Session to reuse, location, and Agent preset.
   * @returns the created or reused Session identity and its preset when configured.
   */
  @Remote('create')
  create(request: SessionCreateRequest): Promise<SessionCreateValue> {
    return this.commands.create(request)
  }

  /**
   * Select one Session-local model after explicitly resuming the Session; save the default in the background.
   * @param request - Session identity and requested model selection.
   * @returns the normalized selection installed for the Session, without waiting for default persistence.
   */
  @Remote('selectModel')
  selectModel(request: SessionSelectModelRequest): Promise<SessionSelectModelValue> {
    return this.commands.selectModel(request)
  }

  /**
   * Rename one Session after explicitly resuming it.
   * @param request - Session identity and proposed title.
   * @returns the accepted title and durable event sequence.
   */
  @Remote('rename')
  rename(request: SessionRenameRequest): Promise<SessionRenameValue> {
    return this.commands.rename(request)
  }

  /**
   * Fork one cold-readable exact event prefix into a new Session. An omitted
   * boundary selects the latest completed-turn prefix; an open cut receives
   * synthetic fork closers.
   * @param request - source Session, optional exact inclusive event boundary, migration preflight choice, and child origin.
   * @returns the new Session identity.
   */
  @Remote('fork')
  fork(request: SessionForkRequest): Promise<SessionForkValue> {
    return this.commands.fork(request)
  }

  /**
   * Admit one prompt after explicitly resuming its Session.
   * @param request - Session identity, prompt content, source metadata, and delivery mode.
   * @param signal - caller cancellation before prompt admission begins.
   * @returns acknowledgement that the Agent accepted the prompt.
   */
  @Remote('prompt')
  async prompt(request: SessionPromptRequest, signal: AbortSignal): Promise<SessionPromptValue> {
    signal.throwIfAborted()
    if (request.content.length > 0 && !hasPromptContent(request.content)) {
      throw new RemoteError('gateway/bad-request', 'prompt content must include non-whitespace text or an attachment', {})
    }
    const clientTimeZone = request.clientTimeZone === undefined
      ? undefined
      : canonicalClientTimeZone(request.clientTimeZone)
    if (request.clientTimeZone !== undefined && clientTimeZone === undefined) {
      throw new RemoteError(
        'session/invalid-time-zone',
        'clientTimeZone must be UTC or a valid IANA Area/Location name',
        { value: request.clientTimeZone },
      )
    }
    // The caller is recorded only when it is not the owner, so owner messages keep their exact source.
    const principal = principalOf(this.ctx.invocation)
    const source: MessageSource = {
      kind: request.content.length === 0 ? 'retry' : 'user',
      rpcId: request.requestId,
      ...(clientTimeZone === undefined ? {} : { clientTimeZone }),
      ...(principal === undefined ? {} : { principal }),
    }
    return this.commands.prompt(request, source)
  }

  /**
   * Read one image from the attachment store after gateway authorization.
   * @param request - image reference and gateway permission scope; Session existence is not checked.
   * @returns the durable attachment reference and base64-encoded bytes.
   */
  @Remote('attachment')
  attachment(request: SessionAttachmentRequest): Promise<SessionAttachmentValue> {
    return this.commands.attachment(request)
  }

  /**
   * Mutate one still-pending queue occurrence, resuming a cold Agent first.
   * @param request - Session, queue item, and requested mutation.
   * @returns acknowledgement that the queue mutation was applied.
   */
  @Remote('updateQueue')
  updateQueue(request: SessionUpdateQueueRequest): Promise<SessionUpdateQueueValue> {
    return this.commands.updateQueue(request)
  }

  /**
   * Cancel one active Agent turn without dropping its pending inbox.
   * @param request - Session whose active Agent turn is cancelled.
   * @returns acknowledgement that cancellation was requested.
   */
  @Remote('cancel')
  cancel(request: SessionCancelRequest): SessionCancelValue {
    return this.commands.cancel(request)
  }

  /**
   * Read one cold-safe, message-aligned Session history page.
   * @deprecated Use `events`; this entry point remains for existing Web callers.
   * @param request - durable address, optional fixed cut, backward cursor, and page budget.
   * @param signal - cancellation for persistence reads.
   * @returns one chronological page with its inclusive cursor; an omitted `throughSeq` selects the observed log end.
   */
  @Remote('page')
  page(request: SessionPageRequest, signal: AbortSignal): Promise<SessionEventsPage> {
    return this.historyController.events(request, signal)
  }

  /**
   * Read one cold-safe, message-aligned Session history page.
   * @param request - durable address, optional fixed cut, backward cursor, and page budget.
   * @param signal - cancellation for persistence reads.
   * @returns one chronological page with its inclusive cursor.
   */
  @Remote
  events(request: SessionPageRequest, signal: AbortSignal): Promise<SessionEventsPage> {
    return this.historyController.events(request, signal)
  }

  /**
   * Subscribe to Session events without reading a snapshot.
   * @param request - Session address.
   * @param signal - subscription cancellation.
   * @returns readiness and subsequent events, without a snapshot.
   */
  @Remote({ mode: 'stream' })
  observeEvent(request: SessionObserveEventRequest, signal: AbortSignal): AsyncIterable<SessionEventFrame> {
    return this.historyController.observeEvent(request, signal)
  }

  /**
   * Subscribe to Session projection changes.
   * @param request - target Session.
   * @param signal - subscription cancellation.
   * @returns readiness followed by one projection change frame per driven event.
   */
  @Remote({ mode: 'stream' })
  observeProjections(request: SessionProjectionsRequest, signal: AbortSignal): AsyncIterable<SessionProjectionFrame> {
    return this.historyController.observeProjections(request, signal)
  }

  /**
   * Read passive Session state.
   * @param request - target Session.
   * @param signal - read cancellation.
   * @returns current passive state.
   */
  @Remote
  state(request: SessionStateRequest, signal: AbortSignal): Promise<SessionState> {
    return this.stateController.state(request, signal)
  }

  /**
   * Subscribe to complete Session state replacements.
   * @param request - target Session.
   * @param signal - subscription cancellation.
   * @returns complete passive state replacements.
   */
  @Remote({ mode: 'stream' })
  observeState(request: SessionStateRequest, signal: AbortSignal): AsyncIterable<SessionState> {
    return this.stateController.observeState(request, signal)
  }

  /**
   * Wait for Session quiescence or pending input with bounded assistant output.
   * @param request - Session, wait bounds and output window.
   * @param signal - caller cancellation.
   * @returns stopping state and bounded assistant output.
   */
  @Remote
  wait(request: SessionWaitRequest, signal: AbortSignal): Promise<SessionWaitValue> {
    return this.stateController.wait(request, signal)
  }

  /**
   * Follow one Session log from its opening or resume cursor.
   * @param request - durable address and last committed sequence already held by the caller.
   * @param signal - cancellation owned by the Remote stream carrier.
   * @returns a complete opening snapshot followed by gap-free durable event
   *   frames and optional cursorless assistant-stream frames.
   */
  @Remote({ mode: 'stream' })
  follow(request: SessionFollowRequest, signal: AbortSignal): AsyncIterable<SessionFollowFrame> {
    return this.webController.follow(request, signal)
  }

  /**
   * Read exact projections, returning cached hints only when migration is required.
   * @param request - Session whose current values are required.
   * @param signal - cancellation for the Session read.
   * @returns a sequenced baseline, cached hints when migration is deferred, or null when absent.
   */
  @Remote('projections')
  projections(request: SessionProjectionsRequest, signal: AbortSignal): Promise<SessionProjectionsValue> {
    return this.historyController.projections(request, signal)
  }

  /**
   * Stream a complete live-control baseline followed by replacement frames.
   * @param signal - cancellation owned by the Remote stream carrier.
   * @returns one complete baseline followed by live replacement frames.
   */
  @Remote({ mode: 'stream' })
  async *control(signal: AbortSignal): AsyncIterable<SessionControlFrame> {
    for await (const frame of this.controlState.control(signal)) {
      switch (frame.type) {
        case 'baseline': {
          const projections = Object.fromEntries(Object.entries(frame.value.projections)
            .filter(([sessionId]) => this.ctx.remoteAccess.allows({ kind: 'session', id: sessionId as SessionId })))
          yield { type: 'baseline', value: { ...frame.value, projections } }
          break
        }
        case 'projection':
          if (this.ctx.remoteAccess.allows({ kind: 'session', id: frame.sessionId })) yield frame
          break
        /* v8 ignore next -- closed control-frame union. */
        default:
          assertNever(frame)
      }
    }
  }
}

export default SessionController
