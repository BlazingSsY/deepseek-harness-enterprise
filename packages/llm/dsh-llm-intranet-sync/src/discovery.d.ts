/** Explicit model-directory probing without route or settings mutation. */
import { LlmError } from '@deepseek-ai/dsh-llm';
import type { IntranetCatalogSnapshot, IntranetDiscoveredModel } from './types.ts';
interface ProbeOptions {
    baseURL: string;
    accessToken: string;
    clientKey: string;
    discoveryTimeoutMs: number;
    headers?: Readonly<Record<string, string>>;
    onInvalidCapability?: (id: string, field: string) => void;
}
/** HTTP status and recognized server error code without endpoint or credential details. */
export declare class IntranetDiscoveryError extends LlmError {
    readonly serverCode?: string | undefined;
    /**
     * @param status - status of the failed gateway response.
     * @param serverCode - recognized error code in its bounded JSON body.
     */
    constructor(status: number, serverCode?: string | undefined);
}
/**
 * Whether a fetch failure chain is a DNS name-resolution failure rather than a refused
 * connection, TLS error, or timeout. Node emits structured `code`s (`ENOTFOUND`,
 * `EAI_AGAIN`, `EAI_NONAME`, undici's `ERR_NAME_NOT_RESOLVED`) while some wrapped
 * getaddrinfo failures carry only the syscall name in the innermost cause's message;
 * only codes and that fixed marker are inspected, never host names or free text.
 * @param error - failure thrown by the gateway transport, possibly wrapping cause chains.
 * @returns whether the failure chain identifies a DNS name-resolution failure.
 */
export declare function isDnsResolutionFailure(error: unknown): boolean;
/**
 * Probe the configured gateway using both credentials and the caller's deadline.
 * @param input - authenticated gateway connection and optional capability warning sink.
 * @param signal - additional cancellation from the caller.
 * @returns models in gateway order retaining the first entry per id, plus the provider display name when configured.
 */
export declare function probeIntranetCatalog(input: ProbeOptions, signal?: AbortSignal): Promise<IntranetCatalogSnapshot>;
/**
 * Probe the configured gateway using both credentials and the caller's deadline.
 * @param input - authenticated gateway connection and optional capability warning sink.
 * @param signal - additional cancellation from the caller.
 * @returns models in gateway order, retaining the first entry for each id.
 */
export declare function probeIntranetModels(input: ProbeOptions, signal?: AbortSignal): Promise<readonly IntranetDiscoveredModel[]>;
export {};
//# sourceMappingURL=discovery.d.ts.map