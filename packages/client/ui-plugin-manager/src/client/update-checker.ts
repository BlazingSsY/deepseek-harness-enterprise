/**
 * Silent update checker and sequential batch updater for installed plugins.
 *
 * Queries the optional `remote.pluginMarket` service without adding a static
 * dependency or showing error toasts when the market service or network is
 * unavailable. Exposes a `useSyncExternalStore`-compatible snapshot store for
 * both the sidebar trailing badge and the Plugins page top update banner.
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type {
  InstalledPluginUpdateItem, PluginUpdateResult, RemoteResult,
} from '@deepseek-ai/dsh-api-remotes/client'

/** Delay before the first silent update check after activation. */
export const INITIAL_UPDATE_CHECK_DELAY_MS = 2_000

/** Background polling interval for silent update checks (30 minutes). */
export const UPDATE_POLL_INTERVAL_MS = 30 * 60 * 1000

/** One package that failed during a sequential batch update run. */
export interface BatchUpdateFailure {
  /** npm package name that failed to update. */
  readonly packageName: string
  /** Display title of the package. */
  readonly title: string
  /** Target version that was attempted. */
  readonly targetVersion: string
  /** Diagnostic or transport error detail explaining the failure, when available. */
  readonly message?: string
}

/** Progress and outcome of a sequential "update all" run. */
export interface BatchUpdateState {
  /** Whether a batch update loop is currently executing. */
  readonly running: boolean
  /** Total number of packages snapshotted for this batch run. */
  readonly total: number
  /** Number of packages finished so far (succeeded + failed). */
  readonly completed: number
  /** Package currently being updated while `running` is true. */
  readonly current?: InstalledPluginUpdateItem
  /** Package names updated successfully in this batch run. */
  readonly succeeded: readonly string[]
  /** Packages that failed during this batch run, with optional error details. */
  readonly failed: readonly BatchUpdateFailure[]
  /** Number of successfully updated packages that require a restart to take effect. */
  readonly restartRequiredCount: number
  /** Whether a batch run has completed and its summary is ready to display. */
  readonly finished: boolean
}

/** Snapshot published by {@link PluginUpdateChecker} to UI consumers. */
export interface UpdateCheckerState {
  /** Installed profile bundles that currently have a newer compatible version. */
  readonly updates: readonly InstalledPluginUpdateItem[]
  /** Whether a silent update check is currently in flight. */
  readonly checking: boolean
  /** Whether the user dismissed the banner for the current update signature. */
  readonly dismissed: boolean
  /** Progress and outcome of the sequential batch updater. */
  readonly batch: BatchUpdateState
}

/** Slot-injected face consumed by the Plugins page banner and sidebar badge. */
export interface UpdateCheckerFace {
  /** Reactive snapshot store hook source for `useSyncExternalStore` consumers. */
  readonly hooks: { readonly updateChecker: ObservableSnapshot<UpdateCheckerState> }
  /** Dismiss the update banner until a new update signature arrives or a batch runs. */
  readonly dismissUpdates: () => void
  /** Sequentially update every currently listed installed plugin with an available update. */
  readonly updateAll: () => void
}

/** Narrow runtime shape of the optional `remote.pluginMarket` service used for silent checks. */
export interface PluginMarketUpdateService {
  /** Silently check configured market indexes for installed plugin updates. */
  readonly checkInstalledUpdates: (
    options?: { readonly refresh?: boolean },
  ) => Promise<RemoteResult<InstalledPluginUpdateItem[]>>
}

/** Optional timing and lifecycle callbacks for {@link PluginUpdateChecker}. */
export interface PluginUpdateCheckerOptions {
  /** Delay before the first silent check on activation; defaults to 2000 ms. */
  readonly initialDelayMs?: number
  /** Interval between background refresh checks; defaults to 30 minutes. */
  readonly pollIntervalMs?: number
  /** Refresh the installed plugin manager view after a batch run completes. */
  readonly onBatchComplete?: () => Promise<void>
  /** External write-operation guard returning `true` while another plugin write is in flight. */
  readonly isExternalBusy?: () => boolean
}

/** Empty batch state used initially and after dismissing a completed summary. */
export const IDLE_BATCH_STATE: BatchUpdateState = {
  running: false,
  total: 0,
  completed: 0,
  succeeded: [],
  failed: [],
  restartRequiredCount: 0,
  finished: false,
}

/** Initial reactive state before any check completes. */
export const INITIAL_UPDATE_CHECKER_STATE: UpdateCheckerState = {
  updates: [],
  checking: false,
  dismissed: false,
  batch: IDLE_BATCH_STATE,
}

/**
 * Compute a deterministic signature for a list of update items so dismissing
 * stays sticky for the same set and automatically resets when any package or
 * target version changes.
 * @param items - candidate updates.
 * @returns sorted newline-joined `packageName@targetVersion` signature.
 */
export function updatesSignature(items: readonly InstalledPluginUpdateItem[]): string {
  return [...items]
    .map(item => `${item.packageName}@${item.targetVersion}`)
    .sort((left, right) => left.localeCompare(right))
    .join('\n')
}

/** Optional runtime shape of the `pluginMarket` remote namespace used for silent checks. */
interface OptionalMarketNamespace {
  readonly checkInstalledUpdates?: PluginMarketUpdateService['checkInstalledUpdates']
}

/** Optional runtime shape of `ctx.remote` when probing the `pluginMarket` namespace. */
interface OptionalMarketRemote {
  readonly pluginMarket?: OptionalMarketNamespace
}

/** Narrow an optional market namespace object to {@link PluginMarketUpdateService}. */
function hasCheckInstalledUpdates(candidate: OptionalMarketNamespace): candidate is PluginMarketUpdateService {
  return typeof candidate.checkInstalledUpdates === 'function'
}

/** Read the optional `remote.pluginMarket` service via the typed `remote` service without unsafe casts. */
function readPluginMarketService(scope: ClientContext): PluginMarketUpdateService | undefined {
  const remote: OptionalMarketRemote | undefined = scope.get('remote')
  const candidate = remote?.pluginMarket
  if (candidate === undefined || !hasCheckInstalledUpdates(candidate)) return undefined
  return candidate
}

/** Extract an optional diagnostic detail from a failed {@link PluginUpdateResult}. */
function extractUpdateFailureDetail(result: PluginUpdateResult): string | undefined {
  const { error, packageResult } = result.result
  if (error?.diagnostic !== undefined && error.diagnostic.trim().length > 0) return error.diagnostic
  const output = packageResult?.output.trim()
  if (output !== undefined && output.length > 0) {
    const lastLine = output.split('\n').at(-1)?.trim()
    if (lastLine !== undefined && lastLine.length > 0) return lastLine
  }
  if (error?.code !== undefined && error.code.length > 0) return error.code
  return undefined
}

/** Build the update RPC options for one candidate item without nested conditionals. */
function buildUpdateBundleOptions(item: InstalledPluginUpdateItem): { readonly spec?: string; readonly registry?: string } {
  if (item.spec !== undefined) return { spec: item.spec }
  if (item.registry !== undefined) return { registry: item.registry }
  return {}
}

/**
 * Coordinates silent background update checks against the optional
 * `remote.pluginMarket` service and runs sequential "update all" batches
 * against `remote.pluginManager`.
 */
export class PluginUpdateChecker {
  /** `useSyncExternalStore`-compatible reactive state store. */
  readonly state = createSnapshotStore<UpdateCheckerState>(INITIAL_UPDATE_CHECKER_STATE)

  private readonly initialDelayMs: number
  private readonly pollIntervalMs: number
  private readonly onBatchComplete: (() => Promise<void>) | undefined
  private externalBusyGuard: (() => boolean) | undefined
  private market: PluginMarketUpdateService | undefined
  private disposed = false
  private generation = 0
  private batchRunId = 0
  private dismissedSignature: string | null = null
  private batchSettledSignature: string | null = null
  private inFlight: Promise<readonly InstalledPluginUpdateItem[]> | undefined
  private pendingCheck: { refresh: boolean } | undefined

  constructor(private readonly ctx: ClientContext, options: PluginUpdateCheckerOptions = {}) {
    this.initialDelayMs = options.initialDelayMs ?? INITIAL_UPDATE_CHECK_DELAY_MS
    this.pollIntervalMs = options.pollIntervalMs ?? UPDATE_POLL_INTERVAL_MS
    this.onBatchComplete = options.onBatchComplete
    this.externalBusyGuard = options.isExternalBusy
  }

  /**
   * Register or clear an external write-operation guard used to prevent starting
   * a batch update while a single-package write is already in flight.
   * @param guard - callback returning `true` when external plugin writes are active.
   */
  setExternalBusyGuard(guard: (() => boolean) | undefined): void {
    this.externalBusyGuard = guard
  }

  /**
   * Read the current reactive snapshot.
   * @returns current {@link UpdateCheckerState}.
   */
  getSnapshot(): UpdateCheckerState {
    return this.state.getSnapshot()
  }

  /**
   * Build the slot-injected face shared with the Plugins page and sidebar badge.
   * @returns reactive hook source and action handlers.
   */
  face(): UpdateCheckerFace {
    return {
      hooks: { updateChecker: this.state },
      dismissUpdates: () => { this.dismiss() },
      updateAll: () => { void this.updateAll() },
    }
  }

  /**
   * Activate timers and event listeners while both `pluginManager/listBundles`
   * access and the optional `remote.pluginMarket` service are present.
   * @param scope - Cordis child context where `remote.pluginMarket` is available.
   * @returns disposer that cancels timers, unsubscribes events, and clears stale state.
   */
  activate(scope: ClientContext): () => void {
    const candidate = readPluginMarketService(scope)
    if (candidate === undefined) return () => {}
    this.market = candidate
    const activeGeneration = ++this.generation
    const initialTimer = setTimeout(() => {
      if (this.generation === activeGeneration) void this.checkNow({ refresh: true })
    }, this.initialDelayMs)
    const pollTimer = setInterval(() => {
      if (this.generation === activeGeneration) void this.checkNow({ refresh: true })
    }, this.pollIntervalMs)
    const triggerFromEvent = (refresh: boolean): void => {
      if (this.generation !== activeGeneration) return
      // Avoid redundant checks mid-batch; `updateAll` refreshes cleanly on completion.
      if (this.state.getSnapshot().batch.running) return
      void this.checkNow({ refresh })
    }
    const disposers = [
      scope.remote.$on('plugin-manager/changed', () => { triggerFromEvent(false) }),
      scope.remote.$on('plugin-market/changed', () => { triggerFromEvent(false) }),
      scope.on('connection/reset', () => { triggerFromEvent(true) }),
    ]
    return () => {
      clearTimeout(initialTimer)
      clearInterval(pollTimer)
      for (const dispose of disposers) dispose()
      if (this.generation === activeGeneration) {
        this.generation += 1
        this.batchRunId += 1
        this.market = undefined
        this.inFlight = undefined
        this.pendingCheck = undefined
        this.dismissedSignature = null
        this.batchSettledSignature = null
        if (!this.disposed) this.state.set(INITIAL_UPDATE_CHECKER_STATE)
      }
    }
  }

  /**
   * Run one silent update check. Concurrent calls coalesce and queue at most
   * one follow-up check so rapid events never drop the latest state.
   * Never throws or displays error toasts.
   * @param options - pass `{ refresh: true }` to bypass cached market index documents.
   * @returns list of available updates, or `[]` when unavailable or failed.
   */
  async checkNow(options?: { readonly refresh?: boolean }): Promise<readonly InstalledPluginUpdateItem[]> {
    const refresh = options?.refresh === true
    if (this.disposed) return []
    if (this.state.getSnapshot().batch.running) return this.state.getSnapshot().updates
    if (this.inFlight !== undefined) {
      this.pendingCheck = { refresh: (this.pendingCheck?.refresh ?? false) || refresh }
      await this.inFlight
      return this.state.getSnapshot().updates
    }
    const run = this.performCheck(refresh)
    this.inFlight = run
    try {
      return await run
    } finally {
      if (this.inFlight === run) {
        this.inFlight = undefined
        const queued = this.pendingCheck
        this.pendingCheck = undefined
        if (queued !== undefined && !this.isDisposed() && !this.state.getSnapshot().batch.running) {
          void this.checkNow(queued)
        }
      }
    }
  }

  /**
   * Dismiss the top update banner.
   * - When a completed batch summary is shown, clears only the finished batch summary
   *   without muting any pending updates.
   * - When an available-updates prompt is shown, records the current update signature
   *   as dismissed until the candidate set changes.
   * Ignored while a sequential batch update is running.
   */
  dismiss(): void {
    const current = this.state.getSnapshot()
    if (this.disposed || current.batch.running) return
    if (current.batch.finished) {
      this.batchSettledSignature = null
      this.patch({ batch: IDLE_BATCH_STATE })
      return
    }
    const signature = updatesSignature(current.updates)
    this.dismissedSignature = signature.length > 0 ? signature : null
    this.patch({ dismissed: true })
  }

  /**
   * Sequentially update every currently listed installed plugin with a newer version.
   * Concurrency-guarded against both re-entry and external single-package writes.
   * Aborts cleanly if the checker is deactivated or disposed mid-run.
   * A single package failure is recorded without aborting the remaining packages.
   */
  async updateAll(): Promise<void> {
    const snapshot = this.state.getSnapshot()
    if (this.disposed || snapshot.batch.running || this.isExternallyBusy()) return
    const queue = [...snapshot.updates]
    if (queue.length === 0) return

    const runGeneration = this.generation
    const runId = ++this.batchRunId
    this.inFlight = undefined
    this.pendingCheck = undefined
    const succeeded: string[] = []
    const failed: BatchUpdateFailure[] = []
    let restartRequiredCount = 0
    this.batchSettledSignature = null

    const first = queue[0]
    this.patch({
      checking: false,
      dismissed: false,
      batch: {
        running: true,
        total: queue.length,
        completed: 0,
        ...(first === undefined ? {} : { current: first }),
        succeeded: [],
        failed: [],
        restartRequiredCount: 0,
        finished: false,
      },
    })

    for (const [index, item] of queue.entries()) {
      if (this.isStaleBatch(runGeneration, runId)) return
      this.patch({
        batch: {
          running: true,
          total: queue.length,
          completed: index,
          current: item,
          succeeded: [...succeeded],
          failed: [...failed],
          restartRequiredCount,
          finished: false,
        },
      })
      const options = buildUpdateBundleOptions(item)
      try {
        const answer = await this.ctx.remote.pluginManager.updateBundle(item.packageName, item.targetVersion, options)
        if (this.isStaleBatch(runGeneration, runId)) return
        if (!answer.ok) {
          const detail = answer.error.message.trim()
          failed.push({
            packageName: item.packageName,
            title: item.title,
            targetVersion: item.targetVersion,
            ...(detail.length > 0 ? { message: detail } : {}),
          })
        } else if (answer.value.result.application === 'failed' || answer.value.result.application === 'cancelled') {
          const detail = extractUpdateFailureDetail(answer.value)
          failed.push({
            packageName: item.packageName,
            title: item.title,
            targetVersion: item.targetVersion,
            ...(detail === undefined ? {} : { message: detail }),
          })
        } else {
          succeeded.push(item.packageName)
          if (answer.value.result.application === 'restart-required') restartRequiredCount += 1
        }
      } catch (error) {
        if (this.isStaleBatch(runGeneration, runId)) return
        const detail = (error instanceof Error ? error.message : String(error)).trim()
        failed.push({
          packageName: item.packageName,
          title: item.title,
          targetVersion: item.targetVersion,
          ...(detail.length > 0 ? { message: detail } : {}),
        })
      }
      if (this.isStaleBatch(runGeneration, runId)) return
      this.patch({
        batch: {
          running: true,
          total: queue.length,
          completed: index + 1,
          current: item,
          succeeded: [...succeeded],
          failed: [...failed],
          restartRequiredCount,
          finished: false,
        },
      })
    }

    if (this.isStaleBatch(runGeneration, runId)) return
    try {
      await this.onBatchComplete?.()
    } catch (_error) {
      // Keep batch finalization resilient even if reloading the page list fails.
    }
    if (this.isStaleBatch(runGeneration, runId)) return
    const nextUpdates = await this.fetchUpdatesForSettle(succeeded)
    if (this.isStaleBatch(runGeneration, runId)) return
    const nextSignature = updatesSignature(nextUpdates)
    if (nextUpdates.length === 0) this.dismissedSignature = null
    this.batchSettledSignature = nextSignature
    this.patch({
      updates: nextUpdates,
      checking: false,
      dismissed: false,
      batch: {
        running: false,
        total: queue.length,
        completed: queue.length,
        succeeded: [...succeeded],
        failed: [...failed],
        restartRequiredCount,
        finished: true,
      },
    })
  }

  /** Stop publishing updates after the plugin unmounts. */
  dispose(): void {
    this.disposed = true
    this.generation += 1
    this.batchRunId += 1
    this.market = undefined
    this.inFlight = undefined
    this.pendingCheck = undefined
    this.batchSettledSignature = null
  }

  private isDisposed(): boolean {
    return this.disposed
  }

  private isStaleBatch(runGeneration: number, runId: number): boolean {
    return this.isDisposed() || runGeneration !== this.generation || runId !== this.batchRunId
  }

  private async fetchUpdatesForSettle(succeeded: readonly string[]): Promise<readonly InstalledPluginUpdateItem[]> {
    const fallback = (): readonly InstalledPluginUpdateItem[] => {
      if (succeeded.length === 0) return this.state.getSnapshot().updates
      const succeededSet = new Set(succeeded)
      return this.state.getSnapshot().updates.filter(item => !succeededSet.has(item.packageName))
    }
    const market = this.resolveMarket()
    if (market === undefined) return []
    try {
      const answer = await market.checkInstalledUpdates({ refresh: false })
      if (!answer.ok) return fallback()
      return answer.value
    } catch (_error) {
      return fallback()
    }
  }

  private isExternallyBusy(): boolean {
    return this.externalBusyGuard?.() === true
  }

  private resolveMarket(): PluginMarketUpdateService | undefined {
    if (this.market !== undefined) return this.market
    return readPluginMarketService(this.ctx)
  }

  private async performCheck(refresh: boolean): Promise<readonly InstalledPluginUpdateItem[]> {
    const market = this.resolveMarket()
    const checkGeneration = this.generation
    const checkBatchRunId = this.batchRunId
    if (market === undefined) {
      return this.applyCheckResult([], checkGeneration, checkBatchRunId)
    }
    this.patch({ checking: true })
    try {
      const answer = await market.checkInstalledUpdates({ refresh })
      if (!answer.ok) {
        return this.finishFailedCheck(checkGeneration, checkBatchRunId)
      }
      return this.applyCheckResult(answer.value, checkGeneration, checkBatchRunId)
    } catch (_error) {
      return this.finishFailedCheck(checkGeneration, checkBatchRunId)
    }
  }

  private finishFailedCheck(checkGeneration: number, checkBatchRunId: number): readonly InstalledPluginUpdateItem[] {
    if (this.isDisposed() || this.generation !== checkGeneration || this.batchRunId !== checkBatchRunId) {
      return this.state.getSnapshot().updates
    }
    this.patch({ checking: false })
    return this.state.getSnapshot().updates
  }

  private applyCheckResult(
    updates: readonly InstalledPluginUpdateItem[],
    checkGeneration: number,
    checkBatchRunId: number,
  ): readonly InstalledPluginUpdateItem[] {
    if (this.isDisposed() || this.generation !== checkGeneration || this.batchRunId !== checkBatchRunId) {
      return this.state.getSnapshot().updates
    }
    const current = this.state.getSnapshot()
    if (current.batch.running) {
      this.patch({ checking: false })
      return current.updates
    }
    const nextSignature = updatesSignature(updates)
    let dismissed = current.dismissed
    if (nextSignature.length === 0 || (dismissed && nextSignature !== this.dismissedSignature)) {
      dismissed = false
      this.dismissedSignature = null
    }
    let nextBatch = current.batch
    if (current.batch.finished) {
      const settledEntries = new Set((this.batchSettledSignature ?? '').split('\n').filter(Boolean))
      const hasNewUpdates = updates.some(item => !settledEntries.has(`${item.packageName}@${item.targetVersion}`))
      if (updates.length > 0 && hasNewUpdates) {
        nextBatch = IDLE_BATCH_STATE
        this.batchSettledSignature = null
      } else if (current.batch.failed.length > 0) {
        const availableNames = new Set(updates.map(item => item.packageName))
        const remainingFailed = current.batch.failed.filter(item => availableNames.has(item.packageName))
        if (remainingFailed.length === 0) {
          nextBatch = IDLE_BATCH_STATE
          this.batchSettledSignature = null
        } else if (remainingFailed.length !== current.batch.failed.length) {
          nextBatch = { ...current.batch, failed: remainingFailed }
          this.batchSettledSignature = nextSignature
        }
      }
    }
    this.patch({ updates, checking: false, dismissed, batch: nextBatch })
    return updates
  }

  private patch(next: Partial<UpdateCheckerState>): void {
    if (this.disposed) return
    this.state.set({ ...this.state.getSnapshot(), ...next })
  }
}
