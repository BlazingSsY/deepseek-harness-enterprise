// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Context, Service } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ILayout, PanelInfo } from '@deepseek-ai/dsh-client-ui-layout/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import * as settings from '@deepseek-ai/dsh-client-ui-settings/client'
import type { InstalledPluginUpdateItem, PluginUpdateResult } from '@deepseek-ai/dsh-api-remotes/client'
import {
  allowAllAccess, bindSnapshotSelector, contextMenuHook, responsiveHooks, StaticRemoteAccess, TestRemote, themeHooks,
  usePinnedBrowserLanguages,
} from '@deepseek-ai/dsh-client-test-runtime'
import { apply, inject, NS, PANEL_ID } from '../src/client/index.ts'
import { en, zh, type PluginManagerLocaleKey } from '../src/client/locales.ts'
import { PluginManagerController } from '../src/client/manager-store.ts'
import { PluginsUpdateBadge, type PluginsUpdateBadgeFace } from '../src/client/PluginsUpdateBadge.tsx'
import { PluginsUpdateBanner } from '../src/client/PluginsUpdateBanner.tsx'
import {
  IDLE_BATCH_STATE, INITIAL_UPDATE_CHECK_DELAY_MS, PluginUpdateChecker, UPDATE_POLL_INTERVAL_MS,
  type UpdateCheckerState,
} from '../src/client/update-checker.ts'

usePinnedBrowserLanguages('zh-CN')
beforeEach(() => { localStorage.clear() })
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const ITEM_A: InstalledPluginUpdateItem = {
  packageName: 'dsh-plugin-alpha',
  title: 'Alpha 插件',
  installedVersion: '1.0.0',
  targetVersion: '1.1.0',
  indexUrl: 'https://market.example/index.json',
  registry: 'https://npm.intranet.example/',
}

const ITEM_B: InstalledPluginUpdateItem = {
  packageName: 'dsh-plugin-beta',
  title: 'Beta 插件',
  installedVersion: '2.0.0',
  targetVersion: '2.3.0',
  indexUrl: 'https://market.example/index.json',
  spec: 'git+https://git.internal/team/beta.git#0123456789abcdef0123456789abcdef01234567',
}

const ITEM_C: InstalledPluginUpdateItem = {
  packageName: 'dsh-plugin-gamma',
  title: 'Gamma 插件',
  installedVersion: '0.5.0',
  targetVersion: '0.6.0',
  indexUrl: 'https://market.example/index.json',
}

function ok<T>(value: T): { readonly ok: true; readonly value: T } {
  return { ok: true, value }
}

function updateSuccess(
  from: string,
  to: string,
  target: string,
  application: 'applied' | 'restart-required' = 'applied',
): PluginUpdateResult {
  return {
    from,
    to,
    step: 'install',
    result: { changed: true, application, stage: 'install', target, version: to },
  }
}

function updateFailure(from: string, to: string, target: string, diagnostic?: string): PluginUpdateResult {
  return {
    from,
    to,
    step: 'install',
    result: {
      changed: false,
      application: 'failed',
      stage: 'install',
      target,
      ...(diagnostic === undefined ? {} : { error: { code: 'operation-error', diagnostic } }),
    },
  }
}

function translator(dictionary: Record<PluginManagerLocaleKey, string>) {
  return ((key: PluginManagerLocaleKey, params?: Record<string, string>): string =>
    Object.entries(params ?? {}).reduce<string>(
      (text, [name, value]) => text.replaceAll(`{${name}}`, value),
      dictionary[key],
    )) as Parameters<typeof PluginsUpdateBanner>[0]['t']
}

async function createBench(options: {
  readonly withMarket?: boolean
  readonly checkInstalledUpdates?: ReturnType<typeof vi.fn>
  readonly updateBundle?: ReturnType<typeof vi.fn>
  readonly setBundleEnabled?: ReturnType<typeof vi.fn>
  readonly allows?: (action: string) => boolean
} = {}) {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(SlotRegistry).await()
  new StaticRemoteAccess(ctx, options.allows ?? (() => true))
  const locale = new LocaleRuntime(ctx)
  ctx.provide('locale', locale)
  class LocaleHolder extends Service {
    constructor(serviceCtx: Context) {
      super(serviceCtx, 'localeHolder')
    }
  }
  new LocaleHolder(ctx)
  const listBundles = vi.fn(() => Promise.resolve(ok([])))
  const updateBundle = options.updateBundle ?? vi.fn((name: string, version: string) =>
    Promise.resolve(ok(updateSuccess('1.0.0', version, name))))
  const checkInstalledUpdates = options.checkInstalledUpdates ?? vi.fn(() => Promise.resolve(ok<InstalledPluginUpdateItem[]>([])))
  const namespaces: Record<string, Record<string, unknown>> = {
    settings: { describe: vi.fn(async () => ok({ writable: true, hasDocument: true, namespaces: [] })) },
    pluginInventory: { list: vi.fn(() => Promise.resolve(ok({ entries: [], managementAvailable: true }))) },
    pluginRegistryProbe: { fastest: vi.fn(async () => ok(null)) },
    pluginManager: {
      listBundles,
      listPlugins: vi.fn(() => Promise.resolve(ok([]))),
      registries: vi.fn(() => Promise.resolve(ok({ registry: null, fallbackRegistries: [], resolved: null }))),
      readBundleDetail: vi.fn(() => Promise.resolve(ok({ status: 'none' as const }))),
      updateBundle,
      ...(options.setBundleEnabled === undefined ? {} : { setBundleEnabled: options.setBundleEnabled }),
    },
    ...(options.withMarket === false ? {} : { pluginMarket: { checkInstalledUpdates } }),
  }
  const remote = new TestRemote(ctx, namespaces)
  const panelInfo = createSnapshotStore<PanelInfo>({ activePanelId: null })
  const clientSync = createSnapshotStore({ syncing: false, failures: [] as { id: string; message: string }[] })
  ctx.provide('modules', { entries: { state: clientSync, retry: vi.fn(() => Promise.resolve()) } })
  ctx.provide('layout', {
    panelInfo,
    selectPanel: vi.fn<ILayout['selectPanel']>((activePanelId) => { panelInfo.set({ activePanelId }) }),
    beginNavigation: () => new AbortController().signal,
    toggleSidebar: vi.fn(),
    openRightbar: vi.fn(),
    closeRightbar: vi.fn(),
  })
  await ctx.plugin(settings).await()
  const slots = ctx.get('slots') as SlotRegistry
  slots.register({
    name: 'root',
    children: {
      'main': { kind: 'keyed', scope: 'root' },
      'shell.overlay': { kind: 'list', scope: 'root' },
      'sidebar.panellist': { kind: 'list', scope: 'root' },
      'sidebar.panellist.trailing': { kind: 'list', scope: 'root', inline: true },
    },
  } as never, () => null)
  return { ctx, slots, remote, listBundles, updateBundle, checkInstalledUpdates }
}

describe('PluginUpdateChecker', () => {
  it('never lists remote.pluginMarket in static inject and runs cleanly when pluginMarket is absent', async () => {
    expect(inject).not.toContain('remote.pluginMarket')
    const b = await createBench({ withMarket: false })
    await b.ctx.plugin({ inject: [...inject], apply }).await()
    expect(b.slots.entries('main')).toHaveLength(1)
    expect(b.slots.entries('sidebar.panellist.trailing')).toHaveLength(1)
    const checker = new PluginUpdateChecker(b.ctx)
    const result = await checker.checkNow({ refresh: false })
    expect(result).toEqual([])
    expect(checker.getSnapshot().updates).toEqual([])
  })

  it('delays initial check by 2s, polls every 30min with refresh=true, reacts to events, and clears timers on dispose', async () => {
    vi.useFakeTimers()
    const checkInstalledUpdates = vi.fn()
      .mockResolvedValueOnce(ok([ITEM_A]))
      .mockResolvedValueOnce(ok([ITEM_A, ITEM_B]))
      .mockResolvedValueOnce(ok([ITEM_B]))
      .mockResolvedValueOnce(ok([]))
      .mockResolvedValueOnce(ok([ITEM_C]))
    const b = await createBench({ checkInstalledUpdates })
    const checker = new PluginUpdateChecker(b.ctx)
    const dispose = checker.activate(b.ctx)

    expect(checkInstalledUpdates).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(INITIAL_UPDATE_CHECK_DELAY_MS - 1)
    expect(checkInstalledUpdates).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(checkInstalledUpdates).toHaveBeenNthCalledWith(1, { refresh: true })
    expect(checker.getSnapshot().updates).toEqual([ITEM_A])

    // 30-minute background poll asks with refresh: true.
    await vi.advanceTimersByTimeAsync(UPDATE_POLL_INTERVAL_MS)
    expect(checkInstalledUpdates).toHaveBeenNthCalledWith(2, { refresh: true })
    expect(checker.getSnapshot().updates).toEqual([ITEM_A, ITEM_B])

    // Host change events trigger immediate silent re-checks.
    b.remote.emit('plugin-manager/changed', [{ reason: 'install' }])
    await Promise.resolve()
    await Promise.resolve()
    expect(checkInstalledUpdates).toHaveBeenNthCalledWith(3, { refresh: false })
    expect(checker.getSnapshot().updates).toEqual([ITEM_B])

    b.remote.emit('plugin-market/changed', [])
    await Promise.resolve()
    await Promise.resolve()
    expect(checkInstalledUpdates).toHaveBeenNthCalledWith(4, { refresh: false })
    expect(checker.getSnapshot().updates).toEqual([])

    b.ctx.emit('connection/reset')
    await Promise.resolve()
    await Promise.resolve()
    expect(checkInstalledUpdates).toHaveBeenNthCalledWith(5, { refresh: true })
    expect(checker.getSnapshot().updates).toEqual([ITEM_C])

    // Disposing cancels timers and unsubscribes events.
    dispose()
    expect(checker.getSnapshot().updates).toEqual([])
    b.remote.emit('plugin-manager/changed', [{ reason: 'bundle' }])
    await vi.advanceTimersByTimeAsync(UPDATE_POLL_INTERVAL_MS * 2)
    expect(checkInstalledUpdates).toHaveBeenCalledTimes(5)
  })

  it('silently swallows network errors and remote failures without throwing', async () => {
    const checkInstalledUpdates = vi.fn()
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockResolvedValueOnce({ ok: false, error: { code: 'gateway/internal', message: 'offline' } })
    const b = await createBench({ checkInstalledUpdates })
    const checker = new PluginUpdateChecker(b.ctx)

    await expect(checker.checkNow({ refresh: false })).resolves.toEqual([])
    expect(checker.getSnapshot()).toMatchObject({ updates: [], checking: false })

    await expect(checker.checkNow({ refresh: true })).resolves.toEqual([])
    expect(checker.getSnapshot()).toMatchObject({ updates: [], checking: false })
  })

  it('keeps dismissal sticky for the same update signature and resets automatically when versions change', async () => {
    const checkInstalledUpdates = vi.fn()
      .mockResolvedValueOnce(ok([ITEM_A]))
      .mockResolvedValueOnce(ok([ITEM_A]))
      .mockResolvedValueOnce(ok([{ ...ITEM_A, targetVersion: '1.2.0' }]))
    const b = await createBench({ checkInstalledUpdates })
    const checker = new PluginUpdateChecker(b.ctx)

    await checker.checkNow()
    expect(checker.getSnapshot().dismissed).toBe(false)

    checker.dismiss()
    expect(checker.getSnapshot().dismissed).toBe(true)

    // Same packageName@targetVersion set stays dismissed.
    await checker.checkNow()
    expect(checker.getSnapshot().dismissed).toBe(true)

    // New targetVersion changes signature -> banner reappears automatically.
    await checker.checkNow()
    expect(checker.getSnapshot().dismissed).toBe(false)
    expect(checker.getSnapshot().updates[0]?.targetVersion).toBe('1.2.0')
  })

  it('runs sequential updateAll, ignores concurrent clicks, continues past single-package failure, and clears updates when all succeed', async () => {
    const order: string[] = []
    const first = Promise.withResolvers<ReturnType<typeof ok<PluginUpdateResult>>>()
    const second = Promise.withResolvers<ReturnType<typeof ok<PluginUpdateResult>>>()
    const updateBundle = vi.fn((name: string, version: string, opts: unknown) => {
      order.push(`${name}@${version}:${JSON.stringify(opts)}`)
      if (name === ITEM_A.packageName) return first.promise
      if (name === ITEM_B.packageName) return second.promise
      return Promise.resolve(ok(updateSuccess('0.5.0', version, name)))
    })
    const checkInstalledUpdates = vi.fn()
      .mockResolvedValueOnce(ok([ITEM_A, ITEM_B, ITEM_C]))
      .mockResolvedValueOnce(ok([ITEM_B]))
      .mockResolvedValueOnce(ok([]))
    const onBatchComplete = vi.fn(async () => {})
    const b = await createBench({ checkInstalledUpdates, updateBundle })
    const checker = new PluginUpdateChecker(b.ctx, { onBatchComplete })

    await checker.checkNow()
    const run = checker.updateAll()
    // Repeated trigger while running is ignored.
    const duplicate = checker.updateAll()
    expect(checker.getSnapshot().batch).toMatchObject({
      running: true,
      total: 3,
      completed: 0,
      current: ITEM_A,
    })
    // Strict sequential execution: second package has not started yet.
    expect(order).toEqual([`dsh-plugin-alpha@1.1.0:${JSON.stringify({ registry: ITEM_A.registry })}`])

    first.resolve(ok(updateSuccess('1.0.0', '1.1.0', ITEM_A.packageName)))
    await vi.waitFor(() => { expect(order).toHaveLength(2) })
    expect(order[1]).toBe(`dsh-plugin-beta@2.3.0:${JSON.stringify({ spec: ITEM_B.spec })}`)
    expect(checker.getSnapshot().batch).toMatchObject({ running: true, completed: 1, current: ITEM_B })

    // Second package fails -> must not abort third package.
    second.resolve(ok(updateFailure('2.0.0', '2.3.0', ITEM_B.packageName, 'registry timeout')))
    await Promise.all([run, duplicate])

    expect(order).toHaveLength(3)
    expect(order[2]).toBe('dsh-plugin-gamma@0.6.0:{}')
    expect(onBatchComplete).toHaveBeenCalledTimes(1)
    expect(checker.getSnapshot().batch).toMatchObject({
      running: false,
      finished: true,
      total: 3,
      completed: 3,
      succeeded: [ITEM_A.packageName, ITEM_C.packageName],
      failed: [{
        packageName: ITEM_B.packageName,
        title: ITEM_B.title,
        targetVersion: ITEM_B.targetVersion,
        message: 'registry timeout',
      }],
    })
    expect(checker.getSnapshot().updates).toEqual([ITEM_B])

    // Retry remaining item and succeed -> updates clear to [] automatically.
    updateBundle.mockImplementationOnce((name: string, version: string) =>
      Promise.resolve(ok(updateSuccess('2.0.0', version, name))))
    await checker.updateAll()
    expect(checker.getSnapshot().updates).toEqual([])
    expect(checker.getSnapshot().batch).toMatchObject({
      running: false,
      finished: true,
      succeeded: [ITEM_B.packageName],
      failed: [],
      restartRequiredCount: 0,
    })
  })

  it('aborts updateAll mid-run when generation changes on deactivation and never overwrites reset state', async () => {
    const first = Promise.withResolvers<ReturnType<typeof ok<PluginUpdateResult>>>()
    const updateBundle = vi.fn((name: string, version: string) => {
      if (name === ITEM_A.packageName) return first.promise
      return Promise.resolve(ok(updateSuccess('2.0.0', version, name)))
    })
    const checkInstalledUpdates = vi.fn().mockResolvedValue(ok([ITEM_A, ITEM_B]))
    const onBatchComplete = vi.fn(async () => {})
    const b = await createBench({ checkInstalledUpdates, updateBundle })
    const checker = new PluginUpdateChecker(b.ctx, { onBatchComplete })
    const dispose = checker.activate(b.ctx)

    await checker.checkNow()
    const run = checker.updateAll()
    expect(updateBundle).toHaveBeenCalledTimes(1)
    expect(checker.getSnapshot().batch.running).toBe(true)

    // Deactivation increments generation and resets state while first update is in flight.
    dispose()
    expect(checker.getSnapshot().batch).toEqual(IDLE_BATCH_STATE)
    expect(checker.getSnapshot().updates).toEqual([])

    first.resolve(ok(updateSuccess('1.0.0', '1.1.0', ITEM_A.packageName)))
    await run

    expect(updateBundle).toHaveBeenCalledTimes(1)
    expect(onBatchComplete).not.toHaveBeenCalled()
    expect(checker.getSnapshot().batch).toEqual(IDLE_BATCH_STATE)
    expect(checker.getSnapshot().updates).toEqual([])
  })

  it('enforces cross-path mutual exclusion between updateAll and single-package writes', async () => {
    let externalBusy = true
    const updateBundle = vi.fn((name: string, version: string) =>
      Promise.resolve(ok(updateSuccess('1.0.0', version, name))))
    const checkInstalledUpdates = vi.fn().mockResolvedValue(ok([ITEM_A]))
    const setBundleEnabled = vi.fn(() => Promise.resolve(ok({ changed: true, application: 'applied' as const })))
    const b = await createBench({ checkInstalledUpdates, updateBundle, setBundleEnabled })
    const checker = new PluginUpdateChecker(b.ctx, { isExternalBusy: () => externalBusy })
    const controller = new PluginManagerController(b.ctx)
    controller.setExternalBusyGuard(() => checker.getSnapshot().batch.running)

    await checker.checkNow()
    await checker.updateAll()
    expect(updateBundle).not.toHaveBeenCalled()
    expect(checker.getSnapshot().batch.running).toBe(false)

    // Allow batch to start and verify controller single-package writes are blocked while running.
    externalBusy = false
    const pending = Promise.withResolvers<ReturnType<typeof ok<PluginUpdateResult>>>()
    updateBundle.mockImplementationOnce(() => pending.promise)
    const run = checker.updateAll()
    expect(checker.getSnapshot().batch.running).toBe(true)

    const face = controller.inject(
      createSnapshotStore({ items: [], bundles: new Set(), rows: new Set(), sections: [] }),
      createSnapshotStore([]),
      text => (typeof text === 'string' ? text : ''),
    )
    face.setEnabled(ITEM_A.packageName, false)
    face.uninstall(ITEM_A.packageName)
    face.openInstall()
    expect(setBundleEnabled).not.toHaveBeenCalled()
    expect(controller.getSnapshot().confirm).toBeNull()
    expect(controller.getSnapshot().install.open).toBe(false)

    pending.resolve(ok(updateSuccess('1.0.0', '1.1.0', ITEM_A.packageName)))
    await run
    controller.dispose()
  })

  it('tracks restartRequiredCount for no-HMR restart-required updates and leaves empty failure messages undefined', async () => {
    const updateBundle = vi.fn()
      .mockResolvedValueOnce(ok(updateSuccess('1.0.0', '1.1.0', ITEM_A.packageName, 'restart-required')))
      .mockResolvedValueOnce(ok(updateFailure('2.0.0', '2.3.0', ITEM_B.packageName)))
    const checkInstalledUpdates = vi.fn()
      .mockResolvedValueOnce(ok([ITEM_A, ITEM_B]))
      .mockResolvedValueOnce(ok([ITEM_B]))
    const b = await createBench({ checkInstalledUpdates, updateBundle })
    const checker = new PluginUpdateChecker(b.ctx)

    await checker.checkNow()
    await checker.updateAll()
    expect(checker.getSnapshot().batch).toMatchObject({
      running: false,
      finished: true,
      succeeded: [ITEM_A.packageName],
      restartRequiredCount: 1,
      failed: [{
        packageName: ITEM_B.packageName,
        title: ITEM_B.title,
        targetVersion: ITEM_B.targetVersion,
      }],
    })
    expect(checker.getSnapshot().batch.failed[0]?.message).toBeUndefined()
  })

  it('closes batch.finished cleanly when new updates arrive, when failed items are fixed individually, or on dismiss', async () => {
    const updateBundle = vi.fn((name: string, version: string) => {
      if (name === ITEM_A.packageName) return Promise.resolve(ok(updateSuccess('1.0.0', version, name)))
      return Promise.resolve(ok(updateFailure('1.0.0', version, name, 'failed')))
    })
    const checkInstalledUpdates = vi.fn()
      .mockResolvedValueOnce(ok([ITEM_A, ITEM_B, ITEM_C]))
      .mockResolvedValueOnce(ok([ITEM_B, ITEM_C]))
      .mockResolvedValueOnce(ok([ITEM_C]))
      .mockResolvedValueOnce(ok([]))
      .mockResolvedValueOnce(ok([ITEM_A]))
    const b = await createBench({ checkInstalledUpdates, updateBundle })
    const checker = new PluginUpdateChecker(b.ctx)

    await checker.checkNow()
    await checker.updateAll()
    expect(checker.getSnapshot().batch.finished).toBe(true)
    expect(checker.getSnapshot().batch.failed.map(item => item.packageName)).toEqual([ITEM_B.packageName, ITEM_C.packageName])

    // Single-package fix resolves ITEM_B -> ITEM_B is pruned from failed list, ITEM_C stays.
    await checker.checkNow()
    expect(checker.getSnapshot().batch.finished).toBe(true)
    expect(checker.getSnapshot().batch.failed.map(item => item.packageName)).toEqual([ITEM_C.packageName])

    // Fixing the last remaining failed item resets batch to idle once updates drop to 0.
    await checker.checkNow()
    expect(checker.getSnapshot().batch).toEqual(IDLE_BATCH_STATE)
    expect(checker.getSnapshot().updates).toEqual([])

    // Run a clean all-succeeded batch, then verify a newly discovered version resets batch.finished.
    updateBundle.mockImplementation((name: string, version: string) =>
      Promise.resolve(ok(updateSuccess('1.0.0', version, name))))
    checkInstalledUpdates
      .mockResolvedValueOnce(ok([]))
      .mockResolvedValueOnce(ok([ITEM_C]))
    await checker.checkNow()
    await checker.updateAll()
    expect(checker.getSnapshot().batch.finished).toBe(true)
    expect(checker.getSnapshot().batch.failed).toEqual([])

    // A later check finding ITEM_C resets the old completed banner so the new update banner appears.
    await checker.checkNow()
    expect(checker.getSnapshot().batch).toEqual(IDLE_BATCH_STATE)
    expect(checker.getSnapshot().updates).toEqual([ITEM_C])
    expect(checker.getSnapshot().dismissed).toBe(false)

    // Dismissing a finished partial-failure banner must NOT mute pending updates.
    updateBundle.mockImplementationOnce((name: string, version: string) =>
      Promise.resolve(ok(updateFailure('0.5.0', version, name, 'boom'))))
    checkInstalledUpdates.mockResolvedValueOnce(ok([ITEM_C]))
    await checker.updateAll()
    expect(checker.getSnapshot().batch.finished).toBe(true)
    checker.dismiss()
    expect(checker.getSnapshot().batch).toEqual(IDLE_BATCH_STATE)
    expect(checker.getSnapshot().dismissed).toBe(false)
    expect(checker.getSnapshot().updates).toEqual([ITEM_C])

    // Dismissing the plain available-updates banner records the signature and mutes it.
    checker.dismiss()
    expect(checker.getSnapshot().dismissed).toBe(true)
  })

  it('preserves existing updates and dismissed state across transient RPC failures', async () => {
    const checkInstalledUpdates = vi.fn()
      .mockResolvedValueOnce(ok([ITEM_A]))
      .mockResolvedValueOnce({ ok: false, error: { code: 'gateway/internal', message: 'temporary outage' } })
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce(ok([ITEM_A]))
    const b = await createBench({ checkInstalledUpdates })
    const checker = new PluginUpdateChecker(b.ctx)

    await checker.checkNow()
    checker.dismiss()
    expect(checker.getSnapshot()).toMatchObject({ updates: [ITEM_A], dismissed: true, checking: false })

    // Non-ok RemoteResult keeps updates & dismissed intact.
    await checker.checkNow({ refresh: true })
    expect(checker.getSnapshot()).toMatchObject({ updates: [ITEM_A], dismissed: true, checking: false })

    // Thrown RPC error keeps updates & dismissed intact.
    await checker.checkNow({ refresh: true })
    expect(checker.getSnapshot()).toMatchObject({ updates: [ITEM_A], dismissed: true, checking: false })

    // Recovery with the same candidate set remains dismissed.
    await checker.checkNow({ refresh: true })
    expect(checker.getSnapshot()).toMatchObject({ updates: [ITEM_A], dismissed: true, checking: false })
  })

  it('keeps batch.running locked through onBatchComplete and settle check, then commits final state atomically', async () => {
    const completeGate = Promise.withResolvers<undefined>()
    const settleGate = Promise.withResolvers<ReturnType<typeof ok<InstalledPluginUpdateItem[]>>>()
    const onBatchComplete = vi.fn(() => completeGate.promise)
    const updateBundle = vi.fn((name: string, version: string) => {
      if (name === ITEM_A.packageName) return Promise.resolve(ok(updateSuccess('1.0.0', version, name)))
      return Promise.resolve(ok(updateFailure('2.0.0', version, name, 'registry timeout')))
    })
    const checkInstalledUpdates = vi.fn()
      .mockResolvedValueOnce(ok([ITEM_A, ITEM_B]))
      .mockImplementationOnce(() => settleGate.promise)
      .mockResolvedValueOnce(ok([]))
    const b = await createBench({ checkInstalledUpdates, updateBundle })
    const checker = new PluginUpdateChecker(b.ctx, { onBatchComplete })
    const observed: UpdateCheckerState[] = []
    const unsubscribe = checker.state.subscribe(() => { observed.push(checker.getSnapshot()) })

    await checker.checkNow()
    const run = checker.updateAll()
    await vi.waitFor(() => { expect(onBatchComplete).toHaveBeenCalledTimes(1) })

    // Loop finished for both packages, yet batch lock remains active during onBatchComplete.
    expect(updateBundle).toHaveBeenCalledTimes(2)
    expect(checker.getSnapshot().batch).toMatchObject({ running: true, finished: false, total: 2, completed: 2 })

    // Re-entrant updateAll and concurrent checkNow are ignored while settling.
    await checker.updateAll()
    await checker.checkNow({ refresh: true })
    expect(updateBundle).toHaveBeenCalledTimes(2)
    expect(checkInstalledUpdates).toHaveBeenCalledTimes(1)

    // Release onBatchComplete and hold the settle RPC: lock must still hold.
    completeGate.resolve(undefined)
    await vi.waitFor(() => { expect(checkInstalledUpdates).toHaveBeenCalledTimes(2) })
    expect(checkInstalledUpdates).toHaveBeenNthCalledWith(2, { refresh: false })
    expect(checker.getSnapshot().batch).toMatchObject({ running: true, finished: false, total: 2, completed: 2 })
    await checker.updateAll()
    await checker.checkNow({ refresh: true })
    expect(updateBundle).toHaveBeenCalledTimes(2)
    expect(checkInstalledUpdates).toHaveBeenCalledTimes(2)

    // Release settle RPC: batch.finished and reconciled updates commit in one snapshot.
    settleGate.resolve(ok([ITEM_B]))
    await run
    unsubscribe()

    expect(observed.some(snap => snap.batch.finished && snap.updates.some(u => u.packageName === ITEM_A.packageName))).toBe(false)
    expect(checker.getSnapshot()).toMatchObject({
      updates: [ITEM_B],
      checking: false,
      dismissed: false,
      batch: {
        running: false,
        finished: true,
        total: 2,
        completed: 2,
        succeeded: [ITEM_A.packageName],
        failed: [{ packageName: ITEM_B.packageName, title: ITEM_B.title, targetVersion: ITEM_B.targetVersion }],
      },
    })

    // Retrying only updates the failed package and never resends ITEM_A.
    updateBundle.mockImplementationOnce((name: string, version: string) =>
      Promise.resolve(ok(updateSuccess('2.0.0', version, name))))
    await checker.updateAll()
    expect(updateBundle).toHaveBeenCalledTimes(3)
    expect(updateBundle.mock.calls[2]?.[0]).toBe(ITEM_B.packageName)
    expect(checker.getSnapshot().updates).toEqual([])
  })

  it('prunes succeeded packages from updates when the settle check throws or returns non-ok', async () => {
    const updateBundle = vi.fn((name: string, version: string) => {
      if (name === ITEM_A.packageName) return Promise.resolve(ok(updateSuccess('1.0.0', version, name)))
      return Promise.resolve(ok(updateFailure('2.0.0', version, name, 'failed')))
    })
    const checkInstalledUpdates = vi.fn()
      .mockResolvedValueOnce(ok([ITEM_A, ITEM_B]))
      .mockRejectedValueOnce(new Error('settle failed'))
      .mockResolvedValueOnce({ ok: false, error: { code: 'gateway/internal', message: 'offline' } })
    const b = await createBench({ checkInstalledUpdates, updateBundle })
    const checker = new PluginUpdateChecker(b.ctx)

    await checker.checkNow()
    await checker.updateAll()
    expect(checker.getSnapshot().batch).toMatchObject({ running: false, finished: true, succeeded: [ITEM_A.packageName] })
    expect(checker.getSnapshot().updates).toEqual([ITEM_B])

    // Retrying after a thrown settle check sends only ITEM_B, and non-ok settle keeps ITEM_B listed.
    await checker.updateAll()
    expect(updateBundle).toHaveBeenCalledTimes(3)
    expect(updateBundle.mock.calls[2]?.[0]).toBe(ITEM_B.packageName)
    expect(checker.getSnapshot().updates).toEqual([ITEM_B])
  })

  it('ignores stale in-flight checkNow results that resolve after updateAll settles and unblocks subsequent checks', async () => {
    const staleCheck = Promise.withResolvers<ReturnType<typeof ok<InstalledPluginUpdateItem[]>>>()
    const checkInstalledUpdates = vi.fn()
      .mockResolvedValueOnce(ok([ITEM_A]))
      .mockImplementationOnce(() => staleCheck.promise)
      .mockResolvedValueOnce(ok([]))
      .mockResolvedValueOnce(ok([ITEM_B]))
    const updateBundle = vi.fn().mockResolvedValueOnce(
      ok(updateSuccess('1.0.0', '1.1.0', ITEM_A.packageName, 'restart-required')),
    )
    const b = await createBench({ checkInstalledUpdates, updateBundle })
    const checker = new PluginUpdateChecker(b.ctx)

    await checker.checkNow()
    expect(checker.getSnapshot().updates).toEqual([ITEM_A])

    // Hold a refresh check in flight while updateAll starts and settles atomically.
    const slowCheck = checker.checkNow({ refresh: true })
    await vi.waitFor(() => { expect(checkInstalledUpdates).toHaveBeenCalledTimes(2) })
    expect(checker.getSnapshot().checking).toBe(true)

    await checker.updateAll()
    expect(checkInstalledUpdates).toHaveBeenNthCalledWith(3, { refresh: false })
    expect(checker.getSnapshot()).toMatchObject({
      updates: [],
      checking: false,
      dismissed: false,
      batch: {
        running: false,
        finished: true,
        total: 1,
        completed: 1,
        succeeded: [ITEM_A.packageName],
        failed: [],
        restartRequiredCount: 1,
      },
    })

    // Resolving the stale pre-batch check must not roll back updates or finished batch state.
    staleCheck.resolve(ok([ITEM_A]))
    await expect(slowCheck).resolves.toEqual([])
    expect(checker.getSnapshot()).toMatchObject({
      updates: [],
      checking: false,
      dismissed: false,
      batch: {
        running: false,
        finished: true,
        total: 1,
        completed: 1,
        succeeded: [ITEM_A.packageName],
        failed: [],
        restartRequiredCount: 1,
      },
    })

    // A follow-up checkNow must not be blocked by the discarded inFlight run and receives ITEM_B.
    const fresh = await checker.checkNow({ refresh: true })
    expect(checkInstalledUpdates).toHaveBeenNthCalledWith(4, { refresh: true })
    expect(fresh).toEqual([ITEM_B])
    expect(checker.getSnapshot().updates).toEqual([ITEM_B])
    expect(checker.getSnapshot().checking).toBe(false)
  })
})

describe('PluginsUpdateBadge & sidebar.panellist.trailing registration', () => {
  it('registers a pure-HTML span badge (zero SVG) on sidebar.panellist.trailing and hides when count is 0', async () => {
    const checkInstalledUpdates = vi.fn().mockResolvedValue(ok([ITEM_A, ITEM_B]))
    const b = await createBench({ checkInstalledUpdates })
    await b.ctx.plugin({ inject: [...inject], apply }).await()

    const trailing = b.slots.entries('sidebar.panellist.trailing')[0]
    expect(trailing).toBeDefined()
    expect(trailing?.component).toBe(PluginsUpdateBadge)
    expect(trailing?.options).toMatchObject({ id: PANEL_ID })
    expect(trailing?.locale).toBe(NS)

    const store = createSnapshotStore<UpdateCheckerState>({
      updates: [],
      checking: false,
      dismissed: false,
      batch: IDLE_BATCH_STATE,
    })
    const unread = () => { throw new Error('Badge must not read unrelated hooks') }
    const badgeFace: PluginsUpdateBadgeFace = { hooks: { updateChecker: store } }
    const renderBadge = (wide: boolean) => render(
      <PluginsUpdateBadge
        wide={wide}
        active={false}
        t={translator(zh)}
        useUpdateChecker={bindSnapshotSelector(badgeFace.hooks.updateChecker)}
        usePanelInfo={unread}
        useSessions={unread}
        useSessionStatus={unread}
        useSessionRetainInfo={unread}
        useWorkspaces={unread}
        useContextMenu={contextMenuHook()}
        useResource={unread}
        {...allowAllAccess}
        {...responsiveHooks()}
        {...themeHooks()}
      />,
    )

    const empty = renderBadge(true)
    expect(empty.queryByTestId('plugins-update-badge')).toBeNull()
    expect(empty.container.querySelectorAll('svg')).toHaveLength(0)
    empty.unmount()

    act(() => {
      store.set({ ...store.getSnapshot(), updates: [ITEM_A, ITEM_B] })
    })
    const wideView = renderBadge(true)
    const pill = wideView.getByTestId('plugins-update-badge')
    expect(pill.tagName).toBe('SPAN')
    expect(pill.textContent).toBe('2')
    expect(pill.getAttribute('data-update-count')).toBe('2')
    expect(pill.getAttribute('aria-label')).toBe('插件（有 2 个可用更新）')
    expect(wideView.container.querySelectorAll('svg')).toHaveLength(0)
    wideView.unmount()

    // >99 caps display to 99+ while preserving exact data-update-count, and compact rail uses pure span as well.
    const many = Array.from({ length: 120 }, (_, i) => ({ ...ITEM_A, packageName: `dsh-p-${String(i)}` }))
    act(() => {
      store.set({ ...store.getSnapshot(), updates: many })
    })
    const compactView = renderBadge(false)
    const compactPill = compactView.getByTestId('plugins-update-badge')
    expect(compactPill.tagName).toBe('SPAN')
    expect(compactPill.textContent).toBe('99+')
    expect(compactPill.getAttribute('data-update-count')).toBe('120')
    expect(compactView.container.querySelectorAll('svg')).toHaveLength(0)
  })
})

describe('PluginsUpdateBanner', () => {
  it('renders available updates, running progress, partial failure details, and completion state with required testids', () => {
    const onUpdateAll = vi.fn()
    const onDismiss = vi.fn()
    const t = translator(zh)

    const { rerender } = render(
      <PluginsUpdateBanner
        state={{
          updates: [ITEM_A, ITEM_B],
          checking: false,
          dismissed: false,
          batch: IDLE_BATCH_STATE,
        }}
        t={t}
        onUpdateAll={onUpdateAll}
        onDismiss={onDismiss}
      />,
    )
    const banner = screen.getByTestId('plugins-update-banner')
    expect(banner.getAttribute('role')).toBe('status')
    expect(banner.textContent).toContain('检测到 2 个已安装插件有新版本可用')
    expect(banner.textContent).toContain('Alpha 插件 (v1.0.0 → v1.1.0)')
    expect(banner.textContent).toContain('Beta 插件 (v2.0.0 → v2.3.0)')

    fireEvent.click(screen.getByTestId('plugins-update-all-button'))
    expect(onUpdateAll).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId('plugins-update-banner-dismiss'))
    expect(onDismiss).toHaveBeenCalledTimes(1)

    // External single-package write disables the update-all button.
    rerender(
      <PluginsUpdateBanner
        state={{
          updates: [ITEM_A, ITEM_B],
          checking: false,
          dismissed: false,
          batch: IDLE_BATCH_STATE,
        }}
        t={t}
        externalBusy
        onUpdateAll={onUpdateAll}
        onDismiss={onDismiss}
      />,
    )
    expect(screen.getByTestId('plugins-update-all-button').hasAttribute('disabled')).toBe(true)

    // Running state disables actions and displays real-time per-package progress.
    rerender(
      <PluginsUpdateBanner
        state={{
          updates: [ITEM_A, ITEM_B],
          checking: false,
          dismissed: false,
          batch: {
            running: true,
            total: 2,
            completed: 0,
            current: ITEM_A,
            succeeded: [],
            failed: [],
            restartRequiredCount: 0,
            finished: false,
          },
        }}
        t={t}
        onUpdateAll={onUpdateAll}
        onDismiss={onDismiss}
      />,
    )
    expect(screen.getByTestId('plugins-update-banner').textContent).toContain('正在更新 (1/2)：Alpha 插件 → v1.1.0…')
    expect(screen.getByTestId('plugins-update-all-button').hasAttribute('disabled')).toBe(true)
    expect(screen.getByTestId('plugins-update-banner-dismiss').hasAttribute('disabled')).toBe(true)

    // Completed with restartRequiredCount > 0 shows restart guidance.
    rerender(
      <PluginsUpdateBanner
        state={{
          updates: [],
          checking: false,
          dismissed: false,
          batch: {
            running: false,
            total: 2,
            completed: 2,
            succeeded: [ITEM_A.packageName, ITEM_B.packageName],
            failed: [],
            restartRequiredCount: 1,
            finished: true,
          },
        }}
        t={t}
        onUpdateAll={onUpdateAll}
        onDismiss={onDismiss}
      />,
    )
    expect(screen.getByTestId('plugins-update-banner').textContent).toContain('已更新全部 2 个插件，重启后生效')

    // Partial failure lists diagnostic details, uses i18n fallback when message is omitted, and offers retry.
    rerender(
      <PluginsUpdateBanner
        state={{
          updates: [ITEM_B, ITEM_C],
          checking: false,
          dismissed: false,
          batch: {
            running: false,
            total: 3,
            completed: 3,
            succeeded: [ITEM_A.packageName],
            failed: [
              { packageName: ITEM_B.packageName, title: ITEM_B.title, targetVersion: ITEM_B.targetVersion, message: 'network error' },
              { packageName: ITEM_C.packageName, title: ITEM_C.title, targetVersion: ITEM_C.targetVersion },
            ],
            restartRequiredCount: 0,
            finished: true,
          },
        }}
        t={translator(en)}
        onUpdateAll={onUpdateAll}
        onDismiss={onDismiss}
      />,
    )
    expect(screen.getByTestId('plugins-update-banner').textContent).toContain('Updated 1 plugins, 2 failed')
    expect(screen.getByTestId('plugins-update-banner').textContent).toContain('network error')
    expect(screen.getByTestId('plugins-update-banner').textContent).toContain('Update failed')
    expect(screen.getByTestId('plugins-update-banner').textContent).toContain('v0.6.0')
    expect(screen.getByTestId('plugins-update-all-button').hasAttribute('disabled')).toBe(false)

    // Dismissed with no batch outcome hides the banner completely.
    rerender(
      <PluginsUpdateBanner
        state={{
          updates: [ITEM_A],
          checking: false,
          dismissed: true,
          batch: IDLE_BATCH_STATE,
        }}
        t={t}
        onUpdateAll={onUpdateAll}
        onDismiss={onDismiss}
      />,
    )
    expect(screen.queryByTestId('plugins-update-banner')).toBeNull()
  })
})
