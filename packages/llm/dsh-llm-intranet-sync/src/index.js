/** Discover intranet model metadata and serve its route through the pi-ai adapter. */
var __runInitializers = (this && this.__runInitializers) || function (thisArg, initializers, value) {
    var useValue = arguments.length > 2;
    for (var i = 0; i < initializers.length; i++) {
        value = useValue ? initializers[i].call(thisArg, value) : initializers[i].call(thisArg);
    }
    return useValue ? value : void 0;
};
var __esDecorate = (this && this.__esDecorate) || function (ctor, descriptorIn, decorators, contextIn, initializers, extraInitializers) {
    function accept(f) { if (f !== void 0 && typeof f !== "function") throw new TypeError("Function expected"); return f; }
    var kind = contextIn.kind, key = kind === "getter" ? "get" : kind === "setter" ? "set" : "value";
    var target = !descriptorIn && ctor ? contextIn["static"] ? ctor : ctor.prototype : null;
    var descriptor = descriptorIn || (target ? Object.getOwnPropertyDescriptor(target, contextIn.name) : {});
    var _, done = false;
    for (var i = decorators.length - 1; i >= 0; i--) {
        var context = {};
        for (var p in contextIn) context[p] = p === "access" ? {} : contextIn[p];
        for (var p in contextIn.access) context.access[p] = contextIn.access[p];
        context.addInitializer = function (f) { if (done) throw new TypeError("Cannot add initializers after decoration has completed"); extraInitializers.push(accept(f || null)); };
        var result = (0, decorators[i])(kind === "accessor" ? { get: descriptor.get, set: descriptor.set } : descriptor[key], context);
        if (kind === "accessor") {
            if (result === void 0) continue;
            if (result === null || typeof result !== "object") throw new TypeError("Object expected");
            if (_ = accept(result.get)) descriptor.get = _;
            if (_ = accept(result.set)) descriptor.set = _;
            if (_ = accept(result.init)) initializers.unshift(_);
        }
        else if (_ = accept(result)) {
            if (kind === "field") initializers.unshift(_);
            else descriptor[key] = _;
        }
    }
    if (target) Object.defineProperty(target, contextIn.name, descriptor);
    done = true;
};
import { LlmError } from '@deepseek-ai/dsh-llm';
import { createContextAdapter, MODEL_NOT_FOUND_CODE, resolveProfiles } from '@deepseek-ai/dsh-llm-pi-ai/provider-support';
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { Config, gatewayBase } from "./config.js";
import { probeIntranetCatalog } from "./discovery.js";
import { gatewayCredentials } from "./gateway-credentials.js";
import { IntranetSyncController } from "./sync-controller.js";
export { Config } from "./config.js";
/**
 * Host Remote and catalog-status service for intranet model discovery.
 * Exposes `intranetModels.refresh()` to clients and `catalogStatus()` to Host services.
 */
let IntranetModels = (() => {
    let _classSuper = TypertRemoteService;
    let _instanceExtraInitializers = [];
    let _refresh_decorators;
    return class IntranetModels extends _classSuper {
        static {
            const _metadata = typeof Symbol === "function" && Symbol.metadata ? Object.create(_classSuper[Symbol.metadata] ?? null) : void 0;
            _refresh_decorators = [Remote];
            __esDecorate(this, null, _refresh_decorators, { kind: "method", name: "refresh", static: false, private: false, access: { has: obj => "refresh" in obj, get: obj => obj.refresh }, metadata: _metadata }, null, _instanceExtraInitializers);
            if (_metadata) Object.defineProperty(this, Symbol.metadata, { enumerable: true, configurable: true, writable: true, value: _metadata });
        }
        controller = __runInitializers(this, _instanceExtraInitializers);
        /**
         * Register the `intranetModels` Cordis service and Typert Remote namespace.
         * @param ctx - owning Host context for this intranet sync plugin instance.
         * @param controller - sync controller backing manual refreshes and catalog status queries.
         */
        constructor(ctx, controller) {
            super(ctx, 'intranetModels');
            this.controller = controller;
        }
        /**
         * Trigger an immediate intranet model list refresh for the signed-in account.
         * @param signal - caller cancellation; aborting stops waiting without interrupting other callers.
         * @returns the refreshed model count visible to the signed-in account.
         * @throws RemoteError with `intranet/not-signed-in`, `intranet/refresh-failed`, or `gateway/cancelled`.
         */
        async refresh(signal) {
            if (signal.aborted) {
                throw new RemoteError('gateway/cancelled', 'Intranet model refresh was cancelled', {});
            }
            let outcome;
            try {
                outcome = await this.controller.sync('manual', signal);
            }
            catch (error) {
                throw new RemoteError('intranet/refresh-failed', 'Intranet model refresh failed: model gateway is unavailable', { reason: 'unavailable' }, { cause: error });
            }
            if (outcome.status === 'ok') {
                return { modelCount: outcome.modelCount };
            }
            if (outcome.status === 'cancelled') {
                throw new RemoteError('gateway/cancelled', 'Intranet model refresh was cancelled', {});
            }
            if (outcome.status === 'signed-out') {
                throw new RemoteError('intranet/not-signed-in', 'Sign in before refreshing intranet models', {});
            }
            if (outcome.status === 'invalid-client-config') {
                throw new RemoteError('intranet/refresh-failed', 'Intranet model refresh failed: invalid client configuration; contact your administrator', { reason: 'invalid-client-config' });
            }
            if (outcome.status === 'superseded') {
                if (this.controller.catalogStatus() === 'signed-out') {
                    throw new RemoteError('intranet/not-signed-in', 'Sign in before refreshing intranet models', {});
                }
                throw new RemoteError('intranet/refresh-failed', 'Intranet model refresh was interrupted by an account change', { reason: 'superseded' });
            }
            throw new RemoteError('intranet/refresh-failed', 'Intranet model refresh failed: model gateway is unavailable', { reason: 'unavailable' });
        }
        /**
         * Read the active account's intranet catalog status without exposing credentials.
         * @returns `'signed-out'` when logged out, otherwise the active account's catalog status.
         */
        catalogStatus() {
            return this.controller.catalogStatus();
        }
    };
})();
export { IntranetModels };
/** Fill missing model capabilities from the embedded configuration. */
function configuredModels(discovered, embedded, defaultMaxTokens) {
    const capabilities = new Map(embedded.map(model => [model.id, model]));
    return discovered.map((model) => {
        const fallback = capabilities.get(model.id);
        const contextWindow = model.contextWindow ?? fallback?.contextLength;
        const maxTokens = model.maxTokens ?? fallback?.maxOutputTokens ?? defaultMaxTokens;
        const input = model.inputModalities ?? (fallback?.capabilities.image ? ['text', 'image'] : undefined);
        const reasoning = model.reasoning ?? fallback?.capabilities.reasoning ?? /r1|reasoner/i.test(model.id);
        return {
            id: model.id,
            name: model.name ?? fallback?.displayName ?? model.id,
            ...contextWindow === undefined ? {} : { contextWindow },
            maxTokens,
            ...input === undefined ? {} : { input: [...input] },
            ...reasoning ? { compat: { thinkingFormat: 'deepseek' }, reasoningEfforts: { off: null, high: 'high' } } : {},
        };
    });
}
/**
 * Discover and register an intranet route with the shared pi-ai transport.
 * @param ctx - plugin context with the LLM registry, embedded configuration, and enterprise identity.
 * @param input - discovery timing and model defaults.
 * @returns after cache preload, registration, and scheduling background discovery; unload stops refresh and awaits active probes.
 */
export async function apply(ctx, input) {
    const config = Config(input);
    const enterprise = ctx.enterpriseConfig;
    if (enterprise === undefined)
        throw new LlmError('intranet sync requires enterpriseConfig', 'INVALID_CONFIG');
    const policy = ctx.get('systemPolicy');
    const baseURL = gatewayBase(policy?.lockedGatewayBase ?? enterprise.gatewayBase);
    const allowedModels = policy?.allowedModelIds === undefined ? undefined : new Set(policy.allowedModelIds);
    const requestHeaders = new Headers(Object.entries(config.headers));
    requestHeaders.delete('authorization');
    requestHeaders.delete('x-dsh-client-key');
    const headers = Object.fromEntries(requestHeaders);
    const credentials = gatewayCredentials(ctx.enterpriseIdentity);
    const modelDescriptions = new Map();
    const buildProfiles = (models, providerDisplayName = config.displayName) => {
        modelDescriptions.clear();
        for (const model of models) {
            if (model.description !== undefined)
                modelDescriptions.set(model.id, model.description);
        }
        return resolveProfiles({
            [config.providerId]: {
                displayName: providerDisplayName, api: 'openai-completions', baseURL, headers,
                models: configuredModels(models, enterprise.models, config.defaultMaxTokens),
                defaultContextWindow: config.defaultContextWindow, defaultMaxTokens: config.defaultMaxTokens,
            },
        }, 'strict', { allowReservedProviders: true });
    };
    const registration = {};
    let registeredProviderName = config.displayName;
    const syncProviderRegistration = () => {
        const active = registration.current;
        if (active === undefined)
            return;
        const nextName = controller.providerDisplayName();
        if (nextName === registeredProviderName)
            return;
        active.replace([config.providerId]);
        registeredProviderName = nextName;
    };
    const controller = new IntranetSyncController(ctx, config, signal => credentials.discover(token => probeIntranetCatalog({
        baseURL, accessToken: token, clientKey: enterprise.clientKey, headers,
        discoveryTimeoutMs: config.discoveryTimeoutMs,
        onInvalidCapability: (id, field) => { ctx.logger.warn(`intranet.capability.invalid ${id} ${field}`); },
    }, signal), signal), buildProfiles, undefined, syncProviderRegistration);
    ctx.effect(() => () => controller.dispose(), 'intranet discovery lifetime');
    ctx.on('llm-pi-ai/request-headers', (request, outgoing, next) => {
        if (request.provider === config.providerId)
            outgoing.set('x-dsh-client-key', enterprise.clientKey);
        return next();
    });
    const adapter = createContextAdapter(ctx, {
        profiles: () => controller.profiles,
        resolveApiKey: credentials.accessToken,
        allowLocalBridge: false,
        async *withStreamCredential(send, signal) {
            for await (const chunk of credentials.stream(send, signal)) {
                if (chunk.type === 'finish' && chunk.reason.kind === 'error'
                    && chunk.reason.failure.code === MODEL_NOT_FOUND_CODE) {
                    void controller.sync('model-rejected').catch((error) => {
                        ctx.logger.warn('intranet.sync.model-rejected.failed', error);
                    });
                }
                yield chunk;
            }
        },
    });
    adapter.listModels = provider => Promise.resolve((controller.profiles.get(provider)?.piProvider?.getModels() ?? []).map((model) => {
        const description = modelDescriptions.get(model.id);
        return {
            provider, id: model.id, name: model.name, inputModalities: [...model.input],
            ...description === undefined ? {} : { description },
        };
    }));
    const resolveModel = adapter.resolveModel.bind(adapter);
    adapter.resolveModel = async (provider, model, signal) => {
        const resolved = await resolveModel(provider, model, signal);
        const description = modelDescriptions.get(model);
        return description === undefined ? resolved : { ...resolved, description };
    };
    adapter.providerInfo = () => ({ id: config.providerId, name: controller.providerDisplayName() });
    if (allowedModels !== undefined) {
        const assertAllowedModel = (model) => {
            if (!allowedModels.has(model)) {
                throw LlmError.fromFailure({ message: `model "${model}" is disallowed by system policy`, code: MODEL_NOT_FOUND_CODE });
            }
        };
        const basePrepareCall = adapter.prepareCall.bind(adapter);
        const baseStream = adapter.stream.bind(adapter);
        adapter.prepareCall = async (provider, model, signal) => {
            assertAllowedModel(model);
            const prepared = await basePrepareCall(provider, model, signal);
            return {
                model: prepared.model,
                stream: (options) => {
                    assertAllowedModel(options.model);
                    return prepared.stream(options);
                },
            };
        };
        adapter.stream = (options) => {
            assertAllowedModel(options.model);
            return baseStream(options);
        };
    }
    registration.current = ctx.llm.registerAdapter([config.providerId], adapter);
    ctx.llm.registerModelDiscovery(ctx.fiber.entry?.options.id ?? name, (request, signal) => {
        if (request.api !== undefined && request.api !== 'openai-completions') {
            throw new LlmError('intranet discovery requires the configured OpenAI-compatible protocol', 'INVALID_DISCOVERY');
        }
        if (request.provider !== undefined && request.provider !== config.providerId) {
            throw new LlmError('model discovery requested a different intranet provider', 'INVALID_DISCOVERY');
        }
        if (request.baseURL !== undefined && gatewayBase(request.baseURL) !== baseURL) {
            throw new LlmError('intranet discovery requires the embedded gateway endpoint', 'INVALID_DISCOVERY');
        }
        if (request.apiKey !== undefined) {
            throw new LlmError('intranet discovery requires the enterprise access token', 'INVALID_DISCOVERY');
        }
        return controller.discover(signal);
    });
    await ctx.plugin(IntranetModels, controller);
    await controller.start();
}
/** Loader-facing plugin name and default discovery namespace. */
export const name = 'dsh-llm-intranet-sync';
/** Services required before discovery starts. */
export const inject = ['llm', 'enterpriseConfig', 'enterpriseIdentity'];
//# sourceMappingURL=index.js.map