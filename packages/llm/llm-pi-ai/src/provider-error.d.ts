/** Preserve structured OpenAI errors before the SDK formats them as display text. */
import type { LlmFailure } from '@deepseek-ai/dsh-llm';
/**
 * Consume a gateway HTTP error without exposing its endpoint, message or credentials.
 * @param response - non-success response to a credential-bound request.
 * @returns the HTTP status and safe error code. Future 401 codes mean unauthorized.
 */
export declare function readGatewayHttpFailure(response: Response): Promise<LlmFailure>;
/**
 * Recognize top-level error frames on a single OpenAI completion attempt. The
 * SDK can throw before pi-ai invokes the parsed-event hook.
 * @param credentialBound - limit gateway credentials to the original endpoint and sanitize its HTTP failures.
 * @param baseFetch - underlying transport for the request; defaults to `globalThis.fetch`.
 * @returns fetch and parsed-event hooks, plus the first structured failure they observed.
 */
export declare function observeOpenAIErrors(credentialBound: boolean, baseFetch?: typeof fetch): {
    fetch: typeof fetch;
    readonly failure: LlmFailure | undefined;
    onProviderStreamEvent(frame: unknown): void;
};
//# sourceMappingURL=provider-error.d.ts.map