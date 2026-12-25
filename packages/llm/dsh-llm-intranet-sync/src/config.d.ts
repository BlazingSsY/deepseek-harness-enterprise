/** Gateway settings and URL validation shared by activation and explicit discovery. */
import z from '@deepseek-ai/schemastery';
/** Timing and model defaults for the embedded enterprise gateway. */
export interface IntranetSyncConfig {
    /** Unique route id; defaults to intranet. */
    providerId?: string;
    /** Selector label; defaults to 机载. */
    displayName?: string;
    /** Complete discovery deadline in milliseconds; defaults to 10000. */
    discoveryTimeoutMs?: number;
    /** Interval between catalog refreshes in milliseconds; defaults to 180000 (3 minutes). */
    refreshIntervalMs?: number;
    /** Initial probe backoff in milliseconds; defaults to 5000. */
    probeInitialBackoffMs?: number;
    /** Maximum probe backoff in milliseconds; defaults to 1800000. */
    probeMaxBackoffMs?: number;
    /** Context capacity when neither discovery nor embedded capabilities specify it; defaults to 131072. */
    defaultContextWindow?: number;
    /** Output capacity when neither discovery nor embedded capabilities specify it; defaults to 16384. */
    defaultMaxTokens?: number;
    /** Deployment-owned headers for discovery and inference. Enterprise credentials take precedence. */
    headers?: Record<string, string>;
}
/** Validate plugin settings and reject unknown fields by name. */
export declare const Config: z<{
    providerId?: string | null;
    displayName?: string | null;
    discoveryTimeoutMs?: number | null;
    refreshIntervalMs?: number | null;
    probeInitialBackoffMs?: number | null;
    probeMaxBackoffMs?: number | null;
    defaultContextWindow?: number | null;
    defaultMaxTokens?: number | null;
    headers?: import("@deepseek-ai/cosmokit").Dict<string, string> | null;
} & import("@deepseek-ai/cosmokit").Dict, Schemastery.ObjectT<NoInfer<{
    providerId: z<string, string, "defined">;
    displayName: z<string, string, "defined">;
    discoveryTimeoutMs: z<number, number, "defined">;
    refreshIntervalMs: z<number, number, "defined">;
    probeInitialBackoffMs: z<number, number, "defined">;
    probeMaxBackoffMs: z<number, number, "defined">;
    defaultContextWindow: z<number, number, "defined">;
    defaultMaxTokens: z<number, number, "defined">;
    headers: z<import("@deepseek-ai/cosmokit").Dict<string, string>, import("@deepseek-ai/cosmokit").Dict<string, string>, "defined">;
}>>, "defined">;
/**
 * Resolve the legacy root/v1 spelling without allowing credentials in a diagnostic URL.
 * @param raw - configured HTTP(S) gateway root or v1 base.
 * @returns the normalized v1 base without a trailing slash.
 */
export declare function gatewayBase(raw: string): string;
//# sourceMappingURL=config.d.ts.map