/** Per-user on-disk cache of the last successful intranet model listing. */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write';
import { dshCachePath } from '@deepseek-ai/dsh-home-paths';
/** Allowed character set and length bound for user ids used as cache file stems. */
export const SAFE_USER_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const CACHE_SCHEMA_VERSION = 1;
const CACHE_SUBDIR = 'intranet-models';
function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function own(record, key) {
    return Object.hasOwn(record, key) ? record[key] : undefined;
}
function isPositiveInteger(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
function userDigest(userId) {
    return createHash('sha256').update(userId).digest('hex').slice(0, 12);
}
function errorCode(error) {
    if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' && error.code.length > 0) {
        return error.code;
    }
    return 'READ_ERROR';
}
function resolveUserCachePath(userId, dshHome) {
    if (!SAFE_USER_ID_RE.test(userId) || userId === '.' || userId === '..') {
        throw new Error('intranet model cache: invalid userId');
    }
    const dir = resolve(dshCachePath(dshHome === undefined ? {} : { dshHome }, CACHE_SUBDIR));
    const file = resolve(dir, `${userId}.json`);
    if (dirname(file) !== dir) {
        throw new Error('intranet model cache: invalid cache path');
    }
    return file;
}
function sanitizeModel(value) {
    if (!isPlainObject(value))
        return undefined;
    const id = own(value, 'id');
    if (typeof id !== 'string' || id.length === 0)
        return undefined;
    const name = own(value, 'name');
    if (name !== undefined && (typeof name !== 'string' || name.length === 0))
        return undefined;
    const contextWindow = own(value, 'contextWindow');
    if (contextWindow !== undefined && !isPositiveInteger(contextWindow))
        return undefined;
    const maxTokens = own(value, 'maxTokens');
    if (maxTokens !== undefined && !isPositiveInteger(maxTokens))
        return undefined;
    const rawModalities = own(value, 'inputModalities');
    let inputModalities = ['text'];
    if (rawModalities !== undefined) {
        if (!Array.isArray(rawModalities))
            return undefined;
        const validated = [];
        for (const item of rawModalities) {
            if (typeof item !== 'string' || (item !== 'text' && item !== 'image'))
                return undefined;
            validated.push(item);
        }
        inputModalities = validated;
    }
    const rawDescription = own(value, 'description');
    if (rawDescription !== undefined && typeof rawDescription !== 'string')
        return undefined;
    const description = rawDescription?.trim();
    const reasoning = own(value, 'reasoning');
    if (reasoning !== undefined && typeof reasoning !== 'boolean')
        return undefined;
    return {
        id,
        ...name === undefined ? {} : { name },
        ...contextWindow === undefined ? {} : { contextWindow },
        ...maxTokens === undefined ? {} : { maxTokens },
        inputModalities,
        ...description === undefined || description.length === 0 ? {} : { description: description.slice(0, 500) },
        ...reasoning === undefined ? {} : { reasoning },
    };
}
function dedupeSanitizedModels(models) {
    const seen = new Set();
    const result = [];
    for (const model of models) {
        if (seen.has(model.id))
            continue;
        seen.add(model.id);
        result.push({
            id: model.id,
            ...model.name === undefined ? {} : { name: model.name },
            ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
            ...model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens },
            inputModalities: [...model.inputModalities ?? ['text']],
            ...model.description === undefined ? {} : { description: model.description },
            ...model.reasoning === undefined ? {} : { reasoning: model.reasoning },
        });
    }
    return result;
}
function normalizeProviderDisplayName(value) {
    if (value === undefined)
        return undefined;
    if (typeof value !== 'string')
        return null;
    const trimmed = value.trim();
    return trimmed.length === 0 ? null : trimmed.slice(0, 40);
}
function parseCachePayload(parsed) {
    if (!isPlainObject(parsed))
        return undefined;
    if (own(parsed, 'schema') !== CACHE_SCHEMA_VERSION)
        return undefined;
    const rawModels = own(parsed, 'models');
    if (!Array.isArray(rawModels))
        return undefined;
    const models = [];
    for (const item of rawModels) {
        const model = sanitizeModel(item);
        if (model === undefined)
            return undefined;
        models.push(model);
    }
    const providerDisplayName = normalizeProviderDisplayName(own(parsed, 'providerDisplayName'));
    if (providerDisplayName === null)
        return undefined;
    return {
        models: dedupeSanitizedModels(models),
        ...providerDisplayName === undefined ? {} : { providerDisplayName },
    };
}
/** Persists each user's last successful model listing in an isolated, owner-only JSON file. */
export class UserModelCache {
    logger;
    dshHome;
    writes = new Map();
    /**
     * @param logger - optional warning sink for corrupted cache files.
     * @param dshHome - optional Harness home override; omission resolves `$DSH_HOME` dynamically per operation.
     */
    constructor(logger, dshHome) {
        this.logger = logger;
        this.dshHome = dshHome;
    }
    /**
     * Read the cached catalog snapshot for `userId`, returning `undefined` when absent or corrupted.
     * @param userId - enterprise user identifier validated against {@link SAFE_USER_ID_RE}.
     * @returns the cached models and synchronized provider display name, or `undefined` if no valid cache exists.
     * @throws when `userId` fails path-traversal validation.
     */
    async readCatalog(userId) {
        const file = resolveUserCachePath(userId, this.dshHome);
        let raw;
        try {
            raw = await readFile(file, 'utf8');
        }
        catch (error) {
            const code = errorCode(error);
            if (code === 'ENOENT')
                return undefined;
            this.logger?.warn(`intranet.cache.corrupted user=${userDigest(userId)} code=${code}`);
            return undefined;
        }
        let parsed;
        try {
            parsed = JSON.parse(raw);
        }
        catch {
            // Omit raw parser messages so file contents never reach Host logs.
            this.logger?.warn(`intranet.cache.corrupted user=${userDigest(userId)} code=INVALID_JSON`);
            return undefined;
        }
        const snapshot = parseCachePayload(parsed);
        if (snapshot === undefined) {
            this.logger?.warn(`intranet.cache.corrupted user=${userDigest(userId)} code=INVALID_FORMAT`);
            return undefined;
        }
        return snapshot;
    }
    /**
     * Read the cached model listing for `userId`, returning `undefined` when absent or corrupted.
     * @param userId - enterprise user identifier validated against {@link SAFE_USER_ID_RE}.
     * @returns the cached models in gateway order, or `undefined` if no valid cache exists.
     * @throws when `userId` fails path-traversal validation.
     */
    async read(userId) {
        return (await this.readCatalog(userId))?.models;
    }
    /**
     * Atomically persist `models` and the synchronized provider display name for `userId` with `0600` file
     * and `0700` directory permissions. Concurrent writes for the same user serialize in submission order;
     * distinct users write independently.
     * @param userId - enterprise user identifier validated against {@link SAFE_USER_ID_RE}.
     * @param models - discovered models to store without credentials or gateway URLs.
     * @param providerDisplayName - gateway-configured provider display name synchronized with `models`, when known.
     * @throws when `userId` fails path-traversal validation or the atomic replacement fails.
     */
    async write(userId, models, providerDisplayName) {
        const file = resolveUserCachePath(userId, this.dshHome);
        const normalizedName = normalizeProviderDisplayName(providerDisplayName);
        const payload = `${JSON.stringify({
            schema: CACHE_SCHEMA_VERSION,
            ...normalizedName === undefined || normalizedName === null ? {} : { providerDisplayName: normalizedName },
            models: dedupeSanitizedModels(models),
        })}\n`;
        const previous = this.writes.get(file) ?? Promise.resolve();
        const writeTask = previous.catch(() => undefined).then(() => writeFileAtomic(file, payload, { mode: 0o600, dirMode: 0o700 }));
        const settled = writeTask.then(() => { if (this.writes.get(file) === settled)
            this.writes.delete(file); }, () => { if (this.writes.get(file) === settled)
            this.writes.delete(file); });
        this.writes.set(file, settled);
        await writeTask;
    }
    /**
     * Atomically persist one catalog snapshot for `userId`.
     * @param userId - enterprise user identifier validated against {@link SAFE_USER_ID_RE}.
     * @param models - discovered models to store without credentials or gateway URLs.
     * @param providerDisplayName - gateway-configured provider display name synchronized with `models`, when known.
     * @throws when `userId` fails path-traversal validation or the atomic replacement fails.
     */
    async writeCatalog(userId, models, providerDisplayName) {
        return this.write(userId, models, providerDisplayName);
    }
}
//# sourceMappingURL=model-cache.js.map