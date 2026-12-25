/** Per-operation enterprise credentials for model discovery and inference. */
import { type EnterpriseIdentity } from '@deepseek-ai/dsh-identity-enterprise';
import { type StreamChunk } from '@deepseek-ai/dsh-llm';
/**
 * Bind each gateway operation to its initiating account and the token used on the wire.
 * @param identity - owner of live user tokens, renewal and sign-out.
 * @returns request-scoped dispatchers for the configured enterprise provider.
 */
export declare function gatewayCredentials(identity: EnterpriseIdentity): {
    accessToken: () => Promise<string>;
    discover: <T>(send: (token: string) => Promise<T>, signal: AbortSignal) => Promise<T>;
    stream: (send: (key: string) => AsyncIterable<StreamChunk>, signal?: AbortSignal) => AsyncGenerator<StreamChunk>;
};
//# sourceMappingURL=gateway-credentials.d.ts.map