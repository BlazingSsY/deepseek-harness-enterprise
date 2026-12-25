/** Per-operation enterprise credentials for model discovery and inference. */
import { EnterpriseIdentityError } from '@deepseek-ai/dsh-identity-enterprise';
import { LlmError } from '@deepseek-ai/dsh-llm';
import { IntranetDiscoveryError } from "./discovery.js";
/**
 * Bind each gateway operation to its initiating account and the token used on the wire.
 * @param identity - owner of live user tokens, renewal and sign-out.
 * @returns request-scoped dispatchers for the configured enterprise provider.
 */
export function gatewayCredentials(identity) {
    const user = () => identity.profile?.userId;
    const tokenFor = async (owner, signal) => {
        if (signal?.aborted)
            throw new LlmError('intranet request cancelled', 'ABORTED');
        let token;
        try {
            token = await identity.accessToken(signal);
        }
        catch (error) {
            if (!(error instanceof EnterpriseIdentityError))
                throw error;
            const code = error.code === 'network' ? 'DISCOVERY_FAILED' : error.code === 'signed-out' ? 'MISSING_CREDENTIAL' : 'INVALID_CREDENTIAL';
            throw new LlmError('intranet access token is unavailable', code);
        }
        if (signal?.aborted)
            throw new LlmError('intranet request cancelled', 'ABORTED');
        if (!owner || user() !== owner || !token)
            throw new LlmError('intranet account changed', 'MISSING_CREDENTIAL');
        return token;
    };
    async function recover(owner, usedToken, status, code, canRetry, signal) {
        if (signal?.aborted || !owner || user() !== owner)
            return;
        if (status === 403 && (code === 'account_disabled' || code === 'password_change_required')) {
            await identity.invalidateAccessToken(usedToken, code);
            return;
        }
        if (!canRetry || status !== 401 || (code !== 'unauthorized' && code !== 'token_expired'))
            return;
        await identity.invalidateAccessToken(usedToken, code);
        if (signal?.aborted || user() !== owner)
            return;
        const replacement = await tokenFor(owner, signal);
        return replacement === usedToken ? undefined : replacement;
    }
    async function discover(send, signal) {
        const owner = user();
        let usedToken = await tokenFor(owner, signal);
        for (let attempt = 0;; attempt++) {
            try {
                return await send(usedToken);
            }
            catch (error) {
                if (!(error instanceof IntranetDiscoveryError))
                    throw error;
                const next = await recover(owner, usedToken, error.failure.status, error.serverCode, attempt === 0, signal);
                if (!next)
                    throw error;
                usedToken = next;
            }
        }
    }
    async function* stream(send, signal) {
        const owner = user();
        let usedToken = await tokenFor(owner, signal);
        for (let attempt = 0;; attempt++) {
            let replacement;
            let committed = false;
            const prefix = [];
            for await (const chunk of send(usedToken)) {
                if (chunk.type === 'finish' && chunk.reason.kind === 'error') {
                    const { code, status, serverCode } = chunk.reason.failure;
                    if (code === 'AUTH')
                        replacement = await recover(owner, usedToken, status, serverCode, attempt === 0 && !committed, signal);
                    if (replacement)
                        break;
                }
                if (!committed && (chunk.type === 'finish' || chunk.type === 'block-end' || chunk.type === 'tool-call-delta'
                    || ((chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && chunk.text.length > 0))) {
                    committed = true;
                    yield* prefix;
                    prefix.length = 0;
                }
                if (committed)
                    yield chunk;
                else
                    prefix.push(chunk);
            }
            if (!replacement) {
                yield* prefix;
                return;
            }
            usedToken = replacement;
        }
    }
    return { accessToken: () => tokenFor(user()), discover, stream };
}
//# sourceMappingURL=gateway-credentials.js.map