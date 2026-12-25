/** One Host-generation model catalog shared by every Session selector. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ModelSelection } from '@deepseek-ai/dsh-api-remotes/client'
import type { ModelCatalog, ModelProviderGroup } from '@deepseek-ai/dsh-api-settings-controller/types'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { ModelCatalogView } from './presentation.ts'

interface IntranetModelsRemote {
  refresh(): Promise<RemoteResult<{ modelCount: number }>>
}

interface OptionalIntranetContext {
  get?(name: string): unknown
  reflect?: Pick<ClientContext['reflect'], 'props'>
  remote: ClientContext['remote'] & { intranetModels?: IntranetModelsRemote }
}

/**
 * Resolve the optional intranet models remote without requiring it in inject.
 * @param ctx - calling plugin context, which may provide the dotted service.
 * @returns the intranet models remote when mounted or present on a legacy mock.
 */
function resolveIntranetModels(ctx: OptionalIntranetContext): IntranetModelsRemote | undefined {
  const provided = ctx.get?.('remote.intranetModels')
  if (isIntranetModelsRemote(provided)) return provided
  if (ctx.reflect?.props['remote.intranetModels'] !== undefined) return undefined
  return ctx.remote.intranetModels
}

function isIntranetModelsRemote(value: unknown): value is IntranetModelsRemote {
  return typeof value === 'object' && value !== null && 'refresh' in value
    && typeof (value as { refresh?: unknown }).refresh === 'function'
}

/** Observable lifecycle of the shared model catalog. */
export interface ModelCatalogState {
  value: ModelCatalogView | null
  status: 'idle' | 'loading' | 'ready' | 'error'
  error: string | null
}

/** Loads at most one model catalog for the current Host generation. */
export class ModelCatalogDirectory {
  /** Current shared catalog value and load lifecycle. */
  readonly store: SnapshotStore<ModelCatalogState> = createSnapshotStore({
    value: null,
    status: 'idle',
    error: null,
  })

  private readonly reasoning = new Map<string, ModelProviderGroup['models'][number]['reasoning']>()
  private readonly modelNames = new Map<string, string>()

  /**
   * Read the last advertised reasoning metadata, including unavailable models.
   * @param selection - provider and model whose effort is displayed.
   * @returns reasoning metadata observed during this Host generation.
   */
  reasoningFor(selection: ModelSelection): ModelProviderGroup['models'][number]['reasoning'] {
    return this.reasoning.get(JSON.stringify([selection.provider, selection.model]))
  }

  /**
   * Read the human-readable display name cached for a provider and model pair.
   * @param selection - provider and model identity to look up.
   * @returns cached display name when previously seen in this Host generation.
   */
  modelNameFor(selection: Pick<ModelSelection, 'provider' | 'model'>): string | undefined {
    return this.modelNames.get(JSON.stringify([selection.provider, selection.model]))
  }

  private generation = 0
  private inflight: Promise<ModelCatalog> | undefined
  private refreshWindow = false
  private refreshSeq = 0
  private manualRefresh: Promise<void> | undefined

  /**
   * @param ctx - the providing plugin's context, whose `remote.models`
   * namespace carries the Host-generation catalog.
   */
  constructor(private readonly ctx: ClientContext) {}

  /**
   * Return whether the optional intranet models remote is mounted.
   * @returns true when the Host composition provides intranet model discovery.
   */
  hasIntranetRemote(): boolean {
    return resolveIntranetModels(this.ctx) !== undefined
  }

  /**
   * Return the current generation's catalog, sharing its one in-flight load.
   * @returns the loaded global catalog.
   */
  load(): Promise<ModelCatalog> {
    const state = this.store.getSnapshot()
    if (state.status === 'ready' && state.value !== null) return Promise.resolve(state.value)
    if (this.inflight !== undefined) return this.inflight
    const generation = this.generation
    if (state.status !== 'loading' || state.error !== null) {
      this.store.update((draft) => {
        draft.status = 'loading'
        draft.error = null
      })
    }
    const operation = this.ctx.remote.models.catalog().then((response) => {
      if (!response.ok) {
        throw new Error(`${response.error.code}: ${response.error.message}`)
      }
      if (generation === this.generation) {
        for (const group of response.value.groups) {
          for (const model of group.models) {
            this.reasoning.set(JSON.stringify([group.id, model.id]), model.reasoning)
            this.modelNames.set(JSON.stringify([group.id, model.id]), model.name)
          }
        }
        this.store.set({ value: response.value, status: 'ready', error: null })
      }
      return response.value
    }).catch((error: unknown) => {
      if (generation === this.generation) {
        this.store.update((draft) => {
          draft.status = 'error'
          draft.error = error instanceof Error ? error.message : String(error)
        })
      }
      throw error
    }).finally(() => {
      if (generation === this.generation && this.inflight === operation) this.inflight = undefined
    })
    this.inflight = operation
    return operation
  }

  /**
   * Invalidate the loaded catalog; the next explicit menu read reloads it.
   * @param clear - whether values from the previous Host generation must be hidden.
   * @param status - lifecycle status published immediately after invalidation.
   */
  private invalidate(clear = false, status: ModelCatalogState['status'] = 'idle'): void {
    this.generation += 1
    this.inflight = undefined
    const value = clear ? null : this.store.getSnapshot().value
    this.store.set({ value, status, error: null })
  }

  /**
   * Invalidate and reload the catalog after a Host-side model input changes.
   * Multiple refreshes in the same microtask turn coalesce into one catalog load.
   * @returns settlement of the coalesced load, or undefined on failure.
   */
  refresh(): Promise<ModelCatalog | undefined> {
    if (this.refreshWindow && this.inflight !== undefined) {
      return this.inflight.catch(() => undefined)
    }
    this.refreshSeq += 1
    this.refreshWindow = true
    queueMicrotask(() => { this.refreshWindow = false })
    this.invalidate(false, 'loading')
    return this.load().catch(() => undefined)
  }

  /**
   * Trigger a manual intranet model discovery refresh (when mounted) and converge the catalog.
   * Concurrent calls share one in-flight operation and coalesce with concurrent `llm/models-updated` events.
   * @returns settles when the catalog reflects the latest Host state; rejects with the Remote error code on failure.
   */
  refreshIntranet(): Promise<void> {
    if (this.manualRefresh !== undefined) return this.manualRefresh
    const run = this.executeManualRefresh().finally(() => {
      this.manualRefresh = undefined
    })
    this.manualRefresh = run
    return run
  }

  private async executeManualRefresh(): Promise<void> {
    const startSeq = this.refreshSeq
    const intranetModels = resolveIntranetModels(this.ctx)
    let failure: Error | undefined
    if (intranetModels !== undefined) {
      const result = await intranetModels.refresh()
      if (!result.ok) {
        failure = new Error(result.error.code)
      }
    }
    if (this.refreshSeq !== startSeq) {
      if (this.inflight !== undefined) {
        await this.inflight.catch(() => undefined)
      }
    } else {
      await this.refresh()
    }
    if (failure !== undefined) {
      throw failure
    }
  }

  /** Clear Host-specific values and load the replacement Host generation. */
  resetGeneration(): void {
    this.reasoning.clear()
    this.modelNames.clear()
    this.invalidate(true, 'loading')
    void this.load().catch(() => { /* the selector exposes the shared error */ })
  }
}
