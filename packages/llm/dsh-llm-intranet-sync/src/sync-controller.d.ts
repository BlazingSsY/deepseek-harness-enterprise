import type { Context } from '@deepseek-ai/cordis';
import type { EnterpriseUserId } from '@deepseek-ai/dsh-identity-enterprise';
import type { ResolvedPiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai/provider-support';
import type { Config } from './config.ts';
import { UserModelCache } from './model-cache.ts';
import type { IntranetCatalogSnapshot, IntranetDiscoveredModel } from './types.ts';
type Profiles = ReadonlyMap<string, ResolvedPiAiProviderProfile>;
/** Trigger source recorded by {@link IntranetSyncController.sync}. */
export type SyncReason = 'startup' | 'sign-in' | 'timer' | 'manual' | 'model-rejected';
/** Outcome returned by {@link IntranetSyncController.sync}. */
export type SyncOutcome = {
    status: 'ok';
    modelCount: number;
} | {
    status: 'signed-out' | 'superseded' | 'cancelled' | 'unavailable' | 'invalid-client-config';
};
interface InflightSync {
    readonly promise: Promise<SyncOutcome>;
    readonly abort: AbortController;
    keepAlive: boolean;
    waiters: number;
}
interface AccountCatalog {
    userId: EnterpriseUserId;
    lifetime: AbortController;
    profiles: Profiles;
    status: 'never-fetched' | 'cached' | 'ok' | 'invalid-client-config';
    providerDisplayName: string;
    descriptions?: ReadonlyMap<string, string>;
    cacheChecked?: boolean;
    notifiedNeverFetched?: boolean;
    retryDelayMs?: number;
    inflight?: InflightSync;
}
/** Owns one catalog generation per sign-in, including successive sign-ins by the same user. */
export declare class IntranetSyncController {
    private readonly ctx;
    private readonly config;
    private readonly probe;
    private readonly buildProfiles;
    private readonly cache;
    private readonly onCatalogChanged?;
    private readonly empty;
    private readonly lifetime;
    private readonly pending;
    private readonly activeSyncs;
    private readonly pendingWrites;
    private readonly allowedModelIds;
    private account;
    private initialSync;
    private timer;
    /**
     * Bind the sync controller to its Cordis context, discovery callback, profile builder, and cache store.
     * @param ctx - owning Host context with identity, logger, and event bus.
     * @param config - validated intranet sync configuration.
     * @param probe - discovery callback executed against the embedded gateway.
     * @param buildProfiles - profile builder merging discovery results with embedded capabilities.
     * @param cache - per-user offline model cache store.
     * @param onCatalogChanged - optional callback invoked before catalog invalidation events publish.
     */
    constructor(ctx: Context, config: ReturnType<typeof Config>, probe: (signal: AbortSignal) => Promise<IntranetCatalogSnapshot>, buildProfiles: (models: readonly IntranetDiscoveredModel[], providerDisplayName?: string) => Profiles, cache?: UserModelCache, onCatalogChanged?: (() => void) | undefined);
    private filterAllowedModels;
    private get currentAccount();
    /** Model profiles visible to the current signed-in account. */
    get profiles(): Profiles;
    /**
     * Read the current provider display name resolved from discovery or cache.
     * @returns the synchronized provider display name, falling back to configured displayName.
     */
    providerDisplayName(): string;
    /**
     * Read the signed-in account's catalog status, including terminal configuration failures.
     *
     * @returns Current catalog status for the active account, or `'signed-out'`.
     */
    catalogStatus(): AccountCatalog['status'] | 'signed-out';
    /**
     * Wait for the current signed-in account's background startup sync to settle.
     * @returns the startup sync outcome, or `undefined` when no startup sync was scheduled.
     */
    waitForInitialSync(): Promise<SyncOutcome | undefined>;
    /** Subscribe before initial discovery so a sign-out can invalidate a pending startup response. */
    start(): Promise<void>;
    private ensureAccount;
    private signIn;
    private isNeverFetched;
    private hydrateCache;
    private clearAccount;
    /** Run an explicit probe without publishing its result.
     * @param signal - optional caller cancellation in addition to sign-out and unload.
     * @returns models available to the initiating account.
     */
    discover(signal?: AbortSignal): Promise<readonly IntranetDiscoveredModel[]>;
    private discoverCatalog;
    /**
     * Synchronize the current signed-in account's catalog with the gateway using single-flight deduplication.
     * @param _reason - trigger source initiating or joining the refresh.
     * @param signal - optional caller cancellation; cancelling aborts the shared probe only when no other waiter remains.
     * @returns the shared or caller-cancelled result of refreshing the current account's catalog.
     */
    sync(_reason?: SyncReason, signal?: AbortSignal): Promise<SyncOutcome>;
    private awaitManualSignal;
    private refresh;
    private runRefresh;
    private pull;
    private queueCacheWrite;
    private readCacheSafe;
    private writeCacheSafe;
    private notify;
    /**
     * Clear account state, abort pending discovery, and wait for probes, active syncs, and cache writes.
     *
     * @returns Resolves after all pending model probes and cache writes have settled, including those from previous sign-ins.
     */
    dispose(): Promise<void>;
}
export {};
//# sourceMappingURL=sync-controller.d.ts.map