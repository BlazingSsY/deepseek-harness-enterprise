/** Discover intranet model metadata and serve its route through the pi-ai adapter. */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type { EnterpriseModelCapability } from '@deepseek-ai/dsh-app-boot'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { AdapterRegistrationHandle } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm-pi-ai'
import { createContextAdapter, MODEL_NOT_FOUND_CODE, resolveProfiles } from '@deepseek-ai/dsh-llm-pi-ai/provider-support'
import type { PiAiModelProfile } from '@deepseek-ai/dsh-llm-pi-ai/provider-support'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'

import { Config, gatewayBase } from './config.ts'
import type { IntranetSyncConfig } from './config.ts'
import { probeIntranetCatalog } from './discovery.ts'
import { gatewayCredentials } from './gateway-credentials.ts'
import { IntranetSyncController } from './sync-controller.ts'
import type { IntranetDiscoveredModel } from './types.ts'

export { Config } from './config.ts'
export type { IntranetSyncConfig } from './config.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host intranet model catalog status and manual refresh service. */
    intranetModels: IntranetModels
  }
}

/**
 * Host Remote and catalog-status service for intranet model discovery.
 * Exposes `intranetModels.refresh()` to clients and `catalogStatus()` to Host services.
 */
export class IntranetModels extends TypertRemoteService {
  /**
   * Register the `intranetModels` Cordis service and Typert Remote namespace.
   * @param ctx - owning Host context for this intranet sync plugin instance.
   * @param controller - sync controller backing manual refreshes and catalog status queries.
   */
  constructor(ctx: Context, private readonly controller: IntranetSyncController) {
    super(ctx, 'intranetModels')
  }

  /**
   * Trigger an immediate intranet model list refresh for the signed-in account.
   * @param signal - caller cancellation; aborting stops waiting without interrupting other callers.
   * @returns the refreshed model count visible to the signed-in account.
   * @throws RemoteError with `intranet/not-signed-in`, `intranet/refresh-failed`, or `gateway/cancelled`.
   */
  @Remote
  async refresh(signal: AbortSignal): Promise<{ modelCount: number }> {
    if (signal.aborted) {
      throw new RemoteError('gateway/cancelled', 'Intranet model refresh was cancelled', {})
    }
    let outcome
    try {
      outcome = await this.controller.sync('manual', signal)
    } catch (error: unknown) {
      throw new RemoteError(
        'intranet/refresh-failed',
        'Intranet model refresh failed: model gateway is unavailable',
        { reason: 'unavailable' },
        { cause: error },
      )
    }
    if (outcome.status === 'ok') {
      return { modelCount: outcome.modelCount }
    }
    if (outcome.status === 'cancelled') {
      throw new RemoteError('gateway/cancelled', 'Intranet model refresh was cancelled', {})
    }
    if (outcome.status === 'signed-out') {
      throw new RemoteError('intranet/not-signed-in', 'Sign in before refreshing intranet models', {})
    }
    if (outcome.status === 'invalid-client-config') {
      throw new RemoteError(
        'intranet/refresh-failed',
        'Intranet model refresh failed: invalid client configuration; contact your administrator',
        { reason: 'invalid-client-config' },
      )
    }
    if (outcome.status === 'superseded') {
      if (this.controller.catalogStatus() === 'signed-out') {
        throw new RemoteError('intranet/not-signed-in', 'Sign in before refreshing intranet models', {})
      }
      throw new RemoteError(
        'intranet/refresh-failed',
        'Intranet model refresh was interrupted by an account change',
        { reason: 'superseded' },
      )
    }
    throw new RemoteError(
      'intranet/refresh-failed',
      'Intranet model refresh failed: model gateway is unavailable',
      { reason: 'unavailable' },
    )
  }

  /**
   * Read the active account's intranet catalog status without exposing credentials.
   * @returns `'signed-out'` when logged out, otherwise the active account's catalog status.
   */
  catalogStatus(): 'signed-out' | 'never-fetched' | 'invalid-client-config' | 'ok' | 'cached' {
    return this.controller.catalogStatus()
  }
}

/** Fill missing model capabilities from the embedded configuration. */
function configuredModels(
  discovered: readonly IntranetDiscoveredModel[],
  embedded: readonly EnterpriseModelCapability[],
  defaultMaxTokens: number,
): PiAiModelProfile[] {
  const capabilities = new Map(embedded.map(model => [model.id, model]))
  return discovered.map((model) => {
    const fallback = capabilities.get(model.id)
    const contextWindow = model.contextWindow ?? fallback?.contextLength
    const maxTokens = model.maxTokens ?? fallback?.maxOutputTokens ?? defaultMaxTokens
    const input = model.inputModalities ?? (fallback?.capabilities.image ? ['text', 'image'] as const : undefined)
    const reasoning = model.reasoning ?? fallback?.capabilities.reasoning ?? /r1|reasoner/i.test(model.id)
    return {
      id: model.id,
      name: model.name ?? fallback?.displayName ?? model.id,
      ...contextWindow === undefined ? {} : { contextWindow },
      maxTokens,
      ...input === undefined ? {} : { input: [...input] },
      ...reasoning ? { compat: { thinkingFormat: 'deepseek' }, reasoningEfforts: { off: null, high: 'high' } } : {},
    }
  })
}

/**
 * Discover and register an intranet route with the shared pi-ai transport.
 * @param ctx - plugin context with the LLM registry, embedded configuration, and enterprise identity.
 * @param input - discovery timing and model defaults.
 * @returns after cache preload, registration, and scheduling background discovery; unload stops refresh and awaits active probes.
 */
export async function apply(ctx: Context, input: IntranetSyncConfig): Promise<void> {
  const config = Config(input)
  const enterprise = ctx.enterpriseConfig
  if (enterprise === undefined) throw new LlmError('intranet sync requires enterpriseConfig', 'INVALID_CONFIG')
  const policy = ctx.get('systemPolicy')
  const baseURL = gatewayBase(policy?.lockedGatewayBase ?? enterprise.gatewayBase)
  const allowedModels = policy?.allowedModelIds === undefined ? undefined : new Set(policy.allowedModelIds)
  const requestHeaders = new Headers(Object.entries(config.headers))
  requestHeaders.delete('authorization')
  requestHeaders.delete('x-dsh-client-key')
  const headers = Object.fromEntries(requestHeaders)
  const credentials = gatewayCredentials(ctx.enterpriseIdentity)
  const modelDescriptions = new Map<string, string>()
  const buildProfiles = (models: readonly IntranetDiscoveredModel[], providerDisplayName = config.displayName) => {
    modelDescriptions.clear()
    for (const model of models) {
      if (model.description !== undefined) modelDescriptions.set(model.id, model.description)
    }
    return resolveProfiles({
      [config.providerId]: {
        displayName: providerDisplayName, api: 'openai-completions', baseURL, headers,
        models: configuredModels(models, enterprise.models, config.defaultMaxTokens),
        defaultContextWindow: config.defaultContextWindow, defaultMaxTokens: config.defaultMaxTokens,
      },
    }, 'strict', { allowReservedProviders: true })
  }
  const registration: { current?: AdapterRegistrationHandle } = {}
  let registeredProviderName = config.displayName
  const syncProviderRegistration = (): void => {
    const active = registration.current
    if (active === undefined) return
    const nextName = controller.providerDisplayName()
    if (nextName === registeredProviderName) return
    active.replace([config.providerId])
    registeredProviderName = nextName
  }
  const controller = new IntranetSyncController(ctx, config,
    signal => credentials.discover(token => probeIntranetCatalog({
      baseURL, accessToken: token, clientKey: enterprise.clientKey, headers,
      discoveryTimeoutMs: config.discoveryTimeoutMs,
      onInvalidCapability: (id, field) => { ctx.logger.warn(`intranet.capability.invalid ${id} ${field}`) },
    }, signal), signal),
    buildProfiles,
    undefined,
    syncProviderRegistration,
  )
  ctx.effect(() => () => controller.dispose(), 'intranet discovery lifetime')

  ctx.on('llm-pi-ai/request-headers', (request, outgoing, next) => {
    if (request.provider === config.providerId) outgoing.set('x-dsh-client-key', enterprise.clientKey)
    return next()
  })
  const adapter = createContextAdapter(ctx, {
    profiles: () => controller.profiles,
    resolveApiKey: credentials.accessToken,
    allowLocalBridge: false,
    async * withStreamCredential(send, signal) {
      for await (const chunk of credentials.stream(send, signal)) {
        if (chunk.type === 'finish' && chunk.reason.kind === 'error'
          && chunk.reason.failure.code === MODEL_NOT_FOUND_CODE) {
          void controller.sync('model-rejected').catch((error: unknown) => {
            ctx.logger.warn('intranet.sync.model-rejected.failed', error)
          })
        }
        yield chunk
      }
    },
  })
  adapter.listModels = provider => Promise.resolve(
    (controller.profiles.get(provider)?.piProvider?.getModels() ?? []).map((model) => {
      const description = modelDescriptions.get(model.id)
      return {
        provider, id: model.id, name: model.name, inputModalities: [...model.input],
        ...description === undefined ? {} : { description },
      }
    }),
  )
  const resolveModel = adapter.resolveModel.bind(adapter)
  adapter.resolveModel = async (provider, model, signal) => {
    const resolved = await resolveModel(provider, model, signal)
    const description = modelDescriptions.get(model)
    return description === undefined ? resolved : { ...resolved, description }
  }
  adapter.providerInfo = () => ({ id: config.providerId, name: controller.providerDisplayName() })
  if (allowedModels !== undefined) {
    const assertAllowedModel = (model: string): void => {
      if (!allowedModels.has(model)) {
        throw LlmError.fromFailure({ message: `model "${model}" is disallowed by system policy`, code: MODEL_NOT_FOUND_CODE })
      }
    }
    const basePrepareCall = adapter.prepareCall.bind(adapter)
    const baseStream = adapter.stream.bind(adapter)
    adapter.prepareCall = async (provider, model, signal) => {
      assertAllowedModel(model)
      const prepared = await basePrepareCall(provider, model, signal)
      return {
        model: prepared.model,
        stream: (options) => {
          assertAllowedModel(options.model)
          return prepared.stream(options)
        },
      }
    }
    adapter.stream = (options) => {
      assertAllowedModel(options.model)
      return baseStream(options)
    }
  }
  registration.current = ctx.llm.registerAdapter([config.providerId], adapter)
  ctx.llm.registerModelDiscovery(ctx.fiber.entry?.options.id ?? name, (request, signal) => {
    if (request.api !== undefined && request.api !== 'openai-completions') {
      throw new LlmError('intranet discovery requires the configured OpenAI-compatible protocol', 'INVALID_DISCOVERY')
    }
    if (request.provider !== undefined && request.provider !== config.providerId) {
      throw new LlmError('model discovery requested a different intranet provider', 'INVALID_DISCOVERY')
    }
    if (request.baseURL !== undefined && gatewayBase(request.baseURL) !== baseURL) {
      throw new LlmError('intranet discovery requires the embedded gateway endpoint', 'INVALID_DISCOVERY')
    }
    if (request.apiKey !== undefined) {
      throw new LlmError('intranet discovery requires the enterprise access token', 'INVALID_DISCOVERY')
    }
    return controller.discover(signal)
  })
  await ctx.plugin(IntranetModels, controller)
  await controller.start()
}

/** Loader-facing plugin name and default discovery namespace. */
export const name = 'dsh-llm-intranet-sync'
/** Services required before discovery starts. */
export const inject = ['llm', 'enterpriseConfig', 'enterpriseIdentity']
