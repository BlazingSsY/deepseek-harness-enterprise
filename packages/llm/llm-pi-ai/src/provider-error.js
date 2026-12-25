import { readBounded } from "./discovery.js";
import { MODEL_NOT_FOUND_CODE } from "./stream.js";
const statusForCode = new Map([
    ['unauthorized', 401], ['token_expired', 401], ['client_key_invalid', 401], ['account_disabled', 403],
    ['password_change_required', 403], ['model_not_permitted', 403], ['model_not_found', 404], ['upstream_error', 502],
    ['invalid_request', 400], ['service_unavailable', 503],
]);
const maxErrorSize = 64 * 1024;
function errorDetail(value) {
    if (!value || typeof value !== 'object' || !('error' in value))
        return;
    const detail = value.error;
    if (detail && typeof detail === 'object' && 'code' in detail && typeof detail.code === 'string')
        return detail.code;
}
function httpFailure(status, serverCode) {
    let code = 'INVALID_REQUEST';
    if (serverCode === 'model_not_permitted' || serverCode === 'model_not_found')
        code = MODEL_NOT_FOUND_CODE;
    else if (status === 401 || status === 403)
        code = 'AUTH';
    else if (status === 429)
        code = 'RATE_LIMIT';
    else if (status === 408)
        code = 'TIMEOUT';
    else if (status >= 500)
        code = 'SERVER';
    return {
        code, status,
        message: serverCode === undefined ? `Provider request failed (HTTP ${status})` : `Provider returned ${serverCode}`,
        ...serverCode === undefined ? {} : { serverCode },
    };
}
/**
 * Consume a gateway HTTP error without exposing its endpoint, message or credentials.
 * @param response - non-success response to a credential-bound request.
 * @returns the HTTP status and safe error code. Future 401 codes mean unauthorized.
 */
export async function readGatewayHttpFailure(response) {
    let code;
    try {
        code = errorDetail(JSON.parse(await readBounded(response, 'gateway', maxErrorSize)));
    }
    catch (_unreadableBody) {
        // The HTTP status still describes an oversized, malformed or interrupted response.
    }
    if (code && !statusForCode.has(code))
        code = response.status === 401 ? 'unauthorized' : undefined;
    return httpFailure(response.status, code || undefined);
}
function appendBounded(prefix, suffix) {
    if (prefix !== undefined && prefix.length + suffix.length <= maxErrorSize)
        return prefix + suffix;
}
/** Observe complete SSE events on the SDK's own stream, with one bounded event in memory. */
function observeSse(inspect) {
    const decoder = new TextDecoder();
    let line = '';
    let data = '';
    let endedWithCR = false;
    function feed(fragment) {
        if (!fragment)
            return;
        if (endedWithCR && fragment.startsWith('\n'))
            fragment = fragment.slice(1);
        endedWithCR = fragment.endsWith('\r');
        const lines = fragment.split(/\r\n|[\r\n]/);
        for (const [index, part] of lines.entries()) {
            line = appendBounded(line, part);
            if (index === lines.length - 1)
                break;
            if (line === '') {
                if (data?.includes('"error"')) {
                    try {
                        inspect(JSON.parse(data));
                    }
                    catch (_invalidJson) { /* The SDK reports malformed stream data. */ }
                }
                data = '';
            }
            else if (line === undefined) {
                data = undefined;
            }
            else if (line.startsWith('data:')) {
                data = appendBounded(data, line.slice(5) + '\n');
            }
            line = '';
        }
    }
    return new TransformStream({
        transform(bytes, controller) {
            feed(decoder.decode(bytes, { stream: true }));
            controller.enqueue(bytes);
        },
    });
}
/**
 * Recognize top-level error frames on a single OpenAI completion attempt. The
 * SDK can throw before pi-ai invokes the parsed-event hook.
 * @param credentialBound - limit gateway credentials to the original endpoint and sanitize its HTTP failures.
 * @param baseFetch - underlying transport for the request; defaults to `globalThis.fetch`.
 * @returns fetch and parsed-event hooks, plus the first structured failure they observed.
 */
export function observeOpenAIErrors(credentialBound, baseFetch = globalThis.fetch) {
    let failure;
    function inspect(frame) {
        if (frame === null || typeof frame !== 'object' || !('error' in frame))
            return false;
        const code = errorDetail(frame);
        const status = code === undefined ? undefined : statusForCode.get(code);
        failure ??= status === undefined
            ? { code: 'PI_AI_ERROR', message: 'Provider returned an error frame' }
            : httpFailure(status, code);
        return true;
    }
    const observe = async (input, init) => {
        const response = await baseFetch(input, credentialBound ? { ...init, redirect: 'error' } : init);
        if (!response.ok && credentialBound) {
            failure = await readGatewayHttpFailure(response);
            return new Response(null, { status: response.status });
        }
        if (!response.ok || !response.body || !/^text\/event-stream\b/i.test(response.headers.get('content-type') ?? ''))
            return response;
        return new Response(response.body.pipeThrough(observeSse(inspect)), response);
    };
    return {
        fetch: observe,
        get failure() { return failure; },
        onProviderStreamEvent(frame) {
            if (inspect(frame))
                throw new Error('Provider returned an error frame');
        },
    };
}
//# sourceMappingURL=provider-error.js.map