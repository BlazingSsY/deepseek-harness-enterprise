/**
 * Answering "which models can this provider serve?" for the configuration
 * surface's "fetch available models" action.
 *
 * A route the installed pi-ai catalog ships is answered **from that catalog**,
 * with no network call at all: pi-ai's registry is the authoritative list for
 * its own providers, and it carries the capacities a listing endpoint would
 * not disclose. Only a route the catalog does not describe — a gateway, a
 * self-hosted server — is interrogated over the wire.
 *
 * Neither path is a catalog refresh. Nothing here is stored: the request
 * carries a draft the user is still editing, and the reply is candidate
 * metadata the surface offers for adoption. `cordis.patch.yml` remains the only
 * thing that decides what a route serves.
 *
 * OpenAI-compatible, Anthropic Messages, and Gemini protocols are interrogated
 * through their native model-listing endpoints. The OpenAI and Anthropic parser
 * accepts the standard `data` array and the enriched `models` map some
 * compatible gateways expose; Gemini replies with its own `models` array.
 * Every other protocol reports that it cannot be interrogated so the surface
 * falls back to hand-entry rather than guessing its response fields.
 *
 * @module dsh-llm-pi-ai/discovery
 */
import type { LlmDiscoveredModel, LlmModelDiscoveryOperation } from '@deepseek-ai/dsh-llm';
declare module '@deepseek-ai/dsh-llm/types' {
    interface LlmModelDiscoveryRequest {
        /**
         * Skip TLS certificate verification for this draft interrogation only.
         * Used by the custom-model editor when the provider is not saved yet.
         */
        tlsInsecureSkipVerify?: boolean;
    }
}
/**
 * Tail marker the client appends to `provider` when a draft probe needs the
 * per-provider TLS override. The Remote request codec strips undeclared fields,
 * so this marker carries the draft toggle across that boundary without
 * changing the shared LLM discovery contract.
 */
export declare const TLS_DISCOVERY_PROVIDER_MARKER = "\0dsh-tls-insecure-skip-verify";
/**
 * Split the draft TLS marker from a discovery request's provider route.
 * @param provider - Encoded provider route, optionally carrying the draft TLS marker.
 * @returns the decoded provider route and optional TLS override flag.
 */
export declare function decodeDiscoveryProvider(provider: string | undefined): {
    provider?: string;
    tlsInsecureSkipVerify?: boolean;
};
/**
 * Read a reply body, refusing one that outgrows the ceiling. A declared length
 * is checked first so an honest server is turned away without transferring
 * anything; the accumulated total is what actually enforces the bound, because
 * a server that under-declares (or streams) tells us nothing up front.
 */
export declare function readBounded(response: Response, url: string, limit?: number): Promise<string>;
/**
 * Read one supported model-listing reply. The standard `data` array takes
 * precedence when both supported formats are present. An enriched `models`
 * map uses each property key as the endpoint-facing id; its nested `id` is
 * only a fallback for an empty key because gateways may put a canonical model
 * identity there instead of the alias they accept on requests. Only
 * object-valued map entries are models; primitive properties are ignored
 * because they may be directory metadata rather than model records.
 *
 * Entries without a usable id are skipped rather than failing the whole
 * interrogation: a single malformed row should not deny the user the rest of
 * a working endpoint's catalog. Missing names fall back to the adopted id so
 * the Web form receives a complete human-readable row.
 */
export declare function readListing(body: unknown, onInvalidCapability?: (id: string, field: string) => void): LlmDiscoveredModel[];
/** Host-owned profile inputs that a configuration draft deliberately omits. */
export interface StoredModelDiscoveryProfile {
    /** Deployment headers configured on the named route. */
    readonly headers: Readonly<Record<string, string>> | undefined;
    /** Resolve the named route's credential only when the draft carries none. */
    readonly resolveApiKey: () => Promise<string | undefined>;
    /** Whether the stored route opted into skipping TLS verification on its own HTTPS requests. */
    readonly tlsInsecureSkipVerify?: boolean;
}
/**
 * Interrogate one draft provider endpoint for the models it advertises.
 * @param request - the endpoint, protocol, and one-shot credential to use.
 * @param storedProfile - Host-owned headers and lazy credential resolution for
 *   the named route. It is read only on the path that reaches the network; the
 *   credential is resolved only when the draft carries none.
 * @returns the advertised models in endpoint order.
 * @throws LlmError when the protocol has no readable listing, the endpoint
 *   refuses or fails the request, or the reply is not a model listing.
 */
export declare function discoverModels(request: LlmModelDiscoveryOperation, storedProfile?: () => StoredModelDiscoveryProfile | undefined): Promise<readonly LlmDiscoveredModel[]>;
//# sourceMappingURL=discovery.d.ts.map