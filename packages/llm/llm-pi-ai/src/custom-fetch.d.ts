/**
 * The single HTTP transport choke point for every request this adapter sends
 * on behalf of a user-configured model provider.
 *
 * Two concerns live here and nowhere else in the package:
 *
 * - **Per-provider TLS policy.** A provider that opted into
 *   `tlsInsecureSkipVerify` gets its own `node:https` agent with
 *   `rejectUnauthorized: false`. The agent is attached only to that instance's
 *   requests and destroyed when the instance closes, so the process-wide TLS
 *   trust store is never weakened. Every other request keeps the normal
 *   `globalThis.fetch` transport and its full certificate validation.
 * - **Keyless compatibility.** A local gateway (Ollama, vLLM, SGLang) often
 *   requires no credential, while some protocol SDKs refuse to initialize
 *   without a non-empty key. The adapter can hand them a placeholder and ask
 *   this layer to strip the placeholder `Authorization` / `x-api-key` headers
 *   before the bytes leave the process; explicitly configured real credentials
 *   are preserved.
 *
 * Future local-bridge transports attach here as well: every model discovery
 * and all three protocol streams call `createCustomProviderFetch`, so a bridge
 * only has to recognize its own environment inside this module.
 *
 * @module dsh-llm-pi-ai/custom-fetch
 */
/** Non-empty credential handed to protocol SDKs that require one for a keyless custom route. */
export declare const KEYLESS_API_KEY_PLACEHOLDER = "deepseek-harness-keyless-placeholder";
/** Options selecting the transport policy for one provider/request fetch instance. */
export interface CustomProviderFetchOptions {
    /**
     * Allow a self-signed certificate on this provider's HTTPS endpoint only.
     * Without this, every request uses the process-wide `fetch` with normal TLS
     * verification. When set, only `https:` requests use the per-instance
     * insecure agent; HTTP requests keep the ordinary transport.
     */
    readonly tlsInsecureSkipVerify?: boolean;
    /**
     * Strip the placeholder (or empty) `Authorization` and `x-api-key` headers
     * from outgoing requests. A real, explicitly configured header value is left
     * untouched.
     */
    readonly stripAuthHeaders?: boolean;
    /** Base transport used when no per-provider TLS override applies; defaults to `globalThis.fetch`. */
    readonly baseFetch?: typeof globalThis.fetch;
    /**
     * Opt out of loopback-bridge routing only when paired with an exact
     * `trustedDirectOrigin`. In a bridged host environment omitting this or
     * setting it to `false` without a matching `trustedDirectOrigin` still
     * forces the request through the desktop bridge.
     */
    readonly allowLocalBridge?: boolean;
    /**
     * Exact origin (`protocol + host + port`) permitted to bypass the loopback
     * bridge when `allowLocalBridge` is `false` (for example, an
     * enterprise-managed gateway URL). In a bridged host environment, setting
     * `allowLocalBridge: false` without a matching `trustedDirectOrigin` is
     * ignored and the request is still forced through the loopback bridge.
     */
    readonly trustedDirectOrigin?: string;
}
/** A fetch implementation owned by one provider/request boundary, with explicit connection cleanup. */
export type CustomProviderFetch = typeof globalThis.fetch & {
    /** Destroy any keep-alive agent created for this instance. Safe to call more than once. */
    close(): void;
};
/**
 * Build the per-provider/per-request fetch used by model discovery and all
 * protocol streams.
 * @param options - TLS override, placeholder-auth stripping, and base transport.
 * @returns a fetch implementation whose `close()` releases its TLS agent.
 */
export declare function createCustomProviderFetch(options?: CustomProviderFetchOptions): CustomProviderFetch;
//# sourceMappingURL=custom-fetch.d.ts.map