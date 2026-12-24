import { Context, Service } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ModelCatalog, ModelSelection, SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import { RemoteError, TestRemote } from '@deepseek-ai/dsh-client-test-runtime'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { ModelCatalogDirectory } from '../src/client/catalog.ts'
import { ModelDirectory, type ModelDirectoryState } from '../src/client/directory.ts'
import { ModelDirectoryResolver } from '../src/client/service.ts'

const catalog = (model: string): ModelCatalog => ({
  default: { provider: 'fixture', model },
  routableProviders: ['fixture'],
  groups: [{ id: 'fixture', name: 'Fixture', models: [{ id: model, name: model }] }],
  failures: [],
})

function directory(models: () => Promise<unknown>): ModelCatalogDirectory {
  // The providing plugin's context, scripted down to the one method it calls.
  return new ModelCatalogDirectory({ remote: { session: { modelCatalog: models } } } as never)
}

describe('ModelCatalogDirectory', () => {
  it('shares one failing request, exposes the RPC error, and permits a retry', async () => {
    const models = vi.fn()
      .mockResolvedValueOnce({
        ok: false, error: new RemoteError('gateway/internal', 'catalog offline', {}),
      })
      .mockResolvedValueOnce({ ok: true, value: catalog('recovered') })
    const subject = directory(models)

    const first = subject.load()
    expect(subject.load()).toBe(first)
    await expect(first).rejects.toThrow('gateway/internal: catalog offline')
    expect(subject.store.getSnapshot()).toMatchObject({ status: 'error', error: 'gateway/internal: catalog offline' })
    await expect(subject.load()).resolves.toEqual(catalog('recovered'))
    expect(models).toHaveBeenCalledTimes(2)
  })

  it('does not publish a successful result from an invalidated generation', async () => {
    const first = Promise.withResolvers<unknown>()
    const second = Promise.withResolvers<unknown>()
    const models = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    const subject = directory(models)

    const stale = subject.load()
    subject.resetGeneration()
    first.resolve({ ok: true, value: catalog('stale') })
    await expect(stale).resolves.toEqual(catalog('stale'))
    expect(subject.store.getSnapshot()).toMatchObject({ value: null, status: 'loading' })
    second.resolve({ ok: true, value: catalog('fresh') })
    await vi.waitFor(() => {
      expect(subject.store.getSnapshot()).toMatchObject({ value: catalog('fresh'), status: 'ready' })
    })
  })

  it('does not publish a failure from an invalidated generation', async () => {
    const first = Promise.withResolvers<unknown>()
    const second = Promise.withResolvers<unknown>()
    const models = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    const subject = directory(models)

    const stale = subject.load()
    subject.resetGeneration()
    first.reject(new Error('stale failure'))
    await expect(stale).rejects.toThrow('stale failure')
    expect(subject.store.getSnapshot()).toMatchObject({ value: null, status: 'loading', error: null })
    second.resolve({ ok: true, value: catalog('fresh') })
    await vi.waitFor(() => {
      expect(subject.store.getSnapshot()).toMatchObject({ value: catalog('fresh'), status: 'ready' })
    })
  })

  it('contains refresh failures while retaining old data and clears it on a failed Host reset', async () => {
    const models = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: catalog('old') })
      .mockRejectedValueOnce('refresh failed')
      .mockRejectedValueOnce(new Error('reset failed'))
    const subject = directory(models)
    await subject.load()

    void subject.refresh()
    await vi.waitFor(() => {
      expect(subject.store.getSnapshot()).toEqual({
        value: catalog('old'), status: 'error', error: 'refresh failed',
      })
    })

    subject.resetGeneration()
    await vi.waitFor(() => {
      expect(subject.store.getSnapshot()).toEqual({
        value: null, status: 'error', error: 'reset failed',
      })
    })
  })
})

function enterpriseCatalog(
  modelIds: readonly string[],
  defaultModel: string | null,
  clearedSelection?: ModelCatalog['clearedSelection'],
  catalogStatus: ModelCatalog['catalogStatus'] = 'ok',
): ModelCatalog {
  return {
    default: defaultModel === null ? null : { provider: 'intranet', model: defaultModel },
    routableProviders: modelIds.length === 0 ? [] : ['intranet'],
    groups: modelIds.length === 0
      ? []
      : [{
        id: 'intranet',
        name: 'Intranet',
        models: modelIds.map(id => ({ id, name: id })),
      }],
    failures: [],
    catalogStatus,
    ...clearedSelection === undefined ? {} : { clearedSelection },
  }
}

async function createEnterpriseSessionDirectory(options: {
  initialCatalog: ModelCatalog
  initialProjectedNext: ModelSelection | null
}) {
  let currentCatalog = options.initialCatalog
  const catalogRpc = vi.fn(async () => ({ ok: true as const, value: currentCatalog }))
  const catalogDir = new ModelCatalogDirectory({ remote: { session: { modelCatalog: catalogRpc } } } as never)
  const projected = createSnapshotStore<{ kind: 'ready'; next: ModelSelection | null }>({
    kind: 'ready',
    next: options.initialProjectedNext,
  })
  const selectModel = vi.fn(async (req: { provider: string; model: string }) => {
    projected.set({ kind: 'ready', next: { provider: req.provider, model: req.model } })
    const { clearedSelection: _cleared, ...restCatalog } = currentCatalog
    currentCatalog = {
      ...restCatalog,
      default: { provider: req.provider, model: req.model },
    }
    return { ok: true as const, value: { selected: { provider: req.provider, model: req.model } } }
  })
  const dir = new ModelDirectory(
    { selectModel },
    'sess-enterprise' as SessionId,
    () => true,
    catalogDir,
    projected,
    () => false,
  )
  await dir.load()
  return {
    catalogDir,
    dir,
    projected,
    selectModel,
    catalogRpc,
    setCatalog(next: ModelCatalog) {
      currentCatalog = next
    },
  }
}

describe('ModelDirectory enterprise offline model clearing', () => {
  it('model-access-T12: clears offline selection, handles null projection safely, and prompts until reselected', async () => {
    const first = await createEnterpriseSessionDirectory({
      initialCatalog: enterpriseCatalog(['A', 'B'], 'B'),
      initialProjectedNext: { provider: 'intranet', model: 'B' },
    })
    expect(first.dir.store.getSnapshot()).toMatchObject({
      current: { provider: 'intranet', model: 'B' },
      routable: true,
      unavailableNotice: null,
    })

    first.setCatalog(enterpriseCatalog(['A'], null, { provider: 'intranet', model: 'B', seq: 1 }))
    void first.catalogDir.refresh()

    await vi.waitFor(() => {
      expect(first.dir.store.getSnapshot()).toMatchObject({
        current: null,
        routable: false,
        unavailableNotice: 'B 已不可用，请重新选择模型',
      })
    })
    expect(first.dir.store.getSnapshot().current).toBeNull()

    const reselected = await first.dir.select({ provider: 'intranet', model: 'A' })
    expect(reselected).toEqual({ ok: true, value: undefined })
    expect(first.dir.store.getSnapshot()).toMatchObject({
      current: { provider: 'intranet', model: 'A' },
      routable: true,
      unavailableNotice: null,
    })

    const blankSession = await createEnterpriseSessionDirectory({
      initialCatalog: enterpriseCatalog(['A', 'B'], 'B'),
      initialProjectedNext: null,
    })
    expect(blankSession.dir.store.getSnapshot().current).toEqual({ provider: 'intranet', model: 'B' })
    blankSession.setCatalog(enterpriseCatalog(['A'], null, { provider: 'intranet', model: 'B', seq: 1 }))
    void blankSession.catalogDir.refresh()
    await vi.waitFor(() => {
      expect(blankSession.dir.store.getSnapshot()).toMatchObject({
        current: null,
        routable: false,
        unavailableNotice: 'B 已不可用，请重新选择模型',
      })
    })
  })

  it('model-access-T13: keeps selection empty when the offline model comes back before explicit reselection', async () => {
    const setup = await createEnterpriseSessionDirectory({
      initialCatalog: enterpriseCatalog(['A', 'B'], 'B'),
      initialProjectedNext: { provider: 'intranet', model: 'B' },
    })

    setup.setCatalog(enterpriseCatalog(['A'], null, { provider: 'intranet', model: 'B', seq: 1 }))
    void setup.catalogDir.refresh()
    await vi.waitFor(() => {
      expect(setup.dir.store.getSnapshot()).toMatchObject({
        current: null,
        routable: false,
        unavailableNotice: 'B 已不可用，请重新选择模型',
      })
    })

    // Model B returns while the session's durable projection still holds B and the user has not reselected.
    setup.setCatalog(enterpriseCatalog(['A', 'B'], null, { provider: 'intranet', model: 'B', seq: 1 }))
    void setup.catalogDir.refresh()
    await vi.waitFor(() => {
      expect(setup.catalogRpc).toHaveBeenCalledTimes(3)
    })
    expect(setup.dir.store.getSnapshot()).toMatchObject({
      current: null,
      routable: false,
      unavailableNotice: 'B 已不可用，请重新选择模型',
    })

    await setup.dir.select({ provider: 'intranet', model: 'B' })
    expect(setup.dir.store.getSnapshot()).toMatchObject({
      current: { provider: 'intranet', model: 'B' },
      routable: true,
      unavailableNotice: null,
    })
  })

  it('model-access-T15: prompts only once across repeated refreshes for the same outage', async () => {
    const setup = await createEnterpriseSessionDirectory({
      initialCatalog: enterpriseCatalog(['A', 'B'], 'B'),
      initialProjectedNext: { provider: 'intranet', model: 'B' },
    })

    const noticeSequence: Array<string | null> = []
    let previousNotice = setup.dir.store.getSnapshot().unavailableNotice
    setup.dir.store.subscribe(() => {
      const nextNotice = setup.dir.store.getSnapshot().unavailableNotice
      if (nextNotice !== previousNotice) {
        previousNotice = nextNotice
        noticeSequence.push(nextNotice)
      }
    })

    setup.setCatalog(enterpriseCatalog(['A'], null, { provider: 'intranet', model: 'B', seq: 1 }))
    void setup.catalogDir.refresh()
    await vi.waitFor(() => {
      expect(setup.dir.store.getSnapshot().unavailableNotice).toBe('B 已不可用，请重新选择模型')
    })

    // Manual and scheduled refreshes both observe the same cleared outage.
    void setup.catalogDir.refresh()
    await vi.waitFor(() => {
      expect(setup.catalogRpc).toHaveBeenCalledTimes(3)
    })

    expect(noticeSequence).toEqual(['B 已不可用，请重新选择模型'])
    expect(setup.selectModel).not.toHaveBeenCalled()
    expect(setup.dir.store.getSnapshot()).toMatchObject({
      current: null,
      routable: false,
      unavailableNotice: 'B 已不可用，请重新选择模型',
    })
  })
})

describe('ModelCatalogDirectory coalesced refresh and status propagation', () => {
  it('model-access-T26: coalesces manual refresh and concurrent llm/models-updated into one catalog reload without selection flicker', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    let currentCatalog = enterpriseCatalog(['A'], 'A', undefined, 'ok')
    const modelCatalog = vi.fn(async () => ({ ok: true as const, value: currentCatalog }))
    const refreshIntranetRemote = vi.fn(async () => {
      currentCatalog = enterpriseCatalog(['A', 'B'], 'A', undefined, 'ok')
      return { ok: true as const, value: { modelCount: 2 } }
    })
    const remote = new TestRemote(ctx, {
      session: { modelCatalog },
      intranetModels: { refresh: refreshIntranetRemote },
    })
    const catalogDir = new ModelCatalogDirectory(ctx)
    ctx.remote.$on('llm/models-updated', () => { void catalogDir.refresh() })
    const projected = createSnapshotStore<{ kind: 'ready'; next: ModelSelection | null }>({
      kind: 'ready',
      next: { provider: 'intranet', model: 'A' },
    })
    const dir = new ModelDirectory(
      {
        selectModel: vi.fn(async (req: { provider: string; model: string }) =>
          ({ ok: true as const, value: { selected: { provider: req.provider, model: req.model } } })),
      },
      'sess-t26' as SessionId,
      () => true,
      catalogDir,
      projected,
      () => false,
    )
    await dir.load()
    expect(modelCatalog).toHaveBeenCalledTimes(1)

    const readyTransitions: Array<{
      models: string[]
      current: ModelSelection | null
    }> = []
    const observedCurrents: Array<ModelSelection | null> = []
    dir.store.subscribe(() => {
      const snap: ModelDirectoryState = dir.store.getSnapshot()
      observedCurrents.push(snap.current)
      if (snap.status === 'ready') {
        readyTransitions.push({
          models: snap.groups.flatMap(group => group.models.map(model => model.id)),
          current: snap.current,
        })
      }
    })

    // Manual refresh result and llm/models-updated arrive in the same microtask turn.
    const manualPromise = catalogDir.refreshIntranet()
    // Calling refreshIntranet while in-flight shares the same Host RPC.
    expect(catalogDir.refreshIntranet()).toBe(manualPromise)
    queueMicrotask(() => {
      remote.emit('llm/models-updated', ['intranet'])
    })
    await manualPromise
    await vi.waitFor(() => {
      expect(dir.store.getSnapshot().status).toBe('ready')
    })

    expect(refreshIntranetRemote).toHaveBeenCalledTimes(1)
    expect(modelCatalog).toHaveBeenCalledTimes(2)
    expect(readyTransitions).toEqual([
      { models: ['A', 'B'], current: { provider: 'intranet', model: 'A' } },
    ])
    expect(observedCurrents.every(item => item?.provider === 'intranet' && item.model === 'A')).toBe(true)
  })

  it('skips a trailing catalog reload when llm/models-updated already triggered one during manual refresh', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    let currentCatalog = enterpriseCatalog(['A'], 'A', undefined, 'ok')
    let resolveCatalog!: (result: { ok: true; value: ModelCatalog }) => void
    const modelCatalog = vi.fn<() => Promise<{ ok: true; value: ModelCatalog }>>()
      .mockResolvedValueOnce({ ok: true as const, value: currentCatalog })
      .mockImplementationOnce(() => new Promise<{ ok: true; value: ModelCatalog }>((resolve) => {
        resolveCatalog = resolve
      }))
      .mockResolvedValueOnce({ ok: true as const, value: currentCatalog })
    const refreshDeferred = Promise.withResolvers<{ ok: true; value: { modelCount: number } }>()
    const remote = new TestRemote(ctx, {
      session: { modelCatalog },
      intranetModels: { refresh: vi.fn(() => refreshDeferred.promise) },
    })
    const catalogDir = new ModelCatalogDirectory(ctx)
    ctx.remote.$on('llm/models-updated', () => { void catalogDir.refresh() })
    await catalogDir.load()

    // Case 1: llm/models-updated starts a reload that is still inflight when manual refresh settles.
    const pending = catalogDir.refreshIntranet()
    currentCatalog = enterpriseCatalog(['A', 'B'], 'A', undefined, 'ok')
    remote.emit('llm/models-updated', ['intranet'])
    // A same-microtask refresh call coalesces into the active load.
    void catalogDir.refresh()
    expect(modelCatalog).toHaveBeenCalledTimes(2)
    refreshDeferred.resolve({ ok: true, value: { modelCount: 2 } })
    resolveCatalog({ ok: true, value: currentCatalog })
    await pending
    expect(modelCatalog).toHaveBeenCalledTimes(2)
    expect(catalogDir.store.getSnapshot().value).toEqual(currentCatalog)

    // Case 2: llm/models-updated starts and finishes before manual refresh settles.
    const secondDeferred = Promise.withResolvers<{ ok: true; value: { modelCount: number } }>()
    Object.assign(remote, {
      intranetModels: { refresh: vi.fn(() => secondDeferred.promise) },
    })
    const secondPending = catalogDir.refreshIntranet()
    remote.emit('llm/models-updated', ['intranet'])
    await vi.waitFor(() => {
      expect(catalogDir.store.getSnapshot().status).toBe('ready')
    })
    secondDeferred.resolve({ ok: true, value: { modelCount: 2 } })
    await secondPending
    expect(modelCatalog).toHaveBeenCalledTimes(3)
  })

  it('skips awaiting a catalog reload that finished before the manual intranet refresh resolves', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    let currentCatalog = enterpriseCatalog(['A'], 'A', undefined, 'ok')
    const modelCatalog = vi.fn(async () => ({ ok: true as const, value: currentCatalog }))
    const refreshDeferred = Promise.withResolvers<{ ok: true; value: { modelCount: number } }>()
    const refreshIntranet = vi.fn(() => refreshDeferred.promise)
    const remote = new TestRemote(ctx, {
      session: { modelCatalog },
      intranetModels: { refresh: refreshIntranet },
    })
    const catalogDir = new ModelCatalogDirectory(ctx)
    ctx.remote.$on('llm/models-updated', () => { void catalogDir.refresh() })
    await catalogDir.load()
    expect(modelCatalog).toHaveBeenCalledTimes(1)

    const pending = catalogDir.refreshIntranet()
    expect(refreshIntranet).toHaveBeenCalledTimes(1)
    currentCatalog = enterpriseCatalog(['A', 'B'], 'A', undefined, 'ok')
    remote.emit('llm/models-updated', ['intranet'])
    await vi.waitFor(() => {
      expect(catalogDir.store.getSnapshot().status).toBe('ready')
    })
    expect(modelCatalog).toHaveBeenCalledTimes(2)

    refreshDeferred.resolve({ ok: true, value: { modelCount: 2 } })
    await pending
    expect(modelCatalog).toHaveBeenCalledTimes(2)
    expect(catalogDir.store.getSnapshot().value).toEqual(currentCatalog)
  })

  it('handles manual refresh without intranetModels and propagates refresh errors while syncing catalogStatus', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    let currentCatalog = enterpriseCatalog([], null, undefined, 'never-fetched')
    const modelCatalog = vi.fn(async () => ({ ok: true as const, value: currentCatalog }))
    new TestRemote(ctx, { session: { modelCatalog } })
    const catalogDir = new ModelCatalogDirectory(ctx)
    await catalogDir.load()

    // Without intranetModels mounted, refreshIntranet still reloads the Host catalog.
    currentCatalog = enterpriseCatalog(['A'], null, undefined, 'ok')
    await catalogDir.refreshIntranet()
    expect(modelCatalog).toHaveBeenCalledTimes(2)
    expect(catalogDir.store.getSnapshot().value?.catalogStatus).toBe('ok')

    // With intranetModels failing, refreshIntranet still syncs catalogStatus and throws error code.
    const ctx2 = new Context()
    onTestFinished(() => ctx2.fiber.dispose())
    let catalog2 = enterpriseCatalog([], null, undefined, 'never-fetched')
    const modelCatalog2 = vi.fn(async () => ({ ok: true as const, value: catalog2 }))
    new TestRemote(ctx2, {
      session: { modelCatalog: modelCatalog2 },
      intranetModels: {
        refresh: vi.fn(async () => {
          catalog2 = enterpriseCatalog([], null, undefined, 'invalid-client-config')
          return {
            ok: false as const,
            error: new RemoteError('intranet/refresh-failed', 'invalid client key', { reason: 'invalid-client-config' }),
          }
        }),
      },
    })
    const catalogDir2 = new ModelCatalogDirectory(ctx2)
    await catalogDir2.load()
    await expect(catalogDir2.refreshIntranet()).rejects.toThrow('intranet/refresh-failed')
    expect(catalogDir2.store.getSnapshot().value?.catalogStatus).toBe('invalid-client-config')

    // Signed-out status is preserved through ModelDirectory.
    const signedOutDir = await createEnterpriseSessionDirectory({
      initialCatalog: enterpriseCatalog([], null, undefined, 'signed-out'),
      initialProjectedNext: null,
    })
    expect(signedOutDir.dir.store.getSnapshot().catalogStatus).toBe('signed-out')
    expect(ModelDirectoryResolver).toBeTypeOf('function')
  })

  it('coalesces same-turn refreshes onto a rejecting in-flight load', async () => {
    const deferred = Promise.withResolvers<unknown>()
    const models = vi.fn().mockReturnValueOnce(deferred.promise)
    const subject = directory(models)
    const first = subject.refresh()
    const second = subject.refresh()
    deferred.reject(new Error('offline'))
    await expect(first).resolves.toBeUndefined()
    await expect(second).resolves.toBeUndefined()
    expect(models).toHaveBeenCalledTimes(1)
  })

  it('awaits a rejecting catalog reload triggered during a manual intranet refresh', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const reload = Promise.withResolvers<unknown>()
    const modelCatalog = vi.fn()
      .mockResolvedValueOnce({ ok: true as const, value: enterpriseCatalog(['A'], 'A', undefined, 'ok') })
      .mockReturnValueOnce(reload.promise)
    const refreshRemote = Promise.withResolvers<{ ok: true; value: { modelCount: number } }>()
    const remote = new TestRemote(ctx, {
      session: { modelCatalog },
      intranetModels: { refresh: vi.fn(() => refreshRemote.promise) },
    })
    const catalogDir = new ModelCatalogDirectory(ctx)
    ctx.remote.$on('llm/models-updated', () => { void catalogDir.refresh() })
    await catalogDir.load()

    const pending = catalogDir.refreshIntranet()
    remote.emit('llm/models-updated', ['intranet'])
    expect(modelCatalog).toHaveBeenCalledTimes(2)
    reload.reject(new Error('offline reload'))
    refreshRemote.resolve({ ok: true, value: { modelCount: 1 } })
    await expect(pending).resolves.toBeUndefined()
    expect(catalogDir.store.getSnapshot().status).toBe('error')
  })
})

class TracedRemote extends Service {
  private readonly listeners = new Map<string, Set<(...args: never[]) => void>>()

  constructor(ctx: Context) {
    super(ctx, 'remote')
  }

  $on(event: string, listener: (...args: never[]) => void): () => void {
    const listeners = this.listeners.get(event) ?? new Set()
    this.listeners.set(event, listeners)
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
}

async function tracedCatalog(options: {
  modelCatalog: () => Promise<unknown>
  intranetModels?: { refresh: () => Promise<unknown> }
}) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  new TracedRemote(ctx)
  ctx.provide('remote.session', { modelCatalog: options.modelCatalog })
  if (options.intranetModels !== undefined) ctx.provide('remote.intranetModels', options.intranetModels)
  let catalogDir!: ModelCatalogDirectory
  const fiber = ctx.plugin({
    inject: ['remote', 'remote.session'],
    apply(scope: Context) {
      catalogDir = new ModelCatalogDirectory(scope)
    },
  })
  await fiber.await()
  return { ctx, catalogDir }
}

describe('ModelCatalogDirectory with a real Cordis dotted intranetModels service', () => {
  it('refreshes through remote.intranetModels without injecting it', async () => {
    let current = enterpriseCatalog(['A'], 'A', undefined, 'never-fetched')
    const refresh = vi.fn(async () => {
      current = enterpriseCatalog(['A', 'B'], 'A', undefined, 'ok')
      return { ok: true as const, value: { modelCount: 2 } }
    })
    const { catalogDir } = await tracedCatalog({
      modelCatalog: async () => ({ ok: true as const, value: current }),
      intranetModels: { refresh },
    })
    await catalogDir.load()
    expect(catalogDir.store.getSnapshot().value?.catalogStatus).toBe('never-fetched')

    await catalogDir.refreshIntranet()

    expect(refresh).toHaveBeenCalledTimes(1)
    expect(catalogDir.store.getSnapshot().value?.groups[0]?.models.map(model => model.id)).toEqual(['A', 'B'])
  })

  it('retains the last catalog and rejects when the gateway refresh fails', async () => {
    const current = enterpriseCatalog(['A'], 'A', undefined, 'ok')
    const refresh = vi.fn(async () => ({
      ok: false as const,
      error: new RemoteError('intranet/refresh-failed', 'gateway unreachable', {}),
    }))
    const { catalogDir } = await tracedCatalog({
      modelCatalog: async () => ({ ok: true as const, value: current }),
      intranetModels: { refresh },
    })
    await catalogDir.load()
    const previous = catalogDir.store.getSnapshot().value

    await expect(catalogDir.refreshIntranet()).rejects.toThrow('intranet/refresh-failed')

    expect(catalogDir.store.getSnapshot()).toMatchObject({ value: previous, status: 'ready' })
    expect(catalogDir.store.getSnapshot().value?.groups[0]?.models.map(model => model.id)).toEqual(['A'])
  })

  it('does not read the remote property when Cordis declares the service but get returns undefined', async () => {
    const modelCatalog = vi.fn(async () => ({
      ok: true as const,
      value: enterpriseCatalog(['A'], 'A', undefined, 'ok'),
    }))
    const ctx = {
      get: () => undefined,
      reflect: { props: { 'remote.intranetModels': { type: 'service' } } },
      remote: {
        session: { modelCatalog },
        get intranetModels(): never { throw new Error('unsafe remote read') },
      },
    } as never
    const subject = new ModelCatalogDirectory(ctx)

    await subject.refreshIntranet()

    expect(modelCatalog).toHaveBeenCalledTimes(1)
  })

  it('falls back to a plain legacy mock remote when ctx.get and ctx.reflect are absent', async () => {
    let current = enterpriseCatalog(['A'], 'A', undefined, 'ok')
    const refresh = vi.fn(async () => {
      current = enterpriseCatalog(['A', 'B'], 'A', undefined, 'ok')
      return { ok: true as const, value: { modelCount: 2 } }
    })
    const modelCatalog = vi.fn(async () => ({ ok: true as const, value: current }))
    const ctx = {
      remote: {
        session: { modelCatalog },
        intranetModels: { refresh },
      },
    } as never
    const subject = new ModelCatalogDirectory(ctx)
    await subject.load()

    await subject.refreshIntranet()

    expect(refresh).toHaveBeenCalledTimes(1)
    expect(subject.store.getSnapshot().value?.groups[0]?.models.map(model => model.id)).toEqual(['A', 'B'])
  })
})

describe('ModelDirectoryResolver connection/reset self-healing', () => {
  const flush = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0))

  async function resolverHarness(response: () => Promise<unknown>, options: { intranet?: boolean } = {}) {
    const modelCatalog = vi.fn(response)
    const refresh = vi.fn(async () => ({ ok: true as const, value: { modelCount: 1 } }))
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    if (options.intranet === false) {
      new TestRemote(ctx, { session: { modelCatalog } })
    } else {
      new TestRemote(ctx, { session: { modelCatalog }, intranetModels: { refresh } })
    }
    const resolver = new ModelDirectoryResolver(ctx)
    await flush()
    return { ctx, resolver, modelCatalog, refresh }
  }

  it.each([
    ['empty ready catalog', () => Promise.resolve({ ok: true as const, value: enterpriseCatalog([], null, undefined, 'never-fetched') })],
    ['failed catalog status', () => Promise.resolve({ ok: false as const, error: new RemoteError('gateway/internal', 'offline', {}) })],
    ['non-ok status with groups', () => Promise.resolve({ ok: true as const, value: enterpriseCatalog(['A'], 'A', undefined, 'invalid-client-config') })],
  ])('silently refreshes the intranet catalog after connection/reset for %s', async (_name, response) => {
    const { ctx, refresh } = await resolverHarness(response)

    ctx.emit('connection/reset')
    await flush()

    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('skips the silent intranet refresh when the last catalog is healthy and non-empty', async () => {
    const { ctx, refresh } = await resolverHarness(() => Promise.resolve({
      ok: true as const,
      value: enterpriseCatalog(['A'], 'A', undefined, 'ok'),
    }))

    ctx.emit('connection/reset')
    await flush()

    expect(refresh).not.toHaveBeenCalled()
  })

  it('skips the silent intranet refresh when a non-empty catalog has no catalogStatus', async () => {
    const { ctx, refresh } = await resolverHarness(() => Promise.resolve({
      ok: true as const,
      value: catalog('legacy'),
    }))

    ctx.emit('connection/reset')
    await flush()

    expect(refresh).not.toHaveBeenCalled()
  })

  it('does not issue an extra catalog RPC on connection/reset without an intranet remote', async () => {
    const { ctx, modelCatalog } = await resolverHarness(() => Promise.resolve({
      ok: true as const,
      value: enterpriseCatalog(['A'], 'A', undefined, 'ok'),
    }), { intranet: false })

    expect(modelCatalog).toHaveBeenCalledTimes(1)
    ctx.emit('connection/reset')
    await flush()

    expect(modelCatalog).toHaveBeenCalledTimes(2)
  })

  it('silently refreshes when connection/reset arrives before any catalog value was published', async () => {
    const pending = Promise.withResolvers<{ ok: true; value: ModelCatalog }>()
    const modelCatalog = vi.fn(() => pending.promise)
    const refresh = vi.fn(async () => ({ ok: true as const, value: { modelCount: 1 } }))
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    new TestRemote(ctx, { session: { modelCatalog }, intranetModels: { refresh } })
    new ModelDirectoryResolver(ctx)

    ctx.emit('connection/reset')

    expect(refresh).toHaveBeenCalledTimes(1)
    pending.resolve({ ok: true, value: enterpriseCatalog(['A'], 'A', undefined, 'ok') })
    await flush()
  })
})
