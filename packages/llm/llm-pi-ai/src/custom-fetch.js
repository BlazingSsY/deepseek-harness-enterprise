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
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
/** Non-empty credential handed to protocol SDKs that require one for a keyless custom route. */
export const KEYLESS_API_KEY_PLACEHOLDER = 'deepseek-harness-keyless-placeholder';
const BRIDGE_FALLBACK_HEADER = 'x-dsh-bridge-fallback';
/** Read the per-child loopback bridge coordinates when present in the environment. */
function readLocalLlmBridgeConfig() {
    const url = process.env['DSH_LOCAL_LLM_BRIDGE_URL']?.trim();
    const token = process.env['DSH_LOCAL_LLM_BRIDGE_TOKEN']?.trim();
    if (url === undefined || url === '' || token === undefined || token === '')
        return undefined;
    return { url, token };
}
/** Forward one custom-provider request through the loopback bridge without any direct fallback. */
async function bridgeFetch(bridge, request) {
    const payload = JSON.stringify({
        url: request.url,
        method: request.method,
        headers: Object.fromEntries(request.headers.entries()),
        body: request.body === undefined ? null : request.body.toString('base64'),
        tlsInsecureSkipVerify: request.tlsInsecureSkipVerify,
    });
    const response = await globalThis.fetch(bridge.url, {
        method: 'POST',
        redirect: 'manual',
        headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${bridge.token}`,
        },
        body: payload,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    const headers = new Headers(response.headers);
    headers.delete(BRIDGE_FALLBACK_HEADER);
    if (response.body === null) {
        return new Response(null, { status: response.status, statusText: response.statusText, headers });
    }
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
/** Whether an auth header carries the keyless placeholder or an empty value rather than a real credential. */
function isPlaceholderCredential(value) {
    const trimmed = value.trim();
    if (trimmed.length === 0)
        return true;
    const token = trimmed.toLowerCase().startsWith('bearer ')
        ? trimmed.slice(7).trim()
        : trimmed;
    return token === KEYLESS_API_KEY_PLACEHOLDER || token === 'unused';
}
/** Remove placeholder auth headers from a request's header bag when requested. */
function sanitizeHeaders(headers, stripAuthHeaders) {
    if (!stripAuthHeaders)
        return headers;
    for (const name of ['authorization', 'x-api-key', 'x-goog-api-key']) {
        const value = headers.get(name);
        if (value !== null && isPlaceholderCredential(value))
            headers.delete(name);
    }
    return headers;
}
/** Remove placeholder `?key=` query credentials (e.g. Gemini SDK) from outgoing URLs when keyless. */
function sanitizeKeylessUrl(rawUrl, stripAuthHeaders) {
    if (!stripAuthHeaders)
        return rawUrl;
    let parsed;
    try {
        parsed = new URL(rawUrl);
    }
    catch {
        return rawUrl;
    }
    const values = parsed.searchParams.getAll('key');
    if (values.length === 0 || !values.every(isPlaceholderCredential))
        return rawUrl;
    parsed.searchParams.delete('key');
    return parsed.href;
}
/** Convert a Fetch body into a replayable buffer for the `node:https` path. */
async function toBuffer(body) {
    if (body === undefined || body === null)
        return undefined;
    if (typeof body === 'string')
        return Buffer.from(body);
    if (body instanceof URLSearchParams)
        return Buffer.from(body.toString());
    if (body instanceof ArrayBuffer)
        return Buffer.from(body);
    if (ArrayBuffer.isView(body))
        return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    if (body instanceof Blob)
        return Buffer.from(await body.arrayBuffer());
    if (body instanceof ReadableStream)
        return Buffer.from(await new Response(body).arrayBuffer());
    return Buffer.from(await new Response(body).arrayBuffer());
}
/** Build the response headers, dropping framing fields when the body is decompressed here. */
function responseHeaders(rawHeaders, decoded) {
    const headers = new Headers();
    for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
        const name = rawHeaders[index];
        const value = rawHeaders[index + 1];
        /* v8 ignore next -- node:http rawHeaders always contains complete name/value pairs. */
        if (name === undefined || value === undefined)
            continue;
        headers.append(name, value);
    }
    if (decoded) {
        headers.delete('content-encoding');
        headers.delete('content-length');
    }
    return headers;
}
/** Decode a compressed response according to its `content-encoding`, returning whether it was decoded. */
function decodedResponseStream(response) {
    const rawEncoding = response.headers['content-encoding'];
    /* v8 ignore next -- node:http joins duplicate Content-Encoding headers into one string; array form is defensive. */
    const firstEncoding = Array.isArray(rawEncoding) ? rawEncoding[0] : rawEncoding;
    const encoding = typeof firstEncoding === 'string' ? firstEncoding.trim().toLowerCase() : '';
    if (encoding === 'gzip' || encoding === 'x-gzip')
        return { stream: response.pipe(createGunzip()), decoded: true };
    if (encoding === 'deflate')
        return { stream: response.pipe(createInflate()), decoded: true };
    if (encoding === 'br')
        return { stream: response.pipe(createBrotliDecompress()), decoded: true };
    return { stream: response, decoded: false };
}
/** Wrap a Node response stream as a web `ReadableStream`. */
function webBody(stream) {
    return new ReadableStream({
        start(controller) {
            stream.on('data', (chunk) => {
                controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
            });
            stream.once('end', () => { controller.close(); });
            stream.once('error', (error) => { controller.error(error); });
        },
        cancel() {
            stream.destroy();
        },
    });
}
/** Normalize the Fetch abort reason to the error shape callers expect. */
function abortError(signal) {
    const reason = signal.reason;
    if (reason instanceof Error)
        return reason;
    return new DOMException(typeof reason === 'string' ? reason : 'The operation was aborted', 'AbortError');
}
/** Extract a redirect Location header while tolerating Node's string or array forms. */
function locationFromHeader(locationHeader) {
    if (typeof locationHeader === 'string')
        return locationHeader;
    /* v8 ignore next 3 -- node:http delivers Location as a single string; array form is defensive. */
    if (Array.isArray(locationHeader)) {
        const first = locationHeader[0];
        if (typeof first === 'string')
            return first;
    }
    return null;
}
/** One HTTPS exchange without following redirects. */
function httpsExchange(url, method, headers, body, agent, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted === true) {
            reject(abortError(signal));
            return;
        }
        const request = httpsRequest(url, {
            method,
            ...(agent === undefined ? {} : { agent }),
            headers: Object.fromEntries(headers.entries()),
        });
        let activeResponse;
        const onAbort = () => {
            const failure = abortError(signal);
            request.destroy(failure);
            activeResponse?.destroy(failure);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        const cleanup = () => { signal?.removeEventListener('abort', onAbort); };
        request.once('close', cleanup);
        request.once('error', (error) => {
            cleanup();
            reject(error);
        });
        request.once('response', (response) => {
            activeResponse = response;
            /* v8 ignore next -- node:http always sets statusCode on response events. */
            const status = response.statusCode ?? 0;
            /* v8 ignore next -- node:http always sets statusMessage on response events. */
            const statusText = response.statusMessage ?? '';
            const location = locationFromHeader(response.headers.location);
            const bodyless = method === 'HEAD' || status === 204 || status === 205 || status === 304;
            if (bodyless) {
                response.resume();
                response.once('end', cleanup);
                resolve({
                    response: new Response(null, {
                        status,
                        statusText,
                        headers: responseHeaders(response.rawHeaders, false),
                    }),
                    location,
                });
                return;
            }
            const { stream, decoded } = decodedResponseStream(response);
            resolve({
                response: new Response(webBody(stream), {
                    status,
                    statusText,
                    headers: responseHeaders(response.rawHeaders, decoded),
                }),
                location,
            });
        });
        if (body !== undefined)
            request.end(body);
        else
            request.end();
    });
}
/** Normalize a fetch input to its URL string without object stringification. */
function urlString(input) {
    if (typeof input === 'string')
        return input;
    if (input instanceof URL)
        return input.href;
    return input.url;
}
/** HTTPS fetch with per-instance TLS policy and redirects strictly disabled (`manual`) to prevent 3xx SSRF. */
async function httpsFetch(input, init, headers, agent) {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(urlString(input));
    const method = (init?.method ?? request?.method ?? (init?.body === undefined && request?.body === undefined ? 'GET' : 'POST')).toUpperCase();
    const rawBody = init?.body !== undefined ? init.body : request?.body;
    const body = await toBuffer(rawBody);
    const signal = init?.signal ?? request?.signal ?? undefined;
    const currentHeaders = new Headers(headers);
    const { response } = await httpsExchange(url, method, currentHeaders, body, agent, signal);
    return response;
}
/**
 * Build the per-provider/per-request fetch used by model discovery and all
 * protocol streams.
 * @param options - TLS override, placeholder-auth stripping, and base transport.
 * @returns a fetch implementation whose `close()` releases its TLS agent.
 */
export function createCustomProviderFetch(options = {}) {
    const baseFetch = options.baseFetch ?? globalThis.fetch;
    const stripAuthHeaders = options.stripAuthHeaders === true;
    let agent;
    const agentForInsecureTls = () => {
        agent ??= new HttpsAgent({ rejectUnauthorized: false, keepAlive: true });
        return agent;
    };
    const fetchImpl = async (input, init) => {
        const request = input instanceof Request ? input : undefined;
        const headers = new Headers(request?.headers);
        if (init?.headers !== undefined) {
            for (const [name, value] of new Headers(init.headers).entries())
                headers.set(name, value);
        }
        sanitizeHeaders(headers, stripAuthHeaders);
        const effectiveInit = { ...init, headers, redirect: 'manual' };
        const originalUrl = urlString(input);
        const rawUrl = sanitizeKeylessUrl(originalUrl, stripAuthHeaders);
        let parsed;
        try {
            parsed = new URL(rawUrl);
        }
        catch {
            parsed = undefined;
        }
        const rawBody = init?.body !== undefined ? init.body : request?.body;
        const signal = init?.signal ?? request?.signal ?? undefined;
        const method = (init?.method ?? request?.method ?? (rawBody === undefined ? 'GET' : 'POST')).toUpperCase();
        const bridge = readLocalLlmBridgeConfig();
        const bypassBridge = options.allowLocalBridge === false
            && options.trustedDirectOrigin !== undefined
            && parsed?.origin === options.trustedDirectOrigin;
        if (bridge !== undefined && !bypassBridge) {
            const bodyBuffer = await toBuffer(rawBody);
            return await bridgeFetch(bridge, {
                url: rawUrl,
                method,
                headers,
                body: bodyBuffer,
                tlsInsecureSkipVerify: options.tlsInsecureSkipVerify === true,
                signal,
            });
        }
        if (options.tlsInsecureSkipVerify === true && parsed?.protocol === 'https:') {
            return httpsFetch(rawUrl === originalUrl ? input : rawUrl, effectiveInit, headers, agentForInsecureTls());
        }
        if (request !== undefined) {
            let replaced;
            if (rawUrl === originalUrl) {
                replaced = new Request(request, { headers, redirect: 'manual' });
            }
            else {
                const bodyBuffer = await toBuffer(rawBody);
                replaced = new Request(rawUrl, {
                    method,
                    headers,
                    redirect: 'manual',
                    ...(bodyBuffer === undefined ? {} : { body: new Uint8Array(bodyBuffer) }),
                    ...(signal === undefined ? {} : { signal }),
                });
            }
            return baseFetch(replaced, effectiveInit);
        }
        return baseFetch(rawUrl === originalUrl ? input : rawUrl, effectiveInit);
    };
    return Object.assign(fetchImpl, {
        close() {
            const current = agent;
            agent = undefined;
            current?.destroy();
        },
    });
}
//# sourceMappingURL=custom-fetch.js.map