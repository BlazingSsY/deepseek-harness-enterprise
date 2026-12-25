/** Account-scoped model discovery, catalog publication and plugin teardown. */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { LlmError } from '@deepseek-ai/dsh-llm';
import { UserModelCache } from "./model-cache.js";
function catalogSummary(profile) {
    return profile?.piProvider?.getModels().map(({ id, name, contextWindow, maxTokens, input, reasoning, thinkingLevelMap }) => ({ id, name, contextWindow, maxTokens, input, reasoning, thinkingLevelMap })) ?? [];
}
function userDigest(userId) {
    return createHash('sha256').update(userId).digest('hex').slice(0, 12);
}
function descriptionFingerprint(models) {
    const descriptions = new Map();
    for (const model of models) {
        if (model.description !== undefined)
            descriptions.set(model.id, model.description);
    }
    return descriptions;
}
/** Owns one catalog generation per sign-in, including successive sign-ins by the same user. */
export class IntranetSyncController {
    ctx;
    config;
    probe;
    buildProfiles;
    cache;
    onCatalogChanged;
    empty = new Map();
    lifetime = new AbortController();
    pending = new Set();
    activeSyncs = new Set();
    pendingWrites = new Set();
    allowedModelIds;
    account;
    initialSync;
    timer;
    /**
     * Bind the sync controller to its Cordis context, discovery callback, profile builder, and cache store.
     * @param ctx - owning Host context with identity, logger, and event bus.
     * @param config - validated intranet sync configuration.
     * @param probe - discovery callback executed against the embedded gateway.
     * @param buildProfiles - profile builder merging discovery results with embedded capabilities.
     * @param cache - per-user offline model cache store.
     * @param onCatalogChanged - optional callback invoked before catalog invalidation events publish.
     */
    constructor(ctx, config, probe, buildProfiles, cache = new UserModelCache(ctx.logger), onCatalogChanged) {
        this.ctx = ctx;
        this.config = config;
        this.probe = probe;
        this.buildProfiles = buildProfiles;
        this.cache = cache;
        this.onCatalogChanged = onCatalogChanged;
        const allowed = ctx.get('systemPolicy')?.allowedModelIds;
        this.allowedModelIds = allowed === undefined ? undefined : new Set(allowed);
    }
    filterAllowedModels(models) {
        const allowed = this.allowedModelIds;
        return allowed === undefined ? models : models.filter(model => allowed.has(model.id));
    }
    get currentAccount() {
        const account = this.account;
        return account && account.userId === this.ctx.enterpriseIdentity.profile?.userId ? account : undefined;
    }
    /** Model profiles visible to the current signed-in account. */
    get profiles() {
        return this.currentAccount?.profiles ?? this.empty;
    }
    /**
     * Read the current provider display name resolved from discovery or cache.
     * @returns the synchronized provider display name, falling back to configured displayName.
     */
    providerDisplayName() {
        return this.currentAccount?.providerDisplayName ?? this.config.displayName;
    }
    /**
     * Read the signed-in account's catalog status, including terminal configuration failures.
     *
     * @returns Current catalog status for the active account, or `'signed-out'`.
     */
    catalogStatus() {
        return this.currentAccount?.status ?? 'signed-out';
    }
    /**
     * Wait for the current signed-in account's background startup sync to settle.
     * @returns the startup sync outcome, or `undefined` when no startup sync was scheduled.
     */
    waitForInitialSync() {
        return this.initialSync ?? Promise.resolve(undefined);
    }
    /** Subscribe before initial discovery so a sign-out can invalidate a pending startup response. */
    async start() {
        // The dispatch contract awaits listener returns (parallel); the void event signature cannot express that.
        // oxlint-disable-next-line typescript/no-misused-promises
        this.ctx.on('enterprise-identity/signed-in', profile => this.signIn(profile.userId, 'sign-in'));
        this.ctx.on('enterprise-identity/signed-out', () => {
            if (this.account) {
                this.clearAccount();
                this.notify();
            }
        });
        const profile = this.ctx.enterpriseIdentity.profile;
        if (!profile)
            return;
        const entry = this.ensureAccount(profile.userId);
        if (!entry)
            return;
        await this.hydrateCache(entry.account);
        if (this.currentAccount !== entry.account || this.lifetime.signal.aborted)
            return;
        const startupSync = this.sync('startup');
        this.initialSync = startupSync;
        void startupSync.catch((error) => {
            this.ctx.logger.warn('intranet initial model sync failed', error);
        });
    }
    ensureAccount(userId) {
        if (this.lifetime.signal.aborted || this.ctx.enterpriseIdentity.profile?.userId !== userId)
            return undefined;
        if (this.account?.userId === userId)
            return { account: this.account, created: false };
        const previous = this.account;
        this.clearAccount();
        const account = {
            userId,
            lifetime: new AbortController(),
            profiles: this.empty,
            status: 'never-fetched',
            providerDisplayName: this.config.displayName,
            notifiedNeverFetched: previous !== undefined,
        };
        this.account = account;
        if (previous)
            this.notify();
        return { account, created: true };
    }
    signIn(userId, reason) {
        const entry = this.ensureAccount(userId);
        if (!entry)
            return undefined;
        if (!entry.created)
            return entry.account.inflight?.promise;
        return this.sync(reason);
    }
    isNeverFetched(account) {
        return account.status === 'never-fetched';
    }
    async hydrateCache(account) {
        if (account.cacheChecked || !this.isNeverFetched(account) || this.currentAccount !== account)
            return;
        account.cacheChecked = true;
        const cached = await this.readCacheSafe(account.userId);
        if (this.currentAccount !== account || !this.isNeverFetched(account))
            return;
        if (cached !== undefined) {
            const visible = this.filterAllowedModels(cached.models);
            const cachedName = cached.providerDisplayName ?? this.config.displayName;
            account.profiles = visible.length === 0 ? this.empty : this.buildProfiles(visible, cachedName);
            account.descriptions = descriptionFingerprint(visible);
            account.providerDisplayName = cachedName;
            account.status = 'cached';
            account.notifiedNeverFetched = true;
            this.notify();
        }
    }
    clearAccount() {
        const previous = this.account;
        this.account = undefined;
        this.initialSync = undefined;
        clearTimeout(this.timer);
        this.timer = undefined;
        previous?.lifetime.abort();
    }
    /** Run an explicit probe without publishing its result.
     * @param signal - optional caller cancellation in addition to sign-out and unload.
     * @returns models available to the initiating account.
     */
    discover(signal) {
        return this.discoverCatalog(signal).then(snapshot => snapshot.models);
    }
    discoverCatalog(signal) {
        const signals = [this.lifetime.signal];
        if (this.account)
            signals.push(this.account.lifetime.signal);
        if (signal)
            signals.push(signal);
        const operation = AbortSignal.any(signals);
        const run = Promise.resolve().then(() => this.probe(operation)).then((snapshot) => {
            if (operation.aborted)
                throw new LlmError('intranet model discovery cancelled', 'ABORTED');
            return snapshot;
        });
        this.pending.add(run);
        void run.then(() => this.pending.delete(run), () => this.pending.delete(run));
        return run;
    }
    /**
     * Synchronize the current signed-in account's catalog with the gateway using single-flight deduplication.
     * @param _reason - trigger source initiating or joining the refresh.
     * @param signal - optional caller cancellation; cancelling aborts the shared probe only when no other waiter remains.
     * @returns the shared or caller-cancelled result of refreshing the current account's catalog.
     */
    sync(_reason = 'timer', signal) {
        if (signal?.aborted)
            return Promise.resolve({ status: 'cancelled' });
        const account = this.currentAccount;
        if (!account)
            return Promise.resolve({ status: 'signed-out' });
        if (account.inflight) {
            if (!signal) {
                account.inflight.keepAlive = true;
                return account.inflight.promise;
            }
            return this.awaitManualSignal(account.inflight, signal);
        }
        if (account.status === 'invalid-client-config')
            return Promise.resolve({ status: account.status });
        clearTimeout(this.timer);
        this.timer = undefined;
        const deferred = Promise.withResolvers();
        const inflight = {
            promise: deferred.promise,
            abort: new AbortController(),
            keepAlive: signal === undefined,
            waiters: 0,
        };
        account.inflight = inflight;
        void this.refresh(account, inflight.abort.signal).then(deferred.resolve, deferred.reject);
        return signal ? this.awaitManualSignal(inflight, signal) : inflight.promise;
    }
    awaitManualSignal(inflight, signal) {
        if (signal.aborted)
            return Promise.resolve({ status: 'cancelled' });
        inflight.waiters += 1;
        return new Promise((resolve, reject) => {
            let done = false;
            const release = () => {
                if (done)
                    return;
                done = true;
                signal.removeEventListener('abort', onAbort);
                inflight.waiters -= 1;
            };
            const onAbort = () => {
                release();
                if (!inflight.keepAlive && inflight.waiters === 0)
                    inflight.abort.abort();
                resolve({ status: 'cancelled' });
            };
            signal.addEventListener('abort', onAbort, { once: true });
            inflight.promise.then((outcome) => {
                release();
                resolve(outcome);
            }, (error) => {
                release();
                reject(error instanceof Error ? error : new Error(String(error)));
            });
        });
    }
    refresh(account, manualSignal) {
        const run = this.runRefresh(account, manualSignal).finally(() => {
            this.activeSyncs.delete(run);
        });
        this.activeSyncs.add(run);
        return run;
    }
    async runRefresh(account, manualSignal) {
        const { refreshIntervalMs, probeInitialBackoffMs, probeMaxBackoffMs } = this.config;
        try {
            const result = await this.pull(account, manualSignal);
            if (result.status === 'unavailable') {
                const next = account.retryDelayMs === undefined ? probeInitialBackoffMs : account.retryDelayMs * 2;
                account.retryDelayMs = Math.min(next, probeMaxBackoffMs, refreshIntervalMs);
            }
            else if (result.status !== 'cancelled') {
                delete account.retryDelayMs;
            }
            return result;
        }
        finally {
            delete account.inflight;
            if (this.currentAccount === account && account.status !== 'invalid-client-config') {
                this.timer = setTimeout(() => {
                    void this.sync('timer').catch(() => { this.ctx.logger.error('intranet model refresh failed'); });
                }, account.retryDelayMs ?? refreshIntervalMs);
                this.timer.unref();
            }
        }
    }
    async pull(account, manualSignal) {
        let snapshot;
        try {
            snapshot = await this.discoverCatalog(manualSignal);
        }
        catch (error) {
            if (this.currentAccount !== account)
                return { status: 'superseded' };
            if (!(error instanceof LlmError) || error.code === 'INVALID_CONFIG')
                throw error;
            if (error.code === 'ABORTED') {
                if (this.lifetime.signal.aborted || account.lifetime.signal.aborted)
                    return { status: 'superseded' };
                if (manualSignal?.aborted)
                    return { status: 'cancelled' };
            }
            if (error.failure.status === 401 && error.failure.serverCode === 'client_key_invalid') {
                if (account.status !== 'ok') {
                    account.profiles = this.empty;
                    delete account.descriptions;
                    account.providerDisplayName = this.config.displayName;
                }
                account.status = 'invalid-client-config';
                this.ctx.logger.warn('intranet client configuration is invalid (HTTP 401, client_key_invalid). Contact your administrator.');
                this.notify();
                return { status: account.status };
            }
            if ((error.code === 'MISSING_CREDENTIAL' || error.code === 'INVALID_CREDENTIAL')
                && account.status === 'cached') {
                account.profiles = this.empty;
                delete account.descriptions;
                account.providerDisplayName = this.config.displayName;
                account.status = 'never-fetched';
                account.notifiedNeverFetched = true;
                this.notify();
                return { status: 'unavailable' };
            }
            if (error.code !== 'MISSING_CREDENTIAL' && error.code !== 'INVALID_CREDENTIAL' && error.code !== 'ABORTED') {
                this.ctx.logger.warn(`intranet model discovery failed (${error.code}${error.failure.status === undefined ? '' : `, HTTP ${error.failure.status}`})`);
            }
            if (account.status === 'never-fetched'
                && !account.cacheChecked
                && error.code !== 'MISSING_CREDENTIAL'
                && error.code !== 'INVALID_CREDENTIAL'
                && error.code !== 'ABORTED') {
                account.cacheChecked = true;
                const cached = await this.readCacheSafe(account.userId);
                if (this.currentAccount !== account)
                    return { status: 'superseded' };
                if (cached !== undefined) {
                    const visible = this.filterAllowedModels(cached.models);
                    const cachedName = cached.providerDisplayName ?? this.config.displayName;
                    account.profiles = visible.length === 0 ? this.empty : this.buildProfiles(visible, cachedName);
                    account.descriptions = descriptionFingerprint(visible);
                    account.providerDisplayName = cachedName;
                    account.status = 'cached';
                    account.notifiedNeverFetched = true;
                    this.notify();
                }
            }
            if (this.currentAccount === account
                && error.code !== 'ABORTED'
                && account.status === 'never-fetched'
                && !account.notifiedNeverFetched) {
                account.notifiedNeverFetched = true;
                this.notify();
            }
            return { status: 'unavailable' };
        }
        if (this.currentAccount !== account)
            return { status: 'superseded' };
        const models = snapshot.models;
        const visible = this.filterAllowedModels(models);
        const nextProviderDisplayName = snapshot.providerDisplayName ?? this.config.displayName;
        const profiles = visible.length === 0 ? this.empty : this.buildProfiles(visible, nextProviderDisplayName);
        const { providerId } = this.config;
        const current = catalogSummary(account.profiles.get(providerId));
        const next = catalogSummary(profiles.get(providerId));
        const nextDescriptions = descriptionFingerprint(visible);
        const nameChanged = account.providerDisplayName !== nextProviderDisplayName;
        const changed = !isDeepStrictEqual(current, next)
            || !isDeepStrictEqual(account.descriptions, nextDescriptions)
            || nameChanged;
        const previousStatus = account.status;
        if (previousStatus !== 'ok' || changed) {
            if (changed || previousStatus === 'never-fetched') {
                this.queueCacheWrite(account.userId, models, snapshot.providerDisplayName);
            }
            account.profiles = profiles;
            account.descriptions = nextDescriptions;
            account.providerDisplayName = nextProviderDisplayName;
            account.status = 'ok';
            this.notify();
        }
        return { status: 'ok', modelCount: visible.length };
    }
    queueCacheWrite(userId, models, providerDisplayName) {
        const task = this.writeCacheSafe(userId, models, providerDisplayName).finally(() => {
            this.pendingWrites.delete(task);
        });
        this.pendingWrites.add(task);
    }
    async readCacheSafe(userId) {
        try {
            return await this.cache.readCatalog(userId);
        }
        catch {
            // Invalid user ids are refused by UserModelCache; surface a redacted warning without crashing sync.
            this.ctx.logger.warn(`intranet.cache.corrupted user=${userDigest(userId)} code=INVALID_USER_ID`);
            return undefined;
        }
    }
    async writeCacheSafe(userId, models, providerDisplayName) {
        try {
            await this.cache.writeCatalog(userId, models, providerDisplayName);
        }
        catch (error) {
            const code = typeof error === 'object'
                && error !== null
                && 'code' in error
                && typeof error.code === 'string'
                && error.code.length > 0
                ? error.code
                : 'WRITE_FAILED';
            this.ctx.logger.warn(`intranet.cache.write_failed user=${userDigest(userId)} code=${code}`);
        }
    }
    notify() {
        try {
            this.onCatalogChanged?.();
        }
        catch (_syncFailure) {
            this.ctx.logger.warn('intranet provider registration update failed');
        }
        try {
            this.ctx.emit('llm/models-updated', this.config.providerId);
        }
        catch (_listenerFailure) {
            this.ctx.logger.warn('intranet catalog update listener failed');
        }
    }
    /**
     * Clear account state, abort pending discovery, and wait for probes, active syncs, and cache writes.
     *
     * @returns Resolves after all pending model probes and cache writes have settled, including those from previous sign-ins.
     */
    async dispose() {
        this.clearAccount();
        this.lifetime.abort();
        await Promise.allSettled([...this.pending, ...this.activeSyncs, ...this.pendingWrites]);
    }
}
//# sourceMappingURL=sync-controller.js.map