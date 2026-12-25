/** Discover intranet model metadata and serve its route through the pi-ai adapter. */
import type { Context } from '@deepseek-ai/cordis';
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import type { IntranetSyncConfig } from './config.ts';
import { IntranetSyncController } from './sync-controller.ts';
export { Config } from './config.ts';
export type { IntranetSyncConfig } from './config.ts';
declare module '@deepseek-ai/cordis' {
    interface Context {
        /** Host intranet model catalog status and manual refresh service. */
        intranetModels: IntranetModels;
    }
}
/**
 * Host Remote and catalog-status service for intranet model discovery.
 * Exposes `intranetModels.refresh()` to clients and `catalogStatus()` to Host services.
 */
export declare class IntranetModels extends TypertRemoteService {
    private readonly controller;
    /**
     * Register the `intranetModels` Cordis service and Typert Remote namespace.
     * @param ctx - owning Host context for this intranet sync plugin instance.
     * @param controller - sync controller backing manual refreshes and catalog status queries.
     */
    constructor(ctx: Context, controller: IntranetSyncController);
    /**
     * Trigger an immediate intranet model list refresh for the signed-in account.
     * @param signal - caller cancellation; aborting stops waiting without interrupting other callers.
     * @returns the refreshed model count visible to the signed-in account.
     * @throws RemoteError with `intranet/not-signed-in`, `intranet/refresh-failed`, or `gateway/cancelled`.
     */
    refresh(signal: AbortSignal): Promise<{
        modelCount: number;
    }>;
    /**
     * Read the active account's intranet catalog status without exposing credentials.
     * @returns `'signed-out'` when logged out, otherwise the active account's catalog status.
     */
    catalogStatus(): 'signed-out' | 'never-fetched' | 'invalid-client-config' | 'ok' | 'cached';
}
/**
 * Discover and register an intranet route with the shared pi-ai transport.
 * @param ctx - plugin context with the LLM registry, embedded configuration, and enterprise identity.
 * @param input - discovery timing and model defaults.
 * @returns after cache preload, registration, and scheduling background discovery; unload stops refresh and awaits active probes.
 */
export declare function apply(ctx: Context, input: IntranetSyncConfig): Promise<void>;
/** Loader-facing plugin name and default discovery namespace. */
export declare const name = "dsh-llm-intranet-sync";
/** Services required before discovery starts. */
export declare const inject: string[];
//# sourceMappingURL=index.d.ts.map