/** Gateway settings and URL validation shared by activation and explicit discovery. */
import z from '@deepseek-ai/schemastery';
import { LlmError } from '@deepseek-ai/dsh-llm';
import { ENTERPRISE_LLM_PROVIDER_ID } from '@deepseek-ai/dsh-identity-enterprise/provider-id';
const settings = {
    providerId: z.string().min(1).default(ENTERPRISE_LLM_PROVIDER_ID),
    displayName: z.string().min(1).default('机载'),
    discoveryTimeoutMs: z.natural().min(1).max(2_147_483_647).default(10_000),
    refreshIntervalMs: z.natural().min(1).max(2_147_483_647).default(180_000),
    probeInitialBackoffMs: z.natural().min(1).max(2_147_483_647).default(5_000),
    probeMaxBackoffMs: z.natural().min(1).max(2_147_483_647).default(1_800_000),
    defaultContextWindow: z.natural().min(1).default(131072),
    defaultMaxTokens: z.natural().min(1).default(16384),
    headers: z.dict(z.string()).default({}),
};
const settingsSchema = z.object(settings);
/** Validate plugin settings and reject unknown fields by name. */
export const Config = z.transform(settingsSchema, (input) => {
    for (const key of Object.keys(input)) {
        if (!Object.hasOwn(settings, key)) {
            throw new z.ValidationError(`intranet sync: unknown field "${key}"`, { path: [key] });
        }
    }
    return settingsSchema(input);
}).default({});
/**
 * Resolve the legacy root/v1 spelling without allowing credentials in a diagnostic URL.
 * @param raw - configured HTTP(S) gateway root or v1 base.
 * @returns the normalized v1 base without a trailing slash.
 */
export function gatewayBase(raw) {
    let url;
    try {
        url = new URL(raw);
    }
    catch (cause) {
        throw new LlmError('intranet gatewayBase must be an absolute HTTP(S) URL', 'INVALID_CONFIG', { cause });
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new LlmError('intranet gatewayBase must use HTTP(S) without URL credentials, query parameters or fragments', 'INVALID_CONFIG');
    }
    const base = url.href.replace(/\/+$/, '');
    return base.endsWith('/v1') ? base : `${base}/v1`;
}
//# sourceMappingURL=config.js.map