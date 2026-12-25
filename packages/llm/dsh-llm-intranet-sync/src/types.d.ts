/** Shared model metadata vocabulary for intranet discovery and its on-disk cache. */
import type { LlmDiscoveredModel } from '@deepseek-ai/dsh-llm';
/** Discovered intranet model metadata including the gateway-provided description. */
export interface IntranetDiscoveredModel extends LlmDiscoveredModel {
    /** User-facing model description supplied by the gateway, when non-empty. */
    description?: string;
}
/** One discovery snapshot carrying the gateway's provider display name beside its models. */
export interface IntranetCatalogSnapshot {
    /** Discovered model metadata in gateway order, de-duplicated by id. */
    models: readonly IntranetDiscoveredModel[];
    /** Gateway-configured provider display name when present and non-empty. */
    providerDisplayName?: string;
}
/** Cached catalog snapshot including the last synchronized provider display name. */
export interface IntranetCatalogCache {
    /** Cached models in gateway order. */
    models: readonly IntranetDiscoveredModel[];
    /** Provider display name synchronized with this listing, when known. */
    providerDisplayName?: string;
}
//# sourceMappingURL=types.d.ts.map