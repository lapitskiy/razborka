// SPDX-License-Identifier: UNLICENSED
/**
 * Calls to real model providers (OpenAI-compatible `chat/completions`).
 *
 * The functions here know nothing about the client connection: they open the
 * provider request, translate failures into OpenAI-shaped errors and hand the
 * response back. Streaming is a straight pipe of the provider body, so SSE
 * frames, usage chunks and tool-call deltas reach the client unchanged.
 *
 * Never logged or returned: prompts, completions, provider keys.
 */
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { Readable } from 'node:stream';
import { classificationModeProblem } from './config.mjs';
import { providerErrorLog, providerRequestShape, traceEnabled } from './pipeline-log.mjs';

const streamRequestShapes = new WeakMap();

export function streamRequestShape(stream) {
    return streamRequestShapes.get(stream);
}

const MAX_ERROR_BYTES = 64 * 1024;

/**
 * Executes a single HTTP/HTTPS request through an HTTP(S) forward proxy without
 * external packages: plain `http://` targets use standard proxy request-target
 * form, while `https://` targets open a `CONNECT` tunnel and wrap the socket in
 * TLS. Returns a web-standard `Response` compatible with `fetch`.
 */
export function fetchViaProxy(proxyUrlStr, targetUrlStr, init = {}) {
    return new Promise((resolve, reject) => {
        const proxyUrl = new URL(proxyUrlStr);
        const targetUrl = new URL(targetUrlStr);
        const signal = init.signal;
        if (signal?.aborted) {
            reject(signal.reason ?? Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
            return;
        }
        const proxyAuth = proxyUrl.username
            ? `Basic ${Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString('base64')}`
            : undefined;
        const proxyMod = proxyUrl.protocol === 'https:' ? https : http;
        const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80);
        const method = init.method ?? 'GET';
        const reqHeaders = { ...(init.headers ?? {}) };
        const bodyBuf = init.body !== undefined && init.body !== null ? Buffer.from(init.body) : undefined;
        if (bodyBuf && !Object.keys(reqHeaders).some(k => k.toLowerCase() === 'content-length')) {
            reqHeaders['Content-Length'] = String(bodyBuf.byteLength);
        }

        let settled = false;
        const cleanup = [];
        const runCleanup = () => {
            while (cleanup.length > 0) {
                try { cleanup.pop()(); } catch { /* ignore */ }
            }
        };
        const fail = err => {
            if (settled) {
                return;
            }
            settled = true;
            runCleanup();
            reject(err);
        };
        if (signal) {
            const onAbort = () => {
                fail(signal.reason ?? Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
            };
            signal.addEventListener('abort', onAbort, { once: true });
            cleanup.push(() => signal.removeEventListener('abort', onAbort));
        }

        const toResponse = res => {
            if (settled) {
                res.destroy();
                return;
            }
            const status = res.statusCode ?? 502;
            if (init.redirect === 'error' && status >= 300 && status < 400) {
                res.destroy();
                fail(new TypeError('redirect mode is set to error', { cause: new Error('unexpected redirect') }));
                return;
            }
            settled = true;
            const headers = new Headers();
            for (const [k, v] of Object.entries(res.headers)) {
                if (Array.isArray(v)) {
                    for (const item of v) { headers.append(k, item); }
                } else if (typeof v === 'string') {
                    headers.set(k, v);
                }
            }
            if (signal) {
                const onStreamAbort = () => res.destroy();
                signal.addEventListener('abort', onStreamAbort, { once: true });
                res.once('close', () => signal.removeEventListener('abort', onStreamAbort));
            }
            const webStream = status === 204 || status === 304 || method === 'HEAD'
                ? null
                : Readable.toWeb(res);
            resolve(new Response(webStream, { status, statusText: res.statusMessage ?? '', headers }));
        };

        if (targetUrl.protocol === 'http:') {
            const headers = { ...reqHeaders, Host: targetUrl.host };
            if (proxyAuth) {
                headers['Proxy-Authorization'] = proxyAuth;
            }
            const req = proxyMod.request({
                host: proxyUrl.hostname,
                port: proxyPort,
                method,
                path: targetUrl.toString(),
                headers
            }, toResponse);
            cleanup.push(() => req.destroy());
            req.on('error', fail);
            if (bodyBuf) { req.write(bodyBuf); }
            req.end();
            return;
        }

        const targetPort = Number(targetUrl.port) || 443;
        const authority = `${targetUrl.hostname}:${targetPort}`;
        const connectHeaders = { Host: authority };
        if (proxyAuth) {
            connectHeaders['Proxy-Authorization'] = proxyAuth;
        }
        const connectReq = proxyMod.request({
            host: proxyUrl.hostname,
            port: proxyPort,
            method: 'CONNECT',
            path: authority,
            headers: connectHeaders
        });
        cleanup.push(() => connectReq.destroy());
        connectReq.on('error', fail);
        connectReq.on('connect', (res, socket, head) => {
            if (res.statusCode !== 200) {
                socket.destroy();
                fail(new UpstreamError(
                    502,
                    'proxy_rejected',
                    'server_error',
                    res.statusCode === 407
                        ? 'the proxy rejected the gateway proxy credentials (HTTP 407)'
                        : `the proxy refused to tunnel with HTTP ${res.statusCode}`
                ));
                return;
            }
            if (head && head.length > 0) {
                socket.unshift(head);
            }
            const tlsSocket = tls.connect({
                socket,
                servername: targetUrl.hostname
            });
            cleanup.push(() => tlsSocket.destroy());
            tlsSocket.on('error', fail);
            const innerReq = http.request({
                host: targetUrl.hostname,
                port: targetPort,
                method,
                path: `${targetUrl.pathname}${targetUrl.search}`,
                headers: reqHeaders,
                createConnection: () => tlsSocket
            }, toResponse);
            cleanup.push(() => innerReq.destroy());
            innerReq.on('error', fail);
            if (bodyBuf) { innerReq.write(bodyBuf); }
            innerReq.end();
        });
        connectReq.end();
    });
}

/** Chooses proxy transport when `provider.proxy` is configured and default `fetch` is used. */
export function providerFetch(provider, fetchImpl = fetch) {
    if (provider?.proxy && fetchImpl === fetch) {
        return (url, init) => fetchViaProxy(provider.proxy, url, init);
    }
    return fetchImpl;
}

export class UpstreamError extends Error {
    constructor(status, code, type, message, headers = {}) {
        super(message);
        this.name = 'UpstreamError';
        this.status = status;
        this.code = code;
        this.type = type;
        this.headers = headers;
    }
}

/** The key of a provider from the environment, or undefined when it is not set. */
export function providerKey(provider, env = process.env) {
    const value = String(env[provider.keyEnv] ?? '').trim();
    return value || undefined;
}

/** Which referenced key variables are set. Values never leave this function. */
export function keyStatus(config, env = process.env) {
    const status = {};
    for (const provider of Object.values(config.providers)) {
        status[provider.keyEnv] = providerKey(provider, env) !== undefined;
    }
    return status;
}

export async function readLimited(response) {
    if (!response.body) {
        return '';
    }
    const decoder = new TextDecoder();
    let text = '';
    let size = 0;
    try {
        for await (const chunk of response.body) {
            size += chunk.length;
            text += decoder.decode(chunk, { stream: true });
            if (size > MAX_ERROR_BYTES) {
                break;
            }
        }
    } catch {
        // A broken error body still leaves the status to report.
    }
    return text;
}

const CORRUPT_PROVIDER_ERROR_RE = /(unexpected tokens remaining|message header|Some\("|[….]{10,})/i;
export const FRIENDLY_PROVIDER_ERROR_MESSAGE = 'Ошибка соединения с моделью. Нажмите «Повторить снова».';

export function isCorruptProviderError(rawMessage) {
    return typeof rawMessage === 'string' && CORRUPT_PROVIDER_ERROR_RE.test(rawMessage);
}

export function sanitizeProviderErrorMessage(rawMessage) {
    if (typeof rawMessage !== 'string' || !rawMessage.trim()) {
        return FRIENDLY_PROVIDER_ERROR_MESSAGE;
    }
    if (isCorruptProviderError(rawMessage)) {
        return FRIENDLY_PROVIDER_ERROR_MESSAGE;
    }
    return rawMessage.replace(/\s+/g, ' ').trim().slice(0, 500);
}

function normalizeUpstreamError(status, text, key, headers) {
    let message = '';
    try {
        const parsed = JSON.parse(text);
        const raw = parsed?.error?.message ?? parsed?.message ?? parsed?.error;
        message = typeof raw === 'string' ? raw : '';
    } catch {
        message = '';
    }
    if (isCorruptProviderError(message)) {
        message = FRIENDLY_PROVIDER_ERROR_MESSAGE;
    } else {
        message = message.replace(/\s+/g, ' ').trim().slice(0, 500);
    }
    if (key) {
        message = message.split(key).join('[redacted]');
    }
    // The client authenticated to the gateway, not to the provider: a provider
    // 401/403 is the operator's key problem and must not look like the client's.
    if (status === 401 || status === 403) {
        return new UpstreamError(502, 'upstream_auth_failed', 'server_error', 'the provider rejected the gateway credentials');
    }
    if (status === 402) {
        return new UpstreamError(402, 'upstream_insufficient_credits', 'billing_error',
            'Не хватит средств для завершения задачи, она отменена. Выберите более дешёвую или бесплатную (Free) модель.');
    }
    if (status === 429) {
        const retryAfter = headers.get('retry-after');
        return new UpstreamError(429, 'upstream_rate_limited', 'rate_limit_error',
            message || 'the provider rate limit was reached', retryAfter ? { 'Retry-After': retryAfter } : {});
    }
    if (status >= 500) {
        return new UpstreamError(502, 'upstream_error', 'server_error',
            `the provider failed with status ${status}${message ? `: ${message}` : ''}`);
    }
    return new UpstreamError(status, 'upstream_rejected', 'invalid_request_error',
        message || `the provider rejected the request with status ${status}`);
}

const USAGE_FOOTER_RE = /\n*(?:^|\n)---\n\*(?:(?:scout|prep|final|planner|coder) · )?[A-Za-z0-9._:/-]+(?: \((?:flex|fast|default|standard)\))? · in [\d\u00a0 ]+ · out [\d\u00a0 ]+(?: · cache [\d\u00a0 ]+)? · (?:\$[0-9.]+|free · remaining \d+ · limit \d+ · reset \d+)\*\n*/g;

export function stripUsageFooter(text) {
    if (typeof text !== 'string' || !text.includes(' · in ')) {
        return text;
    }
    return text.replace(USAGE_FOOTER_RE, '\n\n').trimEnd();
}

function formatIntWithSpaces(value) {
    return Math.max(0, Math.round(Number(value) || 0))
        .toString()
        .replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

/**
 * Tokens and cost (USD) of one provider call. The chat footer and the billing
 * ledger both use this function, so the number the user sees in the chat is the
 * number that is charged. `source` says where the cost came from: the provider
 * reported it (`provider`), it is computed from the model tariff (`tariff`).
 * `feePercent` is the IDE service fee: it is applied on top of either source.
 * `route.routerFeePercent` is that provider's fee, taken when its credits are bought.
 * The token price is grossed up by 1/(1-r) so the user replaces that fee,
 * and the IDE fee is applied after the gross-up. A billing-level percent remains
 * only as a fallback for a charge that has no provider fee.
 */
export function computeUsageCost(route, usage, billing) {
    const promptTokens = Math.max(0, Number(usage?.prompt_tokens ?? 0));
    const completionTokens = Math.max(0, Number(usage?.completion_tokens ?? 0));
    const cachedTokens = Math.max(0, Number(usage?.prompt_tokens_details?.cached_tokens ?? usage?.cached_tokens ?? 0));
    const uncachedIn = Math.max(0, promptTokens - cachedTokens);
    const costIn = Number(route?.costIn ?? 0);
    const costOut = Number(route?.costOut ?? 0);
    const costCache = Number(route?.costCache ?? 0);
    const rawCost = (uncachedIn / 1000) * costIn
        + (cachedTokens / 1000) * (costCache || costIn)
        + (completionTokens / 1000) * costOut;
    const rate = Number(billing?.usdToRubRate) > 0 ? Number(billing.usdToRubRate) : 85;
    const reportedCost = Number(usage?.cost);
    const reported = Number.isFinite(reportedCost) && reportedCost > 0;
    const feePercent = Number(route?.feePercent ?? 0);
    const feeFactor = Number.isFinite(feePercent) && feePercent > 0 ? 1 + feePercent / 100 : 1;
    const routerFee = Number(route?.routerFeePercent ?? billing?.routerFeePercent ?? 0);
    const routerFactor = Number.isFinite(routerFee) && routerFee > 0 && routerFee < 100
        ? 1 / (1 - routerFee / 100)
        : 1;
    const usd = (reported
        ? reportedCost
        : route?.costCurrency === 'USD' ? rawCost : rawCost / rate) * routerFactor * feeFactor;
    return { promptTokens, completionTokens, cachedTokens, usd, rate, source: reported ? 'provider' : 'tariff' };
}

/** USD per 1M tokens a client is charged: router price, then that provider's credit fee, then the IDE fee. */
export function customerPerMillion(per1k, model, provider, billing) {
    const n = Number(per1k ?? 0);
    if (!Number.isFinite(n) || n <= 0) {
        return 0;
    }
    const feePercent = Number(model?.feePercent ?? 0);
    const feeFactor = Number.isFinite(feePercent) && feePercent > 0 ? 1 + feePercent / 100 : 1;
    const routerFee = Number(provider?.feePercent ?? billing?.routerFeePercent ?? 0);
    const routerFactor = Number.isFinite(routerFee) && routerFee > 0 && routerFee < 100
        ? 1 / (1 - routerFee / 100)
        : 1;
    const rate = Number(billing?.usdToRubRate) > 0 ? Number(billing.usdToRubRate) : 85;
    const usdPer1k = model?.costCurrency === 'USD' ? n : n / rate;
    return Math.round(usdPer1k * 1000 * routerFactor * feeFactor * 1e6) / 1e6;
}

/** Client price list: active chat models, final USD per 1M, with no fee or provider fields. */
export function customerPriceList(config) {
    const billing = config?.billing ?? {};
    const models = [];
    for (const model of config?.models ?? []) {
        if (!model?.id || model.active === false) {
            continue;
        }
        if (model.transport === 'yandex-cls' || String(model.upstream ?? '').startsWith('cls://')) {
            continue;
        }
        const provider = config.providers?.[model.provider];
        const name = typeof model.displayName === 'string' && model.displayName.trim()
            ? model.displayName.trim()
            : model.id;
        models.push({
            id: model.id,
            name,
            input: customerPerMillion(model.costIn, model, provider, billing),
            output: customerPerMillion(model.costOut, model, provider, billing)
        });
    }
    return { models };
}

export function actualServiceTier(value) {
    return ['flex', 'fast', 'default', 'standard'].includes(value) ? value : undefined;
}

export function formatFreeUsageFooter(route, usage, reservation, serviceTier) {
    const { promptTokens, completionTokens, cachedTokens } = computeUsageCost(route, usage, {});
    const spent = Math.max(0, promptTokens - cachedTokens) + completionTokens;
    const remaining = Math.max(0, reservation.remaining - spent);
    const cachePart = cachedTokens > 0 ? ` · cache ${formatIntWithSpaces(cachedTokens)}` : '';
    const tier = actualServiceTier(serviceTier);
    return `\n\n---\n*${route.id}${tier ? ` (${tier})` : ''} · in ${formatIntWithSpaces(promptTokens)} · out ${formatIntWithSpaces(completionTokens)}${cachePart} · free · remaining ${remaining} · limit ${route.tokenLimit} · reset ${reservation.retryAfter}*\n\n`;
}

export function formatUsageFooter(route, usage, billing, serviceTier) {
    const { promptTokens, completionTokens, cachedTokens, usd } = computeUsageCost(route, usage, billing);
    const usdStr = usd > 0 && usd < 0.001 ? usd.toFixed(4) : usd.toFixed(3);
    const prefix = route?.smartRole ? `${route.smartRole} · ${route.id}` : route.id;
    const cachePart = cachedTokens > 0 ? ` · cache ${formatIntWithSpaces(cachedTokens)}` : '';
    const tier = actualServiceTier(serviceTier);
    return `\n\n---\n*${prefix}${tier ? ` (${tier})` : ''} · in ${formatIntWithSpaces(promptTokens)} · out ${formatIntWithSpaces(completionTokens)}${cachePart} · $${usdStr}*\n\n`;
}

function normalizeMessages(messages, stats) {
    if (!Array.isArray(messages)) {
        return messages;
    }
    const system = [];
    const rest = [];
    for (const item of messages) {
        if (!item || typeof item !== 'object') {
            rest.push(item);
            continue;
        }
        let normalized = item.role === 'developer' ? { ...item, role: 'system' } : item;
        if (normalized.role === 'assistant') {
            if (typeof normalized.content === 'string') {
                const cleaned = stripUsageFooter(normalized.content);
                if (cleaned !== normalized.content) {
                    const nextContent = cleaned || (Array.isArray(normalized.tool_calls) && normalized.tool_calls.length > 0 ? null : '');
                    normalized = { ...normalized, content: nextContent };
                }
            } else if (Array.isArray(normalized.content)) {
                normalized = {
                    ...normalized,
                    content: normalized.content.map(part => (part && typeof part === 'object' && typeof part.text === 'string'
                        ? { ...part, text: stripUsageFooter(part.text) }
                        : part))
                };
            }
        }
        if (normalized.role === 'system') {
            system.push(normalized);
        } else {
            rest.push(normalized);
        }
    }
    return repairToolPairs([...system, ...rest], stats);
}

// The provider rejects a tool call without its `tool` answer and a `tool`
// answer without its call, so unpaired halves are dropped before sending.
// `stats` (optional) collects how many assistant turns lost calls and which tools.
function repairToolPairs(messages, stats) {
    const answered = new Set();
    for (const item of messages) {
        if (item?.role === 'tool' && typeof item.tool_call_id === 'string') {
            answered.add(item.tool_call_id);
        }
    }
    const called = new Set();
    const out = [];
    for (const item of messages) {
        if (item?.role === 'assistant' && Array.isArray(item.tool_calls)) {
            const kept = item.tool_calls.filter(call => answered.has(call?.id));
            for (const call of kept) {
                called.add(call.id);
            }
            if (kept.length === item.tool_calls.length) {
                out.push(item);
                continue;
            }
            if (stats) {
                stats.brokenTurns += 1;
                for (const call of item.tool_calls) {
                    if (!answered.has(call?.id)) {
                        stats.lostIds.push(String(call?.id ?? '?'));
                        stats.lostNames.push(String(call?.function?.name ?? '?'));
                    }
                }
            }
            const hasText = typeof item.content === 'string' ? item.content.trim() !== '' : Array.isArray(item.content) && item.content.length > 0;
            if (kept.length > 0) {
                out.push({ ...item, tool_calls: kept });
            } else if (hasText) {
                const { tool_calls: _dropped, ...plain } = item;
                out.push(plain);
            }
            continue;
        }
        if (item?.role === 'tool' && !called.has(item.tool_call_id)) {
            continue;
        }
        out.push(item);
    }
    return out;
}

// Providers (Claude via OpenRouter) reject a history that ends with an assistant
// turn ("assistant message prefilling"). That happens when the client sent tool
// calls without their answers and the repair above dropped them. A neutral user
// turn closes the history. A second broken turn in the same chat means the
// client keeps losing tool answers, so tools are withheld to stop a retry loop.
function closeWithUserTurn(route, payload, stats) {
    const messages = payload.messages;
    const last = messages[messages.length - 1];
    if (!last || last.role !== 'assistant') {
        return;
    }
    const names = [...new Set(stats.lostNames)].join(', ') || 'инструмента';
    const repeated = stats.brokenTurns >= 2;
    const text = repeated
        ? `Ответы инструментов (${names}) не получены уже не в первый раз. Инструменты сейчас недоступны: ответь без них по тому, что уже известно, и прямо скажи, чего не хватило.`
        : `Ответ на вызов ${names} не получен. Не повторяй тот же вызов с теми же параметрами: измени запрос (другие слова, более узкий путь), используй другой инструмент или ответь по тому, что уже известно, и прямо скажи, чего не хватило.`;
    messages.push({ role: 'user', content: text });
    if (repeated) {
        payload.toolsDisabled = true;
    }
    console.error(`[upstream guard] ${route.id}: history ended with assistant; closed with user turn; broken=${stats.brokenTurns} lost=${stats.lostIds.join(',') || '-'} tools=${repeated ? 'off' : 'on'}`);
}

function openRouterAnthropic(route) {
    return /openrouter\.ai/i.test(String(route?.provider?.baseUrl ?? ''))
        && /anthropic\/|claude/i.test(String(route?.upstream ?? ''));
}

function normalizeTools(tools) {
    if (!Array.isArray(tools)) {
        return tools;
    }
    return tools.map(tool => {
        if (!tool || typeof tool !== 'object' || !tool.function || typeof tool.function !== 'object') {
            return tool;
        }
        if (typeof tool.function.description === 'string') {
            return tool;
        }
        return {
            ...tool,
            function: {
                ...tool.function,
                description: typeof tool.function.name === 'string' ? tool.function.name : ''
            }
        };
    });
}

/**
 * The provider request body: the client body with the provider model name, plus
 * the administrator's reasoning effort of the model when one is set. A client
 * that sends its own `reasoning_effort` (or an OpenRouter-style `reasoning`
 * object) is left alone: the explicit request wins over the stored default.
 */
export function upstreamPayload(route, body) {
    const payload = { ...body, model: route.upstream };
    delete payload.medoedFullTools;
    delete payload.medoedSmartModels;
    delete payload.medoedNoHandoff;
    delete payload.medoedTurnIntent;
    // The IDE's chat-turn tag is for the ledger only; the provider never sees it.
    if (typeof payload.user === 'string' && payload.user.startsWith('medoed:')) {
        delete payload.user;
    }
    const repairStats = { brokenTurns: 0, lostIds: [], lostNames: [] };
    if (Array.isArray(body.messages)) {
        payload.messages = normalizeMessages(body.messages, repairStats);
        closeWithUserTurn(route, payload, repairStats);
    }
    if (Array.isArray(body.tools)) {
        payload.tools = normalizeTools(body.tools);
    }
    if (payload.toolsDisabled) {
        delete payload.toolsDisabled;
        delete payload.tools;
        delete payload.tool_choice;
    }
    if (body.stream === true && body.stream_options?.include_usage !== false) {
        payload.stream_options = {
            ...(body.stream_options && typeof body.stream_options === 'object' ? body.stream_options : {}),
            include_usage: true
        };
    }
    if (/openrouter\.ai/i.test(String(route.provider?.baseUrl ?? '')) && !Object.hasOwn(body, 'usage')) {
        payload.usage = { include: true };
    }
    // Anthropic caches only when the request asks for it. OpenRouter applies the
    // breakpoint to the last cacheable block and moves it as the chat grows.
    // Other families already cache a repeated prefix and can reject this field.
    if (openRouterAnthropic(route) && !Object.hasOwn(body, 'cache_control')) {
        payload.cache_control = { type: 'ephemeral' };
    }
    if (route.serviceTier) {
        payload.service_tier = route.serviceTier;
    }
    if (route.maxPrice) {
        payload.provider = { ...(payload.provider && typeof payload.provider === 'object' && !Array.isArray(payload.provider) ? payload.provider : {}), max_price: route.maxPrice };
    }
    const clientChoseEffort = Object.hasOwn(body, 'reasoning_effort') || Object.hasOwn(body, 'reasoning');
    if (route.reasoningEffort && !clientChoseEffort) {
        payload.reasoning_effort = route.reasoningEffort;
    }
    return payload;
}

/**
 * Sends one chat completion to the provider of `route` and returns the fetch
 * Response once the provider has accepted it (2xx). Anything else throws
 * UpstreamError. `controller` is aborted by the caller when the client leaves.
 */
export async function openUpstream({ route, body, controller, timeoutMs, env = process.env, fetchImpl = fetch }) {
    const key = providerKey(route.provider, env);
    if (!key) {
        throw new UpstreamError(503, 'provider_key_missing', 'server_error',
            `the key for provider "${route.providerName}" is not configured (${route.provider.keyEnv})`);
    }
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, timeoutMs);
    const effectiveFetch = providerFetch(route.provider, fetchImpl);
    try {
        let payload = upstreamPayload(route, body);
        let requestBody = JSON.stringify(payload);
        let shape = traceEnabled() ? providerRequestShape(payload) : undefined;
        const send = request => effectiveFetch(`${route.provider.baseUrl}/chat/completions`, {
            method: 'POST',
            headers: {
                ...route.provider.headers,
                'Content-Type': 'application/json',
                Authorization: `${route.provider.authScheme} ${key}`
            },
            body: request,
            signal: controller.signal,
            // A redirect would re-send the request, headers included, elsewhere.
            redirect: 'error'
            });
            let response = await send(requestBody);
            let errorText = response.ok ? '' : await readLimited(response);
            const unavailable = [429, 502, 503, 504].includes(response.status)
            || (response.status === 404 && /no endpoints found/i.test(errorText));
            if (!response.ok && route.serviceTier === 'flex' && route.fallbackToStandard && unavailable && !controller.signal.aborted) {
            providerErrorLog({ user: body.user, route, phase: 'http', status: response.status, message: errorText, shape });
            payload = { ...payload };
            delete payload.service_tier;
            if (payload.provider && typeof payload.provider === 'object' && !Array.isArray(payload.provider)) {
                payload.provider = { ...payload.provider };
                delete payload.provider.max_price;
                if (!Object.keys(payload.provider).length) delete payload.provider;
            }
            requestBody = JSON.stringify(payload);
            shape = traceEnabled() ? providerRequestShape(payload) : undefined;
            response = await send(requestBody);
            errorText = response.ok ? '' : await readLimited(response);
            }
            if (response.ok) {
            if (response.body && shape) streamRequestShapes.set(response.body, shape);
            return response;
        }
        providerErrorLog({ user: body.user, route, phase: 'http', status: response.status, message: errorText, shape });
        if (response.status === 400) {
            const shown = key ? errorText.split(key).join('[redacted]') : errorText;
            console.error(`[upstream 400] ${route.id}: ${shown.slice(0, 1500)}`);
        }
        throw normalizeUpstreamError(response.status, errorText, key, response.headers);
    } catch (error) {
        if (error instanceof UpstreamError) {
            throw error;
        }
        if (timedOut) {
            throw new UpstreamError(504, 'upstream_timeout', 'server_error', 'the provider did not answer in time');
        }
        if (controller.signal.aborted) {
            throw error;
        }
        throw new UpstreamError(502, 'upstream_unreachable', 'server_error', 'the provider could not be reached');
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Classification endpoint: the provider's own URL, or the default path on its
 * base host. A fine-tuned classifier is served at textClassification, a
 * prompt-based one (the route carries a task description) at
 * fewShotTextClassification.
 */
export const classificationEndpoint = (provider, promptBased = false) =>
    provider.clsUrl ?? `${new URL(provider.baseUrl).origin}/foundationModels/v1/${promptBased ? 'fewShotTextClassification' : 'textClassification'}`;

/** Request body: the text alone for a fine-tuned model; a prompt-based one also gets the task and the labels. */
export const classificationBody = (route, text) => (route.taskDescription
    ? { modelUri: route.upstream, text, taskDescription: route.taskDescription, labels: route.labels }
    : { modelUri: route.upstream, text });

/** OpenRouter Decisions API on the same host as the provider's chat base URL. */
export function decisionsEndpoint(provider) {
    return new URL('/api/alpha/decisions', new URL(provider.baseUrl).origin).href;
}

/**
 * One choice question whose options are the configured labels. The task
 * description, when set, is the instruction; otherwise a short default is used.
 */
export function decisionsBody(route, text) {
    const criteria = {};
    for (const label of route.labels ?? []) {
        criteria[label] = null;
    }
    return {
        model: route.upstream,
        state: { text },
        questions: {
            label: {
                type: 'choice',
                instructions: route.taskDescription || 'Pick the single label that best describes the user request.',
                criteria
            }
        }
    };
}

/** Choice probabilities as predictions, or undefined when the reply is not a choice. */
export function parseDecisionAnswers(payload) {
    const answer = payload?.answers?.label;
    if (!answer || answer.type !== 'choice' || typeof answer.choice !== 'string') {
        return undefined;
    }
    const probabilities = answer.probabilities;
    if (probabilities && typeof probabilities === 'object' && !Array.isArray(probabilities)) {
        const predictions = Object.entries(probabilities)
            .filter(([, confidence]) => typeof confidence === 'number' && confidence >= 0 && confidence <= 1)
            .map(([label, confidence]) => ({ label, confidence }))
            .sort((a, b) => b.confidence - a.confidence);
        if (predictions.length > 0) {
            return predictions;
        }
    }
    return typeof answer.confidence === 'number' && answer.confidence >= 0 && answer.confidence <= 1
        ? [{ label: answer.choice, confidence: answer.confidence }]
        : undefined;
}

/** Predictions of a classification reply sorted by confidence, or undefined when the shape is wrong. */
export function parsePredictions(payload) {
    const predictions = payload?.predictions;
    const valid = Array.isArray(predictions) && predictions.length > 0 && predictions.every(item =>
        item && typeof item.label === 'string' && typeof item.confidence === 'number' && item.confidence >= 0 && item.confidence <= 1);
    return valid
        ? predictions.map(({ label, confidence }) => ({ label, confidence })).sort((a, b) => b.confidence - a.confidence)
        : undefined;
}

/**
 * Yandex Text Classification (transport `yandex-cls`, upstream `cls://...`).
 * REST endpoint of the provider host, not /chat/completions: the model URI is
 * the upstream as is, the reply is predictions[{label, confidence}] sorted by
 * confidence. Same key, auth scheme, timeout and error mapping as openUpstream.
 */
export async function openClassification({ route, text, timeoutMs, env = process.env, fetchImpl = fetch, signal }) {
    const key = providerKey(route.provider, env);
    if (!key) {
        throw new UpstreamError(503, 'provider_key_missing', 'server_error',
            `the key for provider "${route.providerName}" is not configured (${route.provider.keyEnv})`);
    }
    const decisions = route.transport === 'openrouter-decisions';
    const modeProblem = !decisions && classificationModeProblem(route.providerName, route.provider.clsUrl, Boolean(route.taskDescription));
    if (modeProblem) {
        throw new UpstreamError(503, 'classifier_misconfigured', 'server_error', modeProblem);
    }
    if ((decisions || route.taskDescription) && !route.labels?.length) {
        throw new UpstreamError(503, 'classifier_no_labels', 'server_error',
            'a prompt-based classifier needs at least one label to choose from');
    }
    const controller = new AbortController();
    const relay = () => controller.abort();
    signal?.addEventListener('abort', relay, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, timeoutMs);
    const effectiveFetch = providerFetch(route.provider, fetchImpl);
    try {
        const response = await effectiveFetch(
            decisions ? decisionsEndpoint(route.provider) : classificationEndpoint(route.provider, Boolean(route.taskDescription)), {
            method: 'POST',
            headers: {
                ...route.provider.headers,
                'Content-Type': 'application/json',
                Authorization: `${route.provider.authScheme} ${key}`
            },
            body: JSON.stringify(decisions ? decisionsBody(route, text) : classificationBody(route, text)),
            signal: controller.signal,
            redirect: 'error'
        });
        if (!response.ok) {
            throw normalizeUpstreamError(response.status, await readLimited(response), key, response.headers);
        }
        const payload = await response.json().catch(() => undefined);
        const predictions = decisions ? parseDecisionAnswers(payload) : parsePredictions(payload);
        if (!predictions) {
            throw new UpstreamError(502, 'classifier_invalid_response', 'server_error', 'the classifier answered with an unexpected shape');
        }
        return predictions;
    } catch (error) {
        if (error instanceof UpstreamError) {
            throw error;
        }
        if (timedOut) {
            throw new UpstreamError(504, 'upstream_timeout', 'server_error', 'the classifier did not answer in time');
        }
        if (signal?.aborted) {
            throw error;
        }
        throw new UpstreamError(502, 'upstream_unreachable', 'server_error', 'the classifier could not be reached');
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', relay);
    }
}

/**
 * Maps predictions to an approved route. Never guesses: an unknown label or a
 * weak top prediction is an explicit error, not a fallback model.
 */
export function pickRoute(predictions, classifier) {
    const top = predictions[0];
    if (top.confidence < classifier.minConfidence) {
        throw new UpstreamError(422, 'classifier_low_confidence', 'invalid_request_error',
            `the classifier is not confident enough (${top.confidence.toFixed(2)})`);
    }
    if (!Object.hasOwn(classifier.labels, top.label)) {
        throw new UpstreamError(422, 'classifier_label_unknown', 'invalid_request_error', 'the classifier returned a label with no approved route');
    }
    return { label: top.label, confidence: top.confidence, modelId: classifier.labels[top.label] };
}

/**
 * One tiny non-streaming request for the admin "test" button. The reply text
 * is not returned: the point is whether the route, key and model name work.
 */
export async function probeModel({ route, timeoutMs, env = process.env, fetchImpl = fetch }) {
    const started = Date.now();
    if (route.transport === 'yandex-cls') {
        try {
            const predictions = await openClassification({ route, text: 'ping', timeoutMs, env, fetchImpl });
            return { ok: true, status: 200, ms: Date.now() - started, usage: null, labels: predictions.length };
        } catch (error) {
            return error instanceof UpstreamError
                ? { ok: false, status: error.status, ms: Date.now() - started, code: error.code, error: error.message }
                : { ok: false, status: 500, ms: Date.now() - started, code: 'probe_failed', error: 'the test request failed' };
        }
    }
    const controller = new AbortController();
    // openUpstream stops its own timer at the response headers; this one also
    // bounds reading the body.
    const bodyTimer = setTimeout(() => controller.abort(), timeoutMs * 2);
    try {
        const response = await openUpstream({
            route,
            body: { messages: [{ role: 'user', content: 'ping' }], max_tokens: 16, stream: false },
            controller,
            timeoutMs,
            env,
            fetchImpl
        });
        const payload = await response.json().catch(() => undefined);
        const ok = Array.isArray(payload?.choices);
        return {
            ok,
            status: response.status,
            ms: Date.now() - started,
            usage: ok ? (payload.usage ?? null) : null,
            error: ok ? undefined : 'the provider answered without choices'
        };
    } catch (error) {
        if (error instanceof UpstreamError) {
            return { ok: false, status: error.status, ms: Date.now() - started, code: error.code, error: error.message };
        }
        return { ok: false, status: 500, ms: Date.now() - started, code: 'probe_failed', error: 'the test request failed' };
    } finally {
        clearTimeout(bodyTimer);
    }
}

const CATALOG_MAX_BYTES = 8 * 1024 * 1024;

/** USD per token, as published by OpenRouter, turned into USD per 1M tokens. */
export function perMillionUsd(perToken) {
    const n = typeof perToken === 'number' ? perToken : Number(perToken);
    if (!Number.isFinite(n) || n < 0 || n > 1) {
        return undefined;
    }
    return Math.round(n * 1_000_000 * 1e8) / 1e8;
}

/**
 * OpenRouter-shaped catalog (`data[].pricing.prompt` / `pricing.completion`,
 * USD per token). Entries without both prices are skipped.
 */
export function pricesFromCatalog(payload) {
    const list = Array.isArray(payload?.data) ? payload.data : [];
    const prices = new Map();
    for (const item of list) {
        if (!item || typeof item.id !== 'string' || !item.pricing || typeof item.pricing !== 'object') {
            continue;
        }
        const inPerMillion = perMillionUsd(item.pricing.prompt ?? item.pricing.input);
        const outPerMillion = perMillionUsd(item.pricing.completion ?? item.pricing.output);
        if (inPerMillion === undefined || outPerMillion === undefined) {
            continue;
        }
        prices.set(item.id, { inPerMillion, outPerMillion });
    }
    return prices;
}

async function readCapped(response, maxBytes) {
    if (!response.body) {
        return '';
    }
    const decoder = new TextDecoder();
    let text = '';
    let size = 0;
    for await (const chunk of response.body) {
        size += chunk.byteLength ?? chunk.length ?? 0;
        if (size > maxBytes) {
            return undefined;
        }
        text += decoder.decode(chunk, { stream: true });
    }
    return text + decoder.decode();
}

async function loadPriceCatalog(provider, timeoutMs, env, fetchImpl) {
    const key = providerKey(provider, env);
    if (!key) {
        return { error: 'the provider key is not set' };
    }
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, timeoutMs);
    try {
        const response = await providerFetch(provider, fetchImpl)(`${String(provider.baseUrl).replace(/\/+$/, '')}/models`, {
            method: 'GET',
            headers: {
                ...(provider.headers ?? {}),
                Accept: 'application/json',
                Authorization: `${provider.authScheme || 'Bearer'} ${key}`
            },
            signal: controller.signal,
            redirect: 'error'
        });
        if (!response.ok) {
            await readLimited(response);
            return { error: `the catalog answered HTTP ${response.status}` };
        }
        const text = await readCapped(response, CATALOG_MAX_BYTES);
        if (text === undefined) {
            return { error: 'the catalog is too large' };
        }
        let payload;
        try {
            payload = JSON.parse(text);
        } catch {
            return { error: 'the catalog is not JSON' };
        }
        const prices = pricesFromCatalog(payload);
        if (prices.size === 0) {
            return { error: 'the catalog has no per-token prices' };
        }
        return { prices };
    } catch {
        return { error: timedOut ? 'the catalog did not answer in time' : 'the catalog could not be reached' };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * In/Out prices for the saved models, taken from each provider's model catalog.
 * The key stays on the server. A model whose catalog has no price is returned
 * with `error` and is left for the administrator to price by hand.
 */
export async function fetchModelPrices({ config, timeoutMs, env = process.env, fetchImpl = fetch }) {
    const groups = new Map();
    const models = [];
    for (const model of config.models ?? []) {
        if (!model?.id) {
            continue;
        }
        if (model.transport === 'yandex-cls' || String(model.upstream ?? '').startsWith('cls://')) {
            models.push({ id: model.id, error: 'this model has no token price catalog' });
            continue;
        }
        const list = groups.get(model.provider) ?? [];
        list.push(model);
        groups.set(model.provider, list);
    }
    for (const [name, list] of groups) {
        const provider = config.providers?.[name];
        const loaded = provider
            ? await loadPriceCatalog(provider, timeoutMs, env, fetchImpl)
            : { error: 'provider is not configured' };
        for (const model of list) {
            const price = loaded.prices?.get(model.upstream);
            models.push(price
                ? { id: model.id, inPerMillion: price.inPerMillion, outPerMillion: price.outPerMillion }
                : { id: model.id, error: loaded.error ?? 'this model is not in the provider catalog' });
        }
    }
    return { models };
}
