/** Per-user on-disk cache of the last successful intranet model listing. */
import type { IntranetCatalogCache, IntranetDiscoveredModel } from './types.ts';
/** Allowed character set and length bound for user ids used as cache file stems. */
export declare const SAFE_USER_ID_RE: RegExp;
/** Diagnostic sink for non-fatal cache corruption warnings. */
export interface ModelCacheLogger {
    /** Record a redacted warning message without credentials or file contents. */
    warn(message: string): void;
}
/** Persists each user's last successful model listing in an isolated, owner-only JSON file. */
export declare class UserModelCache {
    private readonly logger?;
    private readonly dshHome?;
    private readonly writes;
    /**
     * @param logger - optional warning sink for corrupted cache files.
     * @param dshHome - optional Harness home override; omission resolves `$DSH_HOME` dynamically per operation.
     */
    constructor(logger?: ModelCacheLogger | undefined, dshHome?: string | undefined);
    /**
     * Read the cached catalog snapshot for `userId`, returning `undefined` when absent or corrupted.
     * @param userId - enterprise user identifier validated against {@link SAFE_USER_ID_RE}.
     * @returns the cached models and synchronized provider display name, or `undefined` if no valid cache exists.
     * @throws when `userId` fails path-traversal validation.
     */
    readCatalog(userId: string): Promise<IntranetCatalogCache | undefined>;
    /**
     * Read the cached model listing for `userId`, returning `undefined` when absent or corrupted.
     * @param userId - enterprise user identifier validated against {@link SAFE_USER_ID_RE}.
     * @returns the cached models in gateway order, or `undefined` if no valid cache exists.
     * @throws when `userId` fails path-traversal validation.
     */
    read(userId: string): Promise<readonly IntranetDiscoveredModel[] | undefined>;
    /**
     * Atomically persist `models` and the synchronized provider display name for `userId` with `0600` file
     * and `0700` directory permissions. Concurrent writes for the same user serialize in submission order;
     * distinct users write independently.
     * @param userId - enterprise user identifier validated against {@link SAFE_USER_ID_RE}.
     * @param models - discovered models to store without credentials or gateway URLs.
     * @param providerDisplayName - gateway-configured provider display name synchronized with `models`, when known.
     * @throws when `userId` fails path-traversal validation or the atomic replacement fails.
     */
    write(userId: string, models: readonly IntranetDiscoveredModel[], providerDisplayName?: string): Promise<void>;
    /**
     * Atomically persist one catalog snapshot for `userId`.
     * @param userId - enterprise user identifier validated against {@link SAFE_USER_ID_RE}.
     * @param models - discovered models to store without credentials or gateway URLs.
     * @param providerDisplayName - gateway-configured provider display name synchronized with `models`, when known.
     * @throws when `userId` fails path-traversal validation or the atomic replacement fails.
     */
    writeCatalog(userId: string, models: readonly IntranetDiscoveredModel[], providerDisplayName?: string): Promise<void>;
}
//# sourceMappingURL=model-cache.d.ts.map