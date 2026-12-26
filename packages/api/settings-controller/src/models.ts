/** Shared projection of the live LLM registry into the browser model catalog. */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-settings'
import type { Context } from '@deepseek-ai/cordis'
import type {
  ModelCatalog,
  ModelCatalogClearedSelection,
  ModelCatalogSelection,
  ModelCatalogStatus,
  ModelReasoning,
} from './types.ts'

const MODEL_CATALOG_STATUSES = new Set<string>([
  'ok',
  'cached',
  'signed-out',
  'never-fetched',
  'invalid-client-config',
])

function isModelCatalogStatus(value: unknown): value is ModelCatalogStatus {
  return typeof value === 'string' && MODEL_CATALOG_STATUSES.has(value)
}

interface Thenable {
  then(onfulfilled: () => void, onrejected: (reason: unknown) => void): unknown
}

function isThenable(value: unknown): value is Thenable {
  return (typeof value === 'object' || typeof value === 'function')
    && value !== null
    && typeof Reflect.get(value, 'then') === 'function'
}

function readIntranetCatalogStatus(ctx: Context): ModelCatalogStatus | undefined {
  const intranetModels: unknown = ctx.get('intranetModels')
  if (typeof intranetModels !== 'object' || intranetModels === null) return undefined
  const catalogStatusFn: unknown = Reflect.get(intranetModels, 'catalogStatus')
  if (typeof catalogStatusFn !== 'function') return undefined
  const status: unknown = Reflect.apply(catalogStatusFn, intranetModels, [])
  return isModelCatalogStatus(status) ? status : undefined
}

/**
 * Build the browser model catalog without requiring a Session.
 * @param ctx - Host context carrying the live LLM registry.
 * @param defaultSelection - deployment default used before a Session selects a model.
 * @param clearedSelection - most recently cleared offline default selection awaiting user reselection.
 * @returns successful non-empty provider groups and isolated provider failures.
 */
export async function buildModelCatalog(
  ctx: Context,
  defaultSelection: ModelCatalogSelection | undefined = ctx.agentDefaultModel.currentSelection(),
  clearedSelection?: ModelCatalogClearedSelection,
): Promise<ModelCatalog> {
  const providers = ctx.llm.listProviders()
  const catalog = await Promise.all(providers.map(async (provider) => {
    try {
      const models = await ctx.llm.listModels(provider.id)
      const entries = await Promise.all(models.map(async (model) => {
        const resolved = await ctx.llm.resolveModelInfo(provider.id, model.id)
        let reasoning: ModelReasoning | undefined
        if (resolved.reasoning !== undefined) {
          reasoning = {
            efforts: resolved.reasoning.efforts.map(effort => ({
              id: effort.id,
              name: effort.name,
              ...(effort.description === undefined ? {} : { description: effort.description }),
            })),
            ...(resolved.reasoning.defaultEffort === undefined
              ? {}
              : { defaultEffort: resolved.reasoning.defaultEffort }),
          }
        }
        return {
          id: model.id,
          name: model.name,
          ...(model.description === undefined ? {} : { description: model.description }),
          ...(resolved.inputModalities === undefined ? {} : { inputModalities: [...resolved.inputModalities] }),
          ...(reasoning === undefined ? {} : { reasoning }),
          ...(model.badge === undefined ? {} : { badge: model.badge }),
        }
      }))
      return {
        kind: 'group' as const,
        group: { id: provider.id, name: provider.name, models: entries },
      }
    } catch (error) {
      return {
        kind: 'failure' as const,
        failure: {
          id: provider.id,
          name: provider.name,
          message: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }))
  const groups = catalog.flatMap(item => item.kind === 'group' ? [item.group] : [])
    .filter(group => group.models.length > 0)
  const catalogStatus = readIntranetCatalogStatus(ctx)
  return {
    default: defaultSelection === undefined ? null : { ...defaultSelection },
    routableProviders: groups.map(group => group.id),
    groups,
    failures: catalog.flatMap(item => item.kind === 'failure' ? [item.failure] : []),
    ...catalogStatus === undefined ? {} : { catalogStatus },
    ...clearedSelection === undefined || catalogStatus === 'signed-out'
      ? {}
      : { clearedSelection: { ...clearedSelection } },
  }
}

/**
 * Check configured provider API-key references independently of model availability.
 * @param ctx - Host registry, settings, and credential services.
 * @returns whether any API-key provider has a configured credential.
 */
async function hasProviderApiKey(ctx: Context): Promise<boolean> {
  const settings = ctx.get('settings')
  const credentials = ctx.get('credentials')
  if (settings === undefined || credentials === undefined) {
    throw new RemoteError('models/provider-credentials-unavailable', 'provider credentials are unavailable', {})
  }
  const namespaces = settings.describe({ redactSecrets: true })
  for (const provider of ctx.llm.listConfigurableProviders()) {
    if (provider.provider === 'deepseek-account') continue
    let profile = namespaces.find(namespace => namespace.ns === provider.settingsNs)?.value
    for (const key of provider.settingsPath) {
      profile = typeof profile === 'object' && profile !== null ? Reflect.get(profile, key) : undefined
    }
    if (typeof profile !== 'object' || profile === null) continue
    const ref: unknown = Reflect.get(profile, 'apiKeyEnv')
    if (typeof ref === 'string' && ref.length > 0
      && (await credentials.describe(credentialRef(ref))).configured) return true
  }
  return false
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host model catalog and default-selection commands. */
    modelController: ModelController
  }
}

/** Global model selection API over the LLM registry and the configured Agent default. */
export class ModelController extends TypertRemoteService {
  static inject = ['llm', 'agentDefaultModel']
  private clearedSelection: ModelCatalogClearedSelection | undefined
  private readonly offlineChecksBarriers = new Set<() => Promise<void>>()

  /** @param ctx - Host context containing the model and configuration services. */
  constructor(ctx: Context) {
    super(ctx, 'modelController', { namespace: 'models' })
  }

  /**
   * Register a barrier awaited before projecting the model catalog.
   * @param barrier - async callback waiting for in-flight offline model reconciliation.
   * @returns disposer removing this barrier registration.
   */
  registerOfflineChecksBarrier(barrier: () => Promise<void>): () => void {
    this.offlineChecksBarriers.add(barrier)
    return () => {
      this.offlineChecksBarriers.delete(barrier)
    }
  }

  /**
   * Record or clear the most recently cleared offline enterprise default selection.
   * @param next - cleared selection metadata, or `undefined` to reset.
   */
  setClearedSelection(next: ModelCatalogClearedSelection | undefined): void {
    this.clearedSelection = next === undefined ? undefined : { ...next }
  }

  private async waitForOfflineChecks(): Promise<void> {
    for (const barrier of [...this.offlineChecksBarriers]) {
      await barrier()
    }
    const sessionController: unknown = this.ctx.get('sessionController')
    if (typeof sessionController === 'object' && sessionController !== null) {
      const waitFn: unknown = Reflect.get(sessionController, 'waitForOfflineModelChecks')
      if (typeof waitFn === 'function') {
        const pending: unknown = Reflect.apply(waitFn, sessionController, [])
        if (isThenable(pending)) await pending
      }
    }
  }

  /**
   * Make the default an account model after login when no provider API key is configured.
   * A saved default naming a listed account model is retained with its reasoning effort.
   * @returns after saving the first available model or retaining the existing default.
   */
  @Remote
  async initializeDefaultModel(): Promise<void> {
    const provider = 'deepseek-account'
    if (await hasProviderApiKey(this.ctx)) return
    const catalog = await buildModelCatalog(this.ctx)
    const models = catalog.groups.find(group => group.id === provider)?.models ?? []
    const model = models[0]
    if (model === undefined) throw new RemoteError('models/provider-models-unavailable',
      `provider "${provider}" has no available models`, { provider })
    const saved = this.ctx.agentDefaultModel.currentSelection()
    if (saved?.provider === provider && models.some(listed => listed.id === saved.model)) return
    const selection = { provider, model: model.id,
      ...model.reasoning?.defaultEffort === undefined ? {}
        : { reasoningEffort: brandString<ReasoningEffortId>(model.reasoning.defaultEffort) },
    }
    await this.ctx.agentDefaultModel.saveSelection(selection)
  }

  /**
   * Describe every currently routable model for Host-generation selectors.
   * @returns provider-grouped models, the deployment default, and isolated provider failures.
   */
  @Remote
  async catalog(): Promise<ModelCatalog> {
    await this.waitForOfflineChecks()
    return buildModelCatalog(this.ctx, undefined, this.clearedSelection)
  }
}
