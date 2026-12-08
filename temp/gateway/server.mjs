// SPDX-License-Identifier: UNLICENSED
/**
 * Minimal OpenAI-compatible mock LLM gateway.
 *
 * Purpose: integration target for Theia AI in the closed prototype experiment.
 * It answers in the OpenAI Chat Completions shape, streams over SSE, can return a
 * function call and can simulate failures and slow streams.
 *
 * Model ids that match the registry (see config.mjs) are forwarded to the real
 * provider; every other id is answered by the mock, so the mock models keep
 * working for tests.
 *
 * Deliberate limitations:
 *  - No persistence of usage, no billing, no auth provider: one static key is
 *    compared only when GATEWAY_REQUIRE_AUTH=1.
 *  - Requests are logged WITHOUT prompts, header values or keys on purpose.
 */
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { checkAll } from './check.mjs';
import { createRateLimiter } from './ratelimit.mjs';
import { SupportRateLimitError } from './support-pg.mjs';
import { BLOG_ICONS, parseGeneratedPost } from './blog.mjs';
import { ConfigError, SMART_ROLES, canonicalSmartRole, createConfigStore } from './config.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { createBilling, createMemoryStore, deriveTurnId, estimateReserveUsd, usdString, verifyUser } from './billing.mjs';
import { createCbrRateUpdater } from './cbr-rate.mjs';
import { createYooKassa } from './yookassa.mjs';
import { smartClassifierInput } from './smart-classify.mjs';
import { HUMAN_DONE_ASK, humanDoneBody, humanDoneSource } from './human-done.mjs';
import { shortLimitOf, shortenToLimit } from './short-answer.mjs';
import { createLeakDrain, stripLeakedToolCall } from './leaked-tool.mjs';
import { chatFolder, continuationIds, pipelineLog, promptLog, providerErrorLog, setTraceUser, stepLog, traceToolContinuation, withTrace } from './pipeline-log.mjs';
import { withStepNudge } from './step-nudge.mjs';
import { maskToolResults } from './secret-mask.mjs';
import { compressHistory, resolveContextMode } from './context-compress.mjs';
import { commonText, roleText, withRolePrompt } from './role-prompt.mjs';
import { UpstreamError, actualServiceTier, computeUsageCost, customerPriceList, fetchModelPrices, formatFreeUsageFooter, formatUsageFooter, keyStatus, openClassification, openUpstream, pickRoute, probeModel, sanitizeProviderErrorMessage, streamRequestShape } from './upstream.mjs';

const HOST = process.env.GATEWAY_HOST ?? '0.0.0.0';
const PORT = Number(process.env.GATEWAY_PORT ?? 8080);
const REQUIRE_AUTH = process.env.GATEWAY_REQUIRE_AUTH === '1';
const API_KEY = process.env.GATEWAY_API_KEY ?? '';
const LOG_ENABLED = process.env.GATEWAY_LOG_REQUESTS !== '0';
// Diagnostics stay off unless explicitly enabled: the statistics endpoint must
// not exist in a production configuration. Tests opt in with
// GATEWAY_ENABLE_DIAGNOSTICS=1.
const DIAGNOSTICS_ENABLED = process.env.GATEWAY_ENABLE_DIAGNOSTICS === '1';
// Real prompts carry file context, so the limit is far above a chat message.
const MAX_BODY_BYTES = Number(process.env.GATEWAY_MAX_BODY_BYTES ?? 8 * 1024 * 1024);
const BODY_READ_TIMEOUT_MS = Number(process.env.GATEWAY_BODY_TIMEOUT_MS ?? 30_000);
const MAX_ADMIN_BODY_BYTES = 64 * 1024;
// The admin API requires a long random key.
const ADMIN_KEY = process.env.GATEWAY_ADMIN_KEY ?? '';
const ADMIN_ENABLED = ADMIN_KEY.length >= 24;
const CONFIG_FILE = process.env.GATEWAY_CONFIG_FILE ?? '/data/config.json';
const ALLOW_INSECURE_UPSTREAM = process.env.GATEWAY_ALLOW_INSECURE_UPSTREAM === '1';
const UPSTREAM_TIMEOUT_MS = Number(process.env.GATEWAY_UPSTREAM_TIMEOUT_MS ?? 60_000);
// One probe of "check everything" must not hold the admin page for a full chat timeout.
const CHECK_TIMEOUT_MS = Math.min(UPSTREAM_TIMEOUT_MS, 30_000);

// Prepaid balances live in PostgreSQL (BILLING_PG_*). Without them the gateway runs unmetered
// (mock, remote runtimes, local checks). `BILLING_STORE=memory` is for tests and needs diagnostics on.
const ledger = await createLedger();

async function createLedger() {
    const minBalanceUsd = Number(process.env.BILLING_MIN_BALANCE_USD ?? 0) || 0;
    if (process.env.BILLING_STORE === 'memory' && DIAGNOSTICS_ENABLED) {
        return createBilling({ store: createMemoryStore(), minBalanceUsd });
    }
    if (!process.env.BILLING_PG_HOST) {
        return null;
    }
    const { createPgStore } = await import('./ledger-pg.mjs');
    const store = await createPgStore({
        host: process.env.BILLING_PG_HOST,
        port: Number(process.env.BILLING_PG_PORT ?? 5432),
        user: process.env.BILLING_PG_USER ?? 'medoed',
        database: process.env.BILLING_PG_DATABASE ?? 'medoed_billing',
        password: process.env.BILLING_PG_PASSWORD ?? ''
    });
    return createBilling({ store, minBalanceUsd });
}

const MODEL_IDS = ['mock-fast', 'mock-slow', 'mock-tool', 'mock-error'];
const VIRTUAL_MODEL_IDS = ['auto', 'smart', 'smart:scout', 'smart:prep', 'smart:final', 'free'];
const TOOL_NAME = 'get_workspace_info';
const TOOL_ARGS = {
    path: '/home/node/workspace',
    reason: 'mock gateway tool call for Theia AI integration test'
};

const stats = {
    startedAt: new Date().toISOString(),
    requests: 0,
    modelsListed: 0,
    completions: 0,
    streams: 0,
    toolCalls: 0,
    aborts: 0,
    authRejected: 0,
    badRequests: 0,
    errors: 0,
    upstreamRequests: 0,
    upstreamErrors: 0
};

const now = () => Math.floor(Date.now() / 1000);
const estimateTokens = text => Math.max(1, Math.ceil(String(text ?? '').length / 4));
const log = line => {
    if (LOG_ENABLED) {
        process.stdout.write(`[gateway] ${line}\n`);
    }
};

const store = createConfigStore({
    file: CONFIG_FILE,
    allowInsecure: ALLOW_INSECURE_UPSTREAM,
    reservedModelIds: [...MODEL_IDS, ...VIRTUAL_MODEL_IDS],
    log
});

const PAYMENT_SECRET_KEY = (process.env.YOOKASSA_SECRET_KEY ?? '').trim();
const PAYMENT_PUBLIC_URL = (() => {
    try {
        const url = new URL(process.env.MEDOED_PUBLIC_URL ?? '');
        return url.protocol === 'https:' && !url.username && !url.password ? url.origin : '';
    } catch {
        return '';
    }
})();

/** Serializes config writes so a stale admin form cannot overwrite a newer rate. */
let configPending = Promise.resolve();
const synchronizedConfig = async work => {
    const previous = configPending;
    let release;
    configPending = new Promise(resolve => { release = resolve; });
    await previous;
    try { return await work(); } finally { release(); }
};

const payments = createYooKassa({
    store: ledger?.store,
    settings: () => store.config.billing.payments,
    secretKey: PAYMENT_SECRET_KEY,
    publicUrl: PAYMENT_PUBLIC_URL,
    rate: () => store.config.billing.usdToRubRate
});

const updateCbrRate = createCbrRateUpdater({ store, synchronized: synchronizedConfig, log });
if (process.env.GATEWAY_DISABLE_CBR_RATE !== '1') {
    void updateCbrRate();
    setInterval(() => void updateCbrRate(), 12 * 60 * 60 * 1000).unref();
}

let reconciliation;
const reconcilePayments = () => {
    if (!reconciliation) reconciliation = payments.reconcile().catch(() => log('payment reconciliation failed'))
        .finally(() => { reconciliation = undefined; });
    return reconciliation;
};
void reconcilePayments();
setInterval(() => void reconcilePayments(), 60 * 1000).unref();

    /** Constant-time comparison of a presented secret with the expected one. */
    function secretMatches(presented, expected) {
    const left = Buffer.from(String(presented));
    const right = Buffer.from(String(expected));
    return left.length === right.length && timingSafeEqual(left, right);
}

function lastUserText(messages) {
    for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
        const message = messages[i];
        if (message?.role !== 'user') {
            continue;
        }
        if (typeof message.content === 'string') {
            return message.content;
        }
        if (Array.isArray(message.content)) {
            return message.content.map(part => (typeof part?.text === 'string' ? part.text : '')).join(' ');
        }
    }
    return '';
}

function replyText(body) {
    const prompt = lastUserText(body.messages);
    const tail = prompt.length > 200 ? `${prompt.slice(0, 200)}...` : prompt;
    return `[mock-gateway] received ${body.messages?.length ?? 0} message(s) for model "${body.model}". `
        + `You said: ${tail || '(empty prompt)'}`;
}

function sendJson(res, status, payload, headers = {}) {
    const data = JSON.stringify(payload);
    res.writeHead(status, {
        ...headers,
        'Content-Type': 'application/json; charset=utf-8',
        ...(res.getHeader('Trailer') ? {} : { 'Content-Length': Buffer.byteLength(data) })
        });
        res.end(data);
}

function sendError(res, status, message, code, type = 'invalid_request_error', headers = {}) {
    sendJson(res, status, { error: { message, type, code } }, headers);
}

function readJsonBody(req, limit = MAX_BODY_BYTES) {
    return new Promise((resolve, reject) => {
        const parts = [];
        let size = 0;
        const timer = setTimeout(() => {
            const declared = req.headers['content-length'] ?? 'chunked';
            reject(Object.assign(
                new Error(`request body not received in ${BODY_READ_TIMEOUT_MS / 1000}s (got ${size} bytes, content-length ${declared})`),
                { status: 408 }));
        }, BODY_READ_TIMEOUT_MS);
        req.on('data', chunk => {
            size += chunk.length;
            if (size > limit) {
                clearTimeout(timer);
                reject(Object.assign(new Error('request body too large'), { status: 413 }));
                req.destroy();
                return;
            }
            parts.push(chunk);
        });
        req.on('close', () => clearTimeout(timer));
        req.on('end', () => {
            clearTimeout(timer);
            const raw = Buffer.concat(parts).toString('utf8');
            if (!raw.trim()) {
                resolve({});
                return;
            }
            try {
                resolve(JSON.parse(raw));
            } catch {
                reject(Object.assign(new Error('invalid JSON body'), { status: 400 }));
            }
        });
        req.on('error', reject);
    });
}

function wantsToolCall(body) {
    const tools = Array.isArray(body.tools) ? body.tools : [];
    const hasToolResult = (body.messages ?? []).some(message => message?.role === 'tool');
    return body.tool_choice !== 'none' && (body.model === 'mock-tool' || (tools.length > 0 && !hasToolResult));
}

function unknownToolNames(messages) {
    const lastAssistant = (messages || []).findLast(message => message?.role === 'assistant' && Array.isArray(message.tool_calls));
    return (lastAssistant?.tool_calls ?? []).map(call => call?.function?.name).filter(Boolean);
}

function sendGatewayStop(res, body, names) {
    const listed = names.length > 0 ? names.join(', ') : 'без имени';
    const text = `Шлюз не знает, что делать дальше. Инструмент: ${listed}. Ход остановлен, модель не вызывалась.`;
    pipelineLog('unknown', { tools: listed, user: body.medoedUserText || '' });
    log(`smart stop unknown tools=${listed}`);
    sendStopCompletion(res, body, 'smart', text);
}

function sendStopCompletion(res, body, model, text) {
    const id = `chatcmpl-stop-${Date.now().toString(36)}`;
    if (body.stream === true) {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'X-Accel-Buffering': 'no',
            'x-medoed-role': 'gateway'
        });
        const frame = choices => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: now(), model, choices })}\n\n`;
        res.write(frame([{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }]));
        res.write(frame([{ index: 0, delta: {}, finish_reason: 'stop' }]));
        res.write('data: [DONE]\n\n');
        res.end();
        return;
    }
    sendJson(res, 200, completionResponse(id, model, { role: 'assistant', content: text }, 'stop', {
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0
    }), { 'x-medoed-role': 'gateway' });
}

function completionResponse(id, model, message, finishReason, usage) {
    return {
        id,
        object: 'chat.completion',
        created: now(),
        model,
        choices: [{ index: 0, message, finish_reason: finishReason }],
        usage
    };
}

function streamCompletion(req, res, { id, model, text, toolCall }) {
    res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
    });
    res.write(': mock-gateway stream\n\n');

    const frame = choices => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: now(), model, choices })}\n\n`;
    const words = text.split(/(\s+)/).filter(Boolean);
    const frames = toolCall
        ? [
            [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_mock_1', type: 'function', function: { name: TOOL_NAME, arguments: '' } }] }, finish_reason: null }],
            [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(TOOL_ARGS) } }] }, finish_reason: null }],
            [{ index: 0, delta: {}, finish_reason: 'tool_calls' }]
        ]
        : [
            [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
            ...words.map(word => [{ index: 0, delta: { content: word }, finish_reason: null }]),
            [{ index: 0, delta: {}, finish_reason: 'stop' }]
        ];

    const delayMs = model === 'mock-slow' ? 400 : 15;
    let index = 0;
    let stopped = false;
    let timer;

    const stop = () => {
        stopped = true;
        if (timer) {
            clearTimeout(timer);
        }
    };
    // `res` (not `req`) reports the real transport close: on a client abort
    // `writableFinished` stays false, on a normal finish it is true.
    res.on('close', () => {
        if (!res.writableFinished) {
            stop();
            stats.aborts++;
            log(`aborted stream id=${id} model=${model}`);
        }
    });

    const next = () => {
        if (stopped || res.writableEnded) {
            return;
        }
        if (index >= frames.length) {
            res.write(frame([]).replace('"choices":[]', `"choices":[],"usage":${JSON.stringify({
                prompt_tokens: estimateTokens(text),
                completion_tokens: estimateTokens(text),
                total_tokens: estimateTokens(text) * 2
            })}`));
            res.write('data: [DONE]\n\n');
            res.end();
            return;
        }
        res.write(frame(frames[index]));
        index++;
        timer = setTimeout(next, delayMs);
    };
    next();
}

/**
 * Forwards a completion to the provider of a configured model and pipes the
 * answer back unchanged (JSON or SSE). The provider request is aborted when the
 * client goes away, so a cancelled chat stops costing money.
 */
async function handleUpstreamCompletion(req, res, body, route, who) {
    const stream = body.stream === true;
    const started = Date.now();
    const controller = new AbortController();
    let clientGone = false;
    res.on('close', () => {
        if (!res.writableFinished) {
            clientGone = true;
            controller.abort();
        }
    });

    let freeReservation;
    let freeFooterReservation;
    if (route.free) {
        try {
            freeReservation = await ledger.reserveFree({
                userId: who.userId, model: route.id, tokenLimit: route.tokenLimit, resetHours: route.resetHours,
                leaseMs: Math.max(UPSTREAM_TIMEOUT_MS * 4, 3600000)
            });
            if (!freeReservation.ok) {
                const busy = freeReservation.reason === 'busy';
                const suspended = freeReservation.reason === 'suspended';
                sendError(res, suspended ? 403 : 429, suspended ? 'Работа с ИИ отключена для этого аккаунта.'
                    : busy ? 'Дождитесь завершения текущего запроса к бесплатной модели.'
                        : 'Лимит токенов бесплатной модели исчерпан. Повторите после сброса.',
                suspended ? 'account_suspended' : busy ? 'free_model_busy' : 'free_token_limit_exceeded', 'rate_limit_error',
                freeReservation.retryAfter ? { 'Retry-After': String(freeReservation.retryAfter) } : undefined);
                return;
                }
                freeFooterReservation = freeReservation;
                } catch (error) {
                log(`free usage unavailable reason=${error?.code ?? error?.message ?? 'error'}`);
            sendError(res, 503, 'Учёт бесплатных токенов временно недоступен.', 'free_usage_unavailable', 'server_error');
            return;
        }
    }
    // Prepaid balance: refuse before the provider is called, and keep a reservation while it runs.
    let reservationId;
    if (ledger && who && !route.free) {
        try {
            const reserved = await ledger.reserve(who.userId, estimateReserveUsd(route, body, store.config.billing));
            if (!reserved.ok) {
                log(`POST /v1/chat/completions -> 402 model=${route.id} reason=${reserved.reason}`);
                sendError(res, 402, reserved.reason === 'suspended'
                    ? 'Работа с ИИ отключена для этого аккаунта.'
                    : 'Недостаточно средств на балансе. Пополните баланс на странице /finance или выберите бесплатную модель Free.',
                    reserved.reason === 'suspended' ? 'account_suspended' : 'insufficient_balance', 'billing_error');
                return;
            }
            reservationId = reserved.reservationId;
        } catch (error) {
            log(`POST /v1/chat/completions -> 503 billing unavailable reason=${error?.code ?? error?.message ?? 'error'}`);
            sendError(res, 503, 'Учёт баланса временно недоступен. Повторите позже.', 'billing_unavailable', 'server_error');
            return;
        }
    }

    // Every call that reached the provider is charged, whatever its outcome.
    const attempt = { open: true, usage: null, text: '', extra: 0, finish: null, errorSeen: false };
    if (req.headers['x-medoed-trace'] === '1') {
        const end = res.end;
        res.end = function (...args) {
            pipelineLog('answer', {
                role: route.smartRole || '', mode: route.smartMode || '',
                finish: attempt.finish || '', calls: attempt.callIds ?? [], text: attempt.text
            });
            return end.apply(this, args);
        };
    }
    const recordAttempt = async (status, { noOutput = false } = {}) => {
        if (!reservationId && !freeReservation?.reservationId) {
            return;
        }
        let usage = attempt.usage;
        let source;
        if (!usage) {
            if (noOutput && status === 'failed') {
                usage = { prompt_tokens: 0, completion_tokens: 0 };
                source = 'none';
            } else {
                usage = fallbackUsage(body, attempt.text, attempt.extra);
                source = 'estimated';
            }
        }
        const cost = computeUsageCost(route, usage, store.config.billing);
        const record = {
            attemptId: randomUUID(),
            turnId: who.turnId,
            userId: who.userId,
            model: route.id,
            provider: route.providerName ?? '',
            role: route.smartRole ?? '',
            status,
            promptTokens: cost.promptTokens,
            completionTokens: cost.completionTokens,
            cachedTokens: cost.cachedTokens,
            costUsd: route.free ? '0' : usdString(cost.usd),
            costSource: route.free ? 'none' : source ?? cost.source,
            usdRate: cost.rate,
            ...(route.free ? { freeReservationId: freeReservation.reservationId } : {})
            };
        for (let tries = 0; tries < 2; tries++) {
            try {
                await ledger.settle(record);
                if (route.free) {
                    freeReservation = undefined;
                }
                return;
                } catch (error) {
                log(`LEDGER WRITE FAILED user=${who.userId} attempt=${record.attemptId} model=${route.id} cost_usd=${record.costUsd} status=${status} reason=${error?.code ?? error?.message}`);
            }
        }
    };
    const releaseReservation = async () => {
        if (reservationId) {
            await ledger.release(reservationId).catch(() => {});
        }
    };

    stats.upstreamRequests++;
    if (route.smartRole) {
        attachRolePrompt(body, route.smartRole);
    }
    const shortLimit = shortLimitOf(body);
    if (Array.isArray(body.messages)) {
        const contextMode = resolveContextMode(req.headers['x-context-mode']);
        body.messages = maskToolResults(withStepNudge(compressHistory(body.messages, contextMode)));
    }
    if (route.free) {
        const inputEstimate = fallbackUsage(body, '').prompt_tokens;
        const remainingOutput = freeReservation.remaining - inputEstimate;
        if (remainingOutput < 1) {
            await recordAttempt('failed', { noOutput: true });
            sendError(res, 429, 'Остатка токенов бесплатной модели недостаточно для этого запроса.', 'free_token_limit_exceeded', 'rate_limit_error');
            return;
        }
        const requested = Number(body.max_completion_tokens ?? body.max_tokens);
        const maxOutput = Math.min(remainingOutput, Number.isSafeInteger(requested) && requested > 0 ? requested : 4096);
        if (body.max_completion_tokens !== undefined) {
            body.max_completion_tokens = maxOutput;
            delete body.max_tokens;
        } else {
            body.max_tokens = maxOutput;
        }
        if (stream) {
            body.stream_options = { ...(body.stream_options || {}), include_usage: true };
        }
    }
    promptLog({
        role: route.smartRole || '',
        mode: route.smartMode || '',
        model: route.id,
        user: body.user,
        messages: body.messages
    });
    stepLog({
        role: route.smartRole || '',
        mode: route.smartMode || '',
        user: body.user,
        messages: body.messages
    });
    let response;
    try {
        response = await openUpstream({ route, body, controller, timeoutMs: UPSTREAM_TIMEOUT_MS });
    } catch (error) {
        if (route.free) {
            await recordAttempt('failed', { noOutput: true });
        }
        await releaseReservation();
        if (clientGone) {
            stats.aborts++;
            log(`aborted upstream request model=${route.id} provider=${route.providerName}`);
            return;
        }
        if (!(error instanceof UpstreamError)) {
            throw error;
        }
        stats.upstreamErrors++;
        log(`POST /v1/chat/completions -> ${error.status} model=${route.id} provider=${route.providerName} stream=${stream} code=${error.code} message=${JSON.stringify(String(error.message).slice(0, 300))}`);
        sendError(res, error.status, error.message, error.code, error.type, error.headers);
        return;
    }

    try {
        try {
            const handed = await maybeHandoffToFinal(response, body, route, controller, attempt, recordAttempt, who);
            if (handed) {
                response = handed.response;
                route = handed.route;
            }
        } catch (error) {
            attempt.open = false;
            if (error instanceof UpstreamError) {
                sendError(res, error.status, error.message, error.code, error.type, error.headers);
            } else if (!res.headersSent) {
                sendError(res, 502, 'The handoff to the final model failed.', 'handoff_failed', 'server_error');
            }
            return;
        }
        if (response.ok && body.medoedTurnIntent && !body.response_format) {
            const label = body.medoedTurnIntent === 'analyze' ? 'Анализ'
                : route.smartRole === 'final' ? 'Внесение правок' : 'Подготовка';
            const marker = body.medoedTurnIntent === 'edit' ? '' : `<!-- medoed:turn-intent ${body.medoedTurnIntent} -->\n`;
            response = await prefixCompletion(response, `**Режим: ${label}**\n\n${marker}`);
        }
        log(`POST /v1/chat/completions -> ${response.status} model=${route.id} provider=${route.providerName} stream=${stream} ttfb_ms=${Date.now() - started}`);
        const responseHeaders = {
            'Content-Type': response.headers.get('content-type') ?? 'application/json',
            'Cache-Control': 'no-cache, no-transform',
            'X-Accel-Buffering': 'no',
            'x-medoed-model': route.id,
            ...(route.smartRole ? { 'x-medoed-role': route.smartRole } : {})
        };
        const billing = store.config.billing;
        const wantFooter = !body.response_format && (route.free || Boolean(billing?.showUsageFooter));
        const mayClose = route.smartRole === 'final';
        const asksConfirm = route.smartMode === 'confirm';
        if (!stream && (wantFooter || reservationId || freeReservation || mayClose || asksConfirm || shortLimit || req.headers['x-medoed-trace'] === '1')) {
            let rawText = '';
            try {
                rawText = await response.text();
                const parsed = JSON.parse(rawText);
                const msg = parsed?.choices?.[0]?.message;
                attempt.finish = parsed?.choices?.[0]?.finish_reason ?? null;
                attempt.usage = parsed?.usage && typeof parsed.usage === 'object' ? parsed.usage : null;
                attempt.serviceTier = actualServiceTier(parsed?.service_tier);
                attempt.text = stripLeakedToolCall(typeof msg?.content === 'string' ? msg.content : '');
                if (msg && typeof msg === 'object') {
                    msg.content = attempt.text;
                }
                if (asksConfirm && msg && typeof msg === 'object') {
                    const ask = confirmAskSuffix(attempt.text);
                    if (ask) {
                        msg.content = attempt.text + ask;
                        attempt.text = msg.content;
                    }
                }
                if (shortLimit && msg && typeof msg === 'object' && !hasRealToolCall(msg.tool_calls)) {
                    const shorter = await shortenAnswer(body, attempt.text, shortLimit, controller, who);
                    if (shorter) {
                        msg.content = shorter;
                        attempt.text = shorter;
                    }
                }
                let done = null;
                if (wantsHumanDone(route, {
                    text: attempt.text,
                    tools: Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0,
                    finish: parsed?.choices?.[0]?.finish_reason
                })) {
                    try {
                        done = await composeHumanDone(body, attempt.text, controller, who, wantFooter);
                    } catch (error) {
                        log(`human done skipped -> ${error instanceof Error ? error.message : 'error'}`);
                    }
                }
                if (done?.text && msg && typeof msg === 'object') {
                    msg.content = attempt.text + done.text;
                }
                if (msg && typeof msg === 'object' && route.smartRole && !hasRealToolCall(msg.tool_calls)) {
                    const task = body.medoedTask || (asksConfirm ? confirmTaskText(attempt.text) : '');
                    const noted = typeof msg.content === 'string' ? msg.content : '';
                    if (task && !PREP_STAMP_RE.test(noted)) {
                        msg.content = `${noted}\n${taskNote(task)}`;
                        pipelineLog('task', { action: 'stamp', task, mode: route.smartMode || '' });
                    }
                }
                if (wantFooter && msg && typeof msg === 'object') {
                    const usage = parsed.usage ?? fallbackUsage(body, attempt.text);
                    const footer = route.free ? formatFreeUsageFooter(route, usage, freeFooterReservation, attempt.serviceTier)
                        : formatUsageFooter(route, usage, billing, attempt.serviceTier);
                    msg.content = (typeof msg.content === 'string' ? msg.content : '') + footer;
                }
                if (done?.footer && msg && typeof msg === 'object') {
                    msg.content = (typeof msg.content === 'string' ? msg.content : '') + done.footer;
                }
                await recordAttempt(response.ok ? 'completed' : 'failed', { noOutput: !response.ok });
                res.writeHead(200, responseHeaders);
                res.end(JSON.stringify(parsed));
            } catch {
                // Cut off or unreadable: the provider still billed what it generated.
                attempt.text = rawText;
                await recordAttempt(clientGone ? 'cancelled' : 'disconnected');
                if (!res.headersSent) {
                    res.writeHead(200, responseHeaders);
                }
                res.end();
            }
            return;
        }

        res.writeHead(200, responseHeaders);
        if (!response.body) {
            await recordAttempt('failed', { noOutput: true });
            res.end();
            return;
        }
        let thrown = false;
        try {
            if (stream) {
                await pipeSseWithFooter(
                    response.body,
                    res,
                    body,
                    route,
                    wantFooter ? billing : null,
                    route.free ? null : async () => {
                        stats.upstreamRequests++;
                        const nextResp = await openUpstream({ route, body, controller, timeoutMs: UPSTREAM_TIMEOUT_MS });
                        return nextResp.body;
                    },
                    attempt,
                    () => recordAttempt('failed', { noOutput: true }),
                    async track => {
                        const ask = route.smartMode === 'confirm' ? confirmAskSuffix(track.text) : '';
                        const done = wantsHumanDone(route, track)
                            ? await composeHumanDone(body, track.text, controller, who, wantFooter)
                            : null;
                        const visible = `${track.text}${ask}`;
                        const task = body.medoedTask || (route.smartMode === 'confirm' ? confirmTaskText(visible) : '');
                        const note = task && !track.tools && !PREP_STAMP_RE.test(visible) ? `\n${taskNote(task)}` : '';
                        if (!ask && !done?.text && !done?.footer && !note) {
                            return null;
                        }
                        if (note) {
                            pipelineLog('task', { action: 'stamp', task, mode: route.smartMode || '' });
                        }
                        return { text: `${ask}${done?.text || ''}${note}`, footer: done?.footer || '' };
                        },
                        route.free && wantFooter ? freeFooterReservation : undefined,
                        shortLimit ? text => shortenAnswer(body, text, shortLimit, controller, who) : null
                        );
            } else {
                await pipeline(Readable.fromWeb(response.body), res);
            }
        } catch {
            thrown = true;
            if (clientGone) {
                stats.aborts++;
                log(`aborted stream model=${route.id} provider=${route.providerName}`);
            } else {
                stats.upstreamErrors++;
                log(`stream broke model=${route.id} provider=${route.providerName}`);
                res.destroy();
            }
        }
        if (stream && attempt.open) {
            const status = thrown ? (clientGone ? 'cancelled' : 'disconnected')
                : attempt.errorSeen ? 'failed'
                    : attempt.finish ? 'completed' : (clientGone ? 'cancelled' : 'disconnected');
            await recordAttempt(status, { noOutput: status === 'failed' && !attempt.text && attempt.extra === 0 });
        }
    } finally {
        if (route.free && freeReservation?.reservationId) {
            await recordAttempt(clientGone ? 'cancelled' : 'disconnected');
        }
        await releaseReservation();
    }
}

/** Token estimate used when the provider reports no usage; the footer uses the same numbers. */
function fallbackUsage(body, text, extraChars = 0) {
    return {
        prompt_tokens: estimateTokens(JSON.stringify(body.messages ?? [])),
        completion_tokens: estimateTokens(text) + Math.ceil(extraChars / 4)
    };
}

/** Final prose gets a scout closing text. A tool call does not. */
function wantsHumanDone(route, track) {
    if (!route || track?.tools || track?.errorSeen || track?.finish === 'tool_calls') {
        return false;
    }
    if (!String(track?.text || '').trim()) {
        return false;
    }
    return route.smartRole === 'final';
}

function scoutController(parent) {
    const child = new AbortController();
    if (parent.signal.aborted) {
        child.abort();
    } else {
        parent.signal.addEventListener('abort', () => child.abort(), { once: true });
    }
    return child;
}

async function settleScoutDone(who, route, usage, text) {
    if (!ledger || !who) {
        return;
    }
    const counted = usage ?? fallbackUsage({ messages: [] }, text);
    const cost = computeUsageCost(route, counted, store.config.billing);
    const record = {
        attemptId: randomUUID(),
        turnId: who.turnId,
        userId: who.userId,
        model: route.id,
        provider: route.providerName ?? '',
        role: 'scout',
        status: 'completed',
        promptTokens: cost.promptTokens,
        completionTokens: cost.completionTokens,
        cachedTokens: cost.cachedTokens,
        costUsd: usdString(cost.usd),
        costSource: usage ? cost.source : 'estimated',
        usdRate: cost.rate
    };
    try {
        await ledger.settle(record);
    } catch (error) {
        log(`LEDGER WRITE FAILED user=${who.userId} attempt=${record.attemptId} model=${route.id} cost_usd=${record.costUsd} status=completed reason=${error?.code ?? error?.message}`);
    }
}

async function askScoutDone(route, controller, who, system, user, plain = false) {
    stats.upstreamRequests++;
    const response = await openUpstream({
        route,
        body: {
            stream: false,
            messages: [
                { role: 'system', content: plain ? system : withRolePrompt(system, 'scout') },
                { role: 'user', content: user }
            ]
        },
        controller: scoutController(controller),
        timeoutMs: UPSTREAM_TIMEOUT_MS
    });
    const parsed = JSON.parse(await response.text());
    const content = typeof parsed?.choices?.[0]?.message?.content === 'string' ? parsed.choices[0].message.content : '';
    const usage = parsed?.usage && typeof parsed.usage === 'object' ? parsed.usage : null;
    await settleScoutDone(who, route, usage, content);
    return { content, usage, serviceTier: actualServiceTier(parsed?.service_tier) };
    }

    /** Short mode: the cheap scout rewrites an over-long answer. Null when it fits or nothing could be done. */
async function shortenAnswer(body, text, limit, controller, who) {
    const preferred = body.medoedSmartModels?.scout;
    const route = store.resolveSmartRole('scout', typeof preferred === 'string' ? preferred : undefined);
    if (!route) {
        log('short skipped: no model for scout');
        return null;
    }
    try {
        return await shortenToLimit(text, limit, async (system, user) => (await askScoutDone(route, controller, who, system, user, true)).content);
    } catch (error) {
        log(`short skipped -> ${error instanceof Error ? error.message : 'error'}`);
        return null;
    }
}

/** Scout writes the whole closing. The text is not cut to a character count. */
async function composeHumanDone(body, answer, controller, who, wantFooter) {
    const preferred = body.medoedSmartModels?.scout;
    const route = store.resolveSmartRole('scout', typeof preferred === 'string' ? preferred : undefined);
    if (!route) {
        log('human done skipped: no model for scout');
        return null;
    }
    const source = humanDoneSource(answer, body.medoedTask || body.medoedUserText);
    if (!source) {
        return null;
    }
    const turn = await askScoutDone(route, controller, who, HUMAN_DONE_ASK, source);
    const text = humanDoneBody(turn.content);
    if (!text) {
        return null;
    }
    const footer = wantFooter
        ? formatUsageFooter(route, turn.usage ?? fallbackUsage({ messages: [] }, text), store.config.billing, turn.serviceTier)
        : '';
    return { text: `\nЧто сделали:\n${text}\n`, footer };
}

const MAX_STREAM_ERROR_RETRIES = 2;
const EMPTY_ANSWER_TEXT = 'Модель вернула пустой ответ (сбой провайдера). Повторите запрос или напишите «продолжай».';

async function pipeSseWithFooter(initialWebStream, res, body, route, billing, reopenStream, track = { open: true, usage: null, text: '', extra: 0, finish: null, errorSeen: false }, failedAttempt = async () => {}, closing = null, freeReservation, shorten = null) {
    let meta = {
        id: `chatcmpl-${Date.now().toString(36)}`,
        object: 'chat.completion.chunk',
        created: now(),
        model: route.upstream
    };
    const heldEvents = [];
    let shortBuffer = '';
    let hasVisibleOutput = false;
    let flushed = false;
    let retriesLeft = typeof reopenStream === 'function' ? MAX_STREAM_ERROR_RETRIES : 0;

    const flushFooterAndHeld = () => {
        if (flushed) {
            return;
        }
        flushed = true;
        if (billing) {
            const effectiveUsage = track.usage ?? fallbackUsage(body, track.text, track.extra);
            const footer = freeReservation ? formatFreeUsageFooter(route, effectiveUsage, freeReservation, track.serviceTier)
                : formatUsageFooter(route, effectiveUsage, billing, track.serviceTier);
            const footerChunk = {
                id: meta.id,
                object: meta.object,
                created: meta.created,
                model: meta.model,
                // The footer goes out as `reasoning`, never as `content`: Theia turns reasoning into a
                // Thinking part, while a markdown footer that precedes a tool result gets every later
                // token of the next round merged into it (the text is duplicated once per token).
                choices: [{ index: 0, delta: { reasoning: footer }, finish_reason: null }]
            };
            res.write(`data: ${JSON.stringify(footerChunk)}\n\n`);
        }
        for (const held of heldEvents) {
            res.write(held);
        }
        heldEvents.length = 0;
    };

    let retryRequested = false;
    let emptyGaveUp = false;
    let sawDone = false;
    let closingFooter = '';
    const drainLeak = createLeakDrain();

    const handleEvent = rawEvent => {
        if (!rawEvent.trim() || retryRequested) {
            return;
        }
        const lines = rawEvent.split(/\r?\n/);
        const dataLines = lines
            .filter(line => line.startsWith('data:'))
            .map(line => line.slice(5).trimStart());
        if (dataLines.length === 0) {
            res.write(`${rawEvent}\n\n`);
            return;
        }
        const dataPayload = dataLines.join('\n').trim();
        if (dataPayload === '[DONE]') {
            sawDone = true;
            return;
        }
        let chunk;
        let rewrote = false;
        try {
            chunk = JSON.parse(dataPayload);
        } catch {
            res.write(`${rawEvent}\n\n`);
            return;
        }
        if (chunk && typeof chunk === 'object') {
            if (chunk.error) {
                const rawErrMsg = typeof chunk.error === 'string'
                    ? chunk.error
                    : (typeof chunk.error?.message === 'string' ? chunk.error.message : '');
                const errorStatus = typeof chunk.error?.code === 'number' ? chunk.error.code : null;
                providerErrorLog({ user: body.user, route, phase: 'stream', status: errorStatus, message: rawErrMsg, shape: streamRequestShape(currentStream) });
                if (!hasVisibleOutput && retriesLeft > 0) {
                    retriesLeft--;
                    retryRequested = true;
                    log(`retrying stream after provider error model=${route.id} provider=${route.providerName} retries_left=${retriesLeft}`);
                    return;
                }
                stats.upstreamErrors++;
                const safeError = {
                    ...(typeof chunk.error === 'object' && chunk.error ? chunk.error : {}),
                    message: sanitizeProviderErrorMessage(rawErrMsg),
                    code: (typeof chunk.error === 'object' && chunk.error?.code) || 'provider_stream_error',
                    type: (typeof chunk.error === 'object' && chunk.error?.type) || 'server_error'
                };
                flushed = true;
                track.errorSeen = true;
                heldEvents.length = 0;
                res.write(`data: ${JSON.stringify({ error: safeError })}\n\n`);
                return;
            }
            if (typeof chunk.id === 'string' && chunk.id) { meta.id = chunk.id; }
            if (typeof chunk.created === 'number') { meta.created = chunk.created; }
            if (typeof chunk.model === 'string' && chunk.model) { meta.model = chunk.model; }
            const serviceTier = actualServiceTier(chunk.service_tier);
            if (serviceTier) {
                track.serviceTier = serviceTier;
            }
            if (chunk.usage && typeof chunk.usage === 'object') {
                track.usage = chunk.usage;
            }
            const choice0 = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
            if (choice0?.finish_reason) {
                track.finish = choice0.finish_reason;
            }
            if (typeof choice0?.delta?.content === 'string' && choice0.delta.content.length > 0) {
                const visible = drainLeak(choice0.delta.content, Boolean(choice0.finish_reason));
                if (visible !== choice0.delta.content) {
                    rewrote = true;
                }
                if (visible) {
                    choice0.delta.content = visible;
                    track.text += visible;
                    hasVisibleOutput = true;
                } else {
                    delete choice0.delta.content;
                    track.text += '';
                }
            } else if (choice0?.finish_reason) {
                const visible = drainLeak('', true);
                if (visible) {
                    choice0.delta = { ...(choice0.delta && typeof choice0.delta === 'object' ? choice0.delta : {}), content: visible };
                    track.text += visible;
                    hasVisibleOutput = true;
                    rewrote = true;
                }
            }
            for (const key of ['reasoning', 'reasoning_content']) {
                if (typeof choice0?.delta?.[key] === 'string') {
                    track.extra += choice0.delta[key].length;
                }
            }
            if (Array.isArray(choice0?.delta?.tool_calls) && choice0.delta.tool_calls.length > 0) {
                track.tools = true;
                hasVisibleOutput = true;
                for (const call of choice0.delta.tool_calls) {
                    if (typeof call?.id === 'string' && call.id) {
                        (track.callIds ??= []).push(`${call.id}:${call.function?.name ?? ''}`);
                    }
                    track.extra += String(call?.function?.name ?? '').length + String(call?.function?.arguments ?? '').length;
                }
            }
            if (choice0?.finish_reason === 'stop' && !hasVisibleOutput && !track.tools) {
                if (retriesLeft > 0) {
                    retriesLeft--;
                    retryRequested = true;
                    log(`retrying stream after empty answer model=${route.id} provider=${route.providerName} retries_left=${retriesLeft}`);
                    return;
                }
                log(`empty_answer model=${route.id} provider=${route.providerName}`);
                emptyGaveUp = true;
                choice0.delta = { ...(choice0.delta && typeof choice0.delta === 'object' ? choice0.delta : {}), content: EMPTY_ANSWER_TEXT };
                track.text += EMPTY_ANSWER_TEXT;
                hasVisibleOutput = true;
                rewrote = true;
            }
            if (shorten && typeof choice0?.delta?.content === 'string' && choice0.delta.content) {
                shortBuffer += choice0.delta.content;
                delete choice0.delta.content;
                rewrote = true;
                const bare = Object.keys(choice0.delta).length === 0;
                if (bare && !choice0.finish_reason && !chunk.usage) {
                    return;
                }
            }
            if ((billing || shorten) && choice0?.finish_reason) {
                const delta = choice0.delta && typeof choice0.delta === 'object' ? choice0.delta : {};
                const hasDelta = Object.values(delta).some(val => val !== undefined && val !== null && val !== '');
                if (hasDelta) {
                    const contentOnlyChunk = {
                        ...chunk,
                        choices: [{ ...choice0, finish_reason: null }]
                    };
                    delete contentOnlyChunk.usage;
                    res.write(`data: ${JSON.stringify(contentOnlyChunk)}\n\n`);
                }
                const finishOnlyChunk = {
                    ...chunk,
                    choices: [{ ...choice0, delta: {} }]
                };
                heldEvents.push(`data: ${JSON.stringify(finishOnlyChunk)}\n\n`);
                return;
            }
            if ((billing || shorten) && chunk.usage && (!Array.isArray(chunk.choices) || chunk.choices.length === 0)) {
                heldEvents.push(`${rawEvent}\n\n`);
                return;
            }
        }
        const outgoing = rewrote ? `data: ${JSON.stringify(chunk)}\n\n` : `${rawEvent}\n\n`;
        if (flushed) {
            res.write(outgoing);
            return;
        }
        res.write(outgoing);
    };

    let currentStream = initialWebStream;
    while (currentStream) {
        retryRequested = false;
        const decoder = new TextDecoder();
        let buffer = '';
        for await (const rawChunk of currentStream) {
            buffer += decoder.decode(rawChunk, { stream: true });
            const parts = buffer.split(/\r?\n\r?\n/);
            buffer = parts.pop() ?? '';
            for (const part of parts) {
                handleEvent(part);
                if (retryRequested) {
                    break;
                }
            }
            if (retryRequested) {
                break;
            }
        }
        if (!retryRequested) {
            buffer += decoder.decode();
            if (buffer.trim()) {
                handleEvent(buffer);
            }
        }
        if (retryRequested) {
            // The failed call is its own ledger entry; the retry starts a fresh one.
            await failedAttempt();
            track.usage = null;
            track.text = '';
            track.extra = 0;
            track.finish = null;
            track.serviceTier = undefined;
            shortBuffer = '';
            try {
                currentStream = await reopenStream();
                continue;
            } catch (retryErr) {
                track.open = false;
                track.errorSeen = true;
                stats.upstreamErrors++;
                const safeError = {
                    message: sanitizeProviderErrorMessage(retryErr instanceof Error ? retryErr.message : ''),
                    code: 'provider_stream_error',
                    type: 'server_error'
                };
                flushed = true;
                heldEvents.length = 0;
                res.write(`data: ${JSON.stringify({ error: safeError })}\n\n`);
                break;
            }
        }
        break;
    }
    if (shortBuffer && !res.writableEnded) {
        let shown = shortBuffer;
        if (!track.tools && !track.errorSeen) {
            try {
                shown = (await shorten(shortBuffer)) ?? shortBuffer;
            } catch (error) {
                log(`short skipped -> ${error instanceof Error ? error.message : 'error'}`);
            }
        }
        res.write(`data: ${JSON.stringify({
            id: meta.id,
            object: meta.object,
            created: meta.created,
            model: meta.model,
            choices: [{ index: 0, delta: { content: shown }, finish_reason: null }]
        })}\n\n`);
    }
    if (!track.errorSeen && !emptyGaveUp && !res.writableEnded && typeof closing === 'function' && (sawDone || track.finish)) {
        try {
            const extra = await closing(track);
            if (extra?.text) {
                const chunk = {
                    id: meta.id,
                    object: meta.object,
                    created: meta.created,
                    model: meta.model,
                    choices: [{ index: 0, delta: { content: extra.text }, finish_reason: null }]
                };
                res.write(`data: ${JSON.stringify(chunk)}\n\n`);
                track.text += extra.text;
            }
            closingFooter = extra?.footer || '';
        } catch (error) {
            log(`human done skipped -> ${error instanceof Error ? error.message : 'error'}`);
        }
    }
    if (!flushed) {
        flushFooterAndHeld();
    }
    if (closingFooter && !res.writableEnded) {
        const chunk = {
            id: meta.id,
            object: meta.object,
            created: meta.created,
            model: meta.model,
            choices: [{ index: 0, delta: { reasoning: closingFooter }, finish_reason: null }]
        };
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
    if (sawDone && !res.writableEnded) {
        res.write('data: [DONE]\n\n');
    }
    res.end();
}

const AUTO_MODEL = 'auto';
const SMART_MODEL = 'smart';
const MAX_CLASSIFY_CHARS = 8000;

const SCOUT_TOOL_RE = /(read|grep|search|find|list|glob|log|test|terminal|exec|status|diff|check|inspect)/i;
const EDIT_TOOL_RE = /(edit|write|create|patch|replace|delete|move|rename|apply|changeset|taskcontext)/i;

function isTodoTool(name) {
    return /^todo/i.test(String(name || ''));
}

function isCodeEdit(name) {
    const text = String(name || '');
    if (isTodoTool(text)) {
        return false;
    }
    return EDIT_TOOL_RE.test(text);
}

function toolResultBody(messages, callId) {
    if (!callId) {
        return '';
    }
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (message?.role === 'tool' && message.tool_call_id === callId) {
            return typeof message.content === 'string' ? message.content : '';
        }
    }
    return '';
}

/** A write result with an error object did not change a file. */
function editResultFailed(text) {
    const raw = String(text || '').trim();
    if (!raw.startsWith('{')) {
        return false;
    }
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return false;
        }
        if (parsed.success === false) {
            return true;
        }
        return typeof parsed.error === 'string' && parsed.error.trim().length > 0;
    } catch {
        return false;
    }
}

function failedCodeEdit(messages, assistant) {
    const calls = Array.isArray(assistant?.tool_calls) ? assistant.tool_calls : [];
    return calls.some(call => isCodeEdit(call?.function?.name) && editResultFailed(toolResultBody(messages, call?.id)));
}
const SMALLTALK_LABEL_RE = /^(small_?talk|chat|greeting|general|chitchat|offtopic|qa)$/i;
const DOCS_QA_LABEL_RE = /^(docs_?qa|general_?qa|faq|question)$/i;
const PROJECT_HINT_RE = /(\b(src|gateway|theia-app|docker|package\.json|server\.mjs|config\.mjs|upstream\.mjs|TASK\.md|PRODUCT\.md|AGENTS\.md)\b|[A-Za-z0-9_-]+\.(ts|tsx|js|mjs|cjs|json|py|go|rs|java|cpp|c|h|md|yml|yaml|sh|css|html)\b|\/[A-Za-z0-9._-]+|\\[A-Za-z0-9._-]+)/i;
const CONFIRM_MARKER_RE = /<!--\s*medoed:confirm\s*-->/i;
const SCOUT_TASK_RE = /<!--\s*medoed:scout-task\b/i;
const TODO_RE = /<!--\s*medoed:todo\b/i;
const PREP_ADD_RE = /<!--\s*medoed:prep-add\s*-->/i;
const PREP_STAMP_RE = /<!--\s*medoed:prep\b/i;
const PREP_STAMP = '<!-- medoed:prep -->';
const CODE_ANCHOR_RE = /```|\bfunction\s+\w+|\bclass\s+\w+|\b[\w.-]+\.(py|ts|tsx|js|mjs|cjs|go|rs)\b/i;
const ACTION_LABEL_RE = /^(write_code|find_fix_bug)$/i;
const VAGUE_LABEL_RE = /^(vague|unclear|ambiguous|clarify)$/i;
const SUMMARIZE_LABEL_RE = /^(summar\w*|recap|shorter|rewrite_short)$/i;
const LOOKUP_LABEL_RE = /^(lookup|compare|check_fact)$/i;
const PLAN_MARKER_RE = /(<!--\s*medoed:plan\s*-->|\bПлан\s*:|\bPlan\s*:|\bШаги\s*:|\bSteps\s*:|Напиши\s+["«']?go["»']?\s+для\s+запуска)/i;

const SMALLTALK_SYSTEM_PROMPT = 'Ты лаконичный AI-помощник в IDE Medoed. Отвечай коротко, точно и по делу на языке пользователя.';
const HANDOFF_BODY_RE = /<!--\s*medoed:handoff-body(?:\s[^>]*)?\s*-->([\s\S]*?)<!--\s*\/medoed:handoff-body\s*-->/gi;
const SHELL_TOOL_RE = /(terminal|exec|test|log|shell|command)/i;
const READ_TOOL_RE = /(read|grep|search|find|list|glob|file|content|symbol|outline)/i;
const TASK_TOOL_RE = /runTask/i;

const SMART_LOOP_PROMPT = [
    '[SMART PIPELINE — ЦИКЛ SCOUT/PREP]',
    'Инструменты записи выключены. Файлы и поиск смотрит prep. Shell, логи и тесты смотрит scout. Кто примет результат, решает шлюз.',
    'Если фактов не хватает, вызови инструмент.',
    'Когда пакета достаточно для сильной модели, не вызывай инструменты и ответь ровно так:',
    '<!-- medoed:handoff-body -->',
    'Самодостаточный пакет: цель пользователя, ограничения, пути, цитаты кода, шаги. Только нужные куски.',
    '<!-- /medoed:handoff-body -->',
    'Не жди слова go.',
    'Если выше есть формулировка с маркером medoed:confirm и пользователь её подтвердил, цель пакета — эта формулировка.'
].join('\n');

const SMART_SUMMARY_PROMPT = 'Перескажи короче предыдущий ответ ассистента. Только смысл, без новых шагов и без инструментов.';
const SMART_FIX_PROMPT = [
    '[SMART PIPELINE — ПРАВКА]',
    'Пользователь просит сделать то, что уже разобрано выше. Не спрашивай «Верно?».',
    'Инструменты записи выключены. Если не хватает цитаты, прочитай файл.',
    'Когда понятно, что менять, не вызывай инструменты и отдай пакет:',
    '<!-- medoed:handoff-body -->',
    'цель, пути, цитаты, шаги правки',
    '<!-- /medoed:handoff-body -->',
    'Если надо спросить человека, закончи ответ вопросом и не ставь пакет.',
    'Текст без вопроса шлюз сам отдаст в final.',
    'Блок «Задача:» в сообщении пользователя — его просьба. Делай её. Короткая реплика её не отменяет.',
    'Не пиши, что задачи не было, что она нашлась в файлах или что сообщение состоит из «...».',
    'Пакет закрытый: цель, пути, цитаты, шаги. Без «реши сам», без вопроса к final и без списка вариантов.',
    'Если не хватает пути или цитаты, не спрашивай человека и не отдавай пакет «найди файл».',
    'Закончи ответ маркером <!-- medoed:scout-task --> и одной строкой: что найти.',
    'Дополнение скаута под заголовком «Дополнение скаута:» включи в пакет.'
].join('\n');

const SMART_PREP_RESUME_PROMPT = [
    '[SMART PIPELINE — РЕЗУЛЬТАТ ЧТЕНИЯ ДЛЯ PREP]',
    'Ниже ответ, где сказано, что менять, файл, который ты запросил, и пометка prep.',
    'Строка «Задача:» в пометке — единственная актуальная задача. Она заменяет то, что ей противоречит в старом ответе.',
    'Не ищи особое слово. Решай по этому тексту: спросить человека, отдать пакет в final или дочитать файл.',
    'Если не хватает ещё одного факта, вызови инструмент чтения.',
    'Если надо спросить человека о недостающем факте, задай один вопрос и закончи его знаком ?.',
    'Иначе отдай пакет для final:',
    '<!-- medoed:handoff-body -->',
    'цель, пути, цитаты, шаги правки',
    '<!-- /medoed:handoff-body -->',
    'Текст без вопроса и без инструмента шлюз сам отдаст в final.',
    'Блок «Задача:» в сообщении пользователя — его просьба. Делай её. Короткая реплика её не отменяет.',
    'Не пиши, что задачи не было, что она нашлась в файлах или что сообщение состоит из «...».',
    'Пока идёт чтение, в запрос входит только последний результат, целиком. На четвёртом чтении приходят все четыре, и инструменты выключаются.',
    'Тогда отдай пакет. Путь и код бери из этих чтений. Не спрашивай человека, в каком файле функция.',
    'Пакет закрытый: цель, пути, цитаты, шаги. Без «реши сам», без вопроса к final и без списка вариантов.',
    'Если не хватает пути или цитаты, не спрашивай человека и не отдавай пакет «найди файл».',
    'Закончи ответ маркером <!-- medoed:scout-task --> и одной строкой: что найти.',
    'Дополнение скаута под заголовком «Дополнение скаута:» включи в пакет.'
].join('\n');

const SMART_READ_PROMPT = [
    '[SMART PIPELINE — ЧТЕНИЕ]',
    'Файлы менять нельзя. Оболочки нет. Старый чат отрезан.',
    'Если не хватает факта, прочитай ещё файл или поиск.',
    'Когда фактов достаточно, не вызывай инструменты и сожми находки и вывод для prep:',
    '<!-- medoed:handoff-body -->',
    'цель, пути, короткие цитаты, вывод. Без всего чата.',
    '<!-- /medoed:handoff-body -->',
].join('\n');

const SMART_BRIEF_PROMPT = [
    '[SMART PIPELINE — СЖАТЫЙ ПАКЕТ ДЛЯ PREP]',
    'Файлы менять нельзя. Оболочки нет. Старый чат отрезан.',
    'Сожми уже собранные факты и свой вывод. Не повторяй историю.',
    'Не вызывай инструменты и ответь так:',
    '<!-- medoed:handoff-body -->',
    'цель, пути, короткие цитаты, вывод',
    '<!-- /medoed:handoff-body -->',
].join('\n');

const SMART_PREP_FROM_SCOUT_PROMPT = [
    '[SMART PIPELINE — ПАКЕТ ОТ SCOUT]',
    'Ниже только сжатые находки скаута. Старого чата нет.',
    'Файлы менять нельзя. Оболочки нет.',
    'Если не хватает одной цитаты, прочитай файл. Иначе сразу отдай пакет для final:',
    '<!-- medoed:handoff-body -->',
    'цель, пути, цитаты, шаги правки',
    '<!-- /medoed:handoff-body -->',
    'Пакет закрытый. Без «реши сам», без вопроса к final и без списка вариантов.',
    'Блок «Дополнение скаута:» — путь и цитата. Включи его в пакет.',
    'Если пути или цитаты всё ещё нет, не спрашивай человека и не отдавай пакет «найди файл».',
    'Закончи ответ маркером <!-- medoed:scout-task --> и одной строкой: что найти.'
].join('\n');

const SMART_PREPARE_PROMPT = [
    '[SMART PIPELINE — ПОДГОТОВКА]',
    'Пользователь просит только подготовку к возможной правке, а не саму правку.',
    'Изучи необходимые факты и ответь человеку планом и выводами. При необходимости задай уточняющий вопрос.',
    'Не меняй файлы, не передавай задачу final и не используй маркер handoff-body.'
].join('\n');

const SMART_LOOKUP_PROMPT = [
    'Ответь на вопрос пользователя.',
    'Опирайся на предыдущий ответ и, если его не хватает, на инструменты чтения и поиска.',
    'Инструменты записи выключены. Пакет для final не собирай.'
].join('\n');

const SMART_CONFIRM_PROMPT = [
    '[SMART PIPELINE — УТОЧНЕНИЕ]',
    'Задача пока без конкретного объекта. Инструменты выключены.',
    'Одним коротким абзацем напиши, как понял задачу: что менять и какой результат.',
    'Не пиши, что сейчас начнёшь смотреть или делать.',
    'Последняя строка для человека — ровно: Верно?',
    'Следующей строкой поставь маркер <!-- medoed:confirm -->',
    'Не начинай правку и не собирай пакет.'
].join('\n');

const SCOUT_TODO_PROMPT = [
    'Список дел final уже записан.',
    'Дочитай только то, чего нет в списке. Вызов чтения пиши полем tool_calls, не текстом.',
    'Когда фактов хватает, ответь пакетом:',
    '<!-- medoed:handoff-body -->',
    'цель, пути, цитаты, шаги правки',
    '<!-- /medoed:handoff-body -->',
    'Файл не записывай. Список дел заново не вызывай. Человеку не пиши.',
    'Текст без маркера пакета в final не уходит. Если факта нет, вызови чтение.'
].join('\n');

const SCOUT_FETCH_PROMPT = [
    'Найди один факт для prep.',
    'Если факта нет в тексте, вызови инструмент чтения. Вызов пиши полем tool_calls, не текстом.',
    'Когда факт есть, не вызывай инструменты.',
    'Начни ответ ровно с маркера <!-- medoed:prep-add -->',
    'Дальше путь и короткая цитата.',
    'Пакет для final не собирай. Человеку не пиши.'
].join('\n');

const FINAL_SYSTEM_PROMPT = [
    'Ты final в Medoed. Делай задачу только по пакету в сообщении пользователя.',
    'Если не хватает одного файла, прочитай именно его. Не опирайся на то, чего в пакете нет.',
    'Правь код. Не подменяй правку планом проверки и не возвращай вопрос.',
    'Если в пакете указан номер ответа, это и есть задача. Более поздние путаные ответы её не отменяют.',
    'Строку «Что сделали» не пиши.'
].join('\n');

function putTaskInUserMessage(messages, task) {
    const text = String(task || '').trim();
    if (!text) {
        return messages;
    }
    const next = messages.map(message => ({ ...message }));
    let last = -1;
    for (let i = next.length - 1; i >= 0; i--) {
        if (next[i]?.role === 'user') {
            last = i;
            break;
        }
    }
    const block = `Задача:\n${text}\n\nЭто и есть просьба. Короткая реплика ниже её не отменяет.`;
    if (last < 0) {
        next.push({ role: 'user', content: block });
        return next;
    }
    next[last] = { ...next[last], content: `${block}\n\nРеплика:\n${extractMessageText(next[last])}` };
    return next;
}

function attachRolePrompt(body, role) {
    const text = [commonText(), roleText(role)].filter(Boolean).join('\n\n');
    if (!text || !Array.isArray(body.messages)) {
        return;
    }
    const first = body.messages[0];
    if (first?.role === 'system' && typeof first.content === 'string') {
        body.messages = [{ ...first, content: `${text}\n\n${first.content}` }, ...body.messages.slice(1)];
        return;
    }
    body.messages = [{ role: 'system', content: text }, ...body.messages];
}

function extractMessageText(message) {
    const content = message?.content;
    if (typeof content === 'string') {
        return content;
    }
    if (Array.isArray(content)) {
        return content.map(part => (typeof part?.text === 'string' ? part.text : '')).join('\n');
    }
    return '';
}

function hasPlanInHistory(messages) {
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];
        if (msg?.role === 'assistant') {
            const text = extractMessageText(msg);
            if (PLAN_MARKER_RE.test(text)) {
                return true;
            }
        }
    }
    return false;
}

function isFixTask(classifiedLabel) {
    return ACTION_LABEL_RE.test(classifiedLabel || '');
}

function isVagueTask(classifiedLabel) {
    return VAGUE_LABEL_RE.test(classifiedLabel || '');
}

function hasConfirm(messages) {
    return messages.some(message => message?.role === 'assistant' && CONFIRM_MARKER_RE.test(extractMessageText(message)));
}

function isSummaryRequest(classifiedLabel) {
    return SUMMARIZE_LABEL_RE.test(classifiedLabel || '');
}

function isLookup(text, classifiedLabel) {
    const label = classifiedLabel || '';
    if (SUMMARIZE_LABEL_RE.test(label) || isSummaryRequest(label)) {
        return false;
    }
    if (LOOKUP_LABEL_RE.test(label)) {
        return true;
    }
    if (/^(explain_code|file_terminal)$/i.test(label)) {
        return true;
    }
    return DOCS_QA_LABEL_RE.test(label) && PROJECT_HINT_RE.test(text);
}

async function currentTaskThread(messages, controller, who) {
    let lastUser = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]?.role === 'user') {
            lastUser = i;
            break;
        }
    }
    const thread = [];
    const task = latestTask(messages);
    if (task) {
        thread.push({ role: 'assistant', content: await shrinkCarryPacket(task, controller, who) });
    } else if (lastUser > 0) {
        const hit = priorWorkHit(messages, lastUser);
        if (hit?.text) {
            const packed = await shrinkCarryPacket(hit.text, controller, who);
            thread.push({ role: 'assistant', content: `Ответ №${hit.replyNo}\n${packed}` });
        }
    }
    const tail = lastUser >= 0 ? messages.slice(lastUser) : messages.slice(-2);
    for (const message of tail) {
        if (message?.role === 'user' || message?.role === 'assistant' || message?.role === 'tool') {
            thread.push(message);
        }
    }
    return thread;
}

function rememberFullTools(body) {
    if (!Array.isArray(body.medoedFullTools) && Array.isArray(body.tools)) {
        body.medoedFullTools = body.tools;
    }
}

function stripNamedTools(body, pattern) {
    if (!Array.isArray(body.tools)) {
        return;
    }
    const filtered = body.tools.filter(tool => !pattern.test(tool?.function?.name ?? ''));
    if (filtered.length > 0) {
        body.tools = filtered;
    } else {
        delete body.tools;
        delete body.tool_choice;
    }
}

function withoutFileEdits(tools) {
    return tools.filter(tool => {
        const name = tool?.function?.name ?? '';
        return isTodoTool(name) || !EDIT_TOOL_RE.test(name);
    });
}

function stripEditTools(body) {
    if (!Array.isArray(body.tools)) {
        return;
    }
    const filtered = withoutFileEdits(body.tools);
    if (filtered.length > 0) {
        body.tools = filtered;
    } else {
        delete body.tools;
        delete body.tool_choice;
    }
}

function stripScoutWriteTools(body) {
    stripEditTools(body);
    stripNamedTools(body, SHELL_TOOL_RE);
}

const TEXT_TOOL_RE = /<\s*\/?\s*tool_call\b/i;

function isTextToolCall(text) {
    return TEXT_TOOL_RE.test(String(text || ''));
}

function restoreScoutTools(body) {
    rememberFullTools(body);
    if (!Array.isArray(body.tools) && Array.isArray(body.medoedFullTools)) {
        body.tools = body.medoedFullTools.map(tool => ({ ...tool }));
    }
    stripEditTools(body);
}

function rememberClosedPacket(body) {
    if (body.medoedSavedPacket) {
        return;
    }
    const found = latestHandoff(Array.isArray(body.messages) ? body.messages : []);
    if (found?.packet) {
        body.medoedSavedPacket = found.packet;
    }
}

function finalFallbackPacket(body) {
    const task = String(body.medoedTask || '').trim();
    const packet = String(body.medoedSavedPacket || '').trim();
    if (packet && task && !packet.includes(task.slice(0, 60))) {
        return `Задача:\n${task}\n\n${packet}`;
    }
    return packet || (task ? `Задача:\n${task}` : '');
}

function packetWithTask(body, packet) {
    const task = String(body.medoedTask || '').trim();
    const text = String(packet || '').trim();
    if (task && text && !text.includes(task.slice(0, 60))) {
        return `Задача:\n${task}\n\n${text}`;
    }
    return text || (task ? `Задача:\n${task}` : '');
}

async function applyFixContext(body, controller, who) {
    if (!Array.isArray(body.medoedFullTools) && Array.isArray(body.tools)) {
        body.medoedFullTools = body.tools;
    }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const lastUser = messages.findLastIndex(message => message?.role === 'user');
    noteSourceReply(body, messages, lastUser);
    const packedTask = body.medoedTask ? await shrinkCarryPacket(body.medoedTask, controller, who) : '';
    body.messages = putTaskInUserMessage([
        { role: 'system', content: body.medoedTurnIntent === 'prepare' ? SMART_PREPARE_PROMPT : SMART_FIX_PROMPT },
        ...await currentTaskThread(messages, controller, who)
    ], packedTask);
    stripEditTools(body);
}

async function applyReadContext(body, controller, who) {
    rememberFullTools(body);
    body.messages = [
        { role: 'system', content: SMART_READ_PROMPT },
        ...await currentTaskThread(Array.isArray(body.messages) ? body.messages : [], controller, who)
    ];
    stripScoutWriteTools(body);
}

async function applyBriefContext(body, controller, who) {
    rememberFullTools(body);
    body.messages = [
        { role: 'system', content: SMART_BRIEF_PROMPT },
        ...await currentTaskThread(Array.isArray(body.messages) ? body.messages : [], controller, who)
    ];
    stripScoutWriteTools(body);
}

const PREP_READ_LIMIT = 4;
const FINAL_ROUND_LIMIT = 40;
const FINAL_ROUND_LIMIT_SENTENCE = 'Лимит шагов исчерпан. Инструментов больше нет. Коротко ответь текстом: что сделано, что осталось, на чём остановился.';

function toolBucket(name) {
    const text = String(name || '');
    if (isCodeEdit(text)) {
        return 'write';
    }
    if (isTodoTool(text)) {
        return 'nav';
    }
    if (SHELL_TOOL_RE.test(text)) {
        return 'shell';
    }
    if (/(outline|symbol|search|find|list|glob|grep)/i.test(text)) {
        return 'nav';
    }
    if (/(content|\bread\b|readFile|read_file)/i.test(text)) {
        return 'body';
    }
    return 'other';
}

function callSignature(call) {
    return `${call?.function?.name ?? ''}:${call?.function?.arguments ?? ''}`;
}

function roundBuckets(round) {
    const calls = round?.[0]?.tool_calls ?? [];
    return new Set(calls.map(call => toolBucket(call?.function?.name ?? '')));
}

function countBucket(rounds, bucket) {
    const seen = new Set();
    let count = 0;
    let repeats = 0;
    for (const round of rounds) {
        if (!roundBuckets(round).has(bucket)) {
            continue;
        }
        const signatures = (round?.[0]?.tool_calls ?? []).map(callSignature).join('|');
        if (bucket === 'body' && seen.has(signatures)) {
            repeats++;
            continue;
        }
        seen.add(signatures);
        count++;
    }
    if (repeats >= 2) {
        return PREP_READ_LIMIT;
    }
    return count;
}

function promptRounds(rounds) {
    const body = rounds.filter(round => roundBuckets(round).has('body'));
    const chosen = body.length >= PREP_READ_LIMIT ? body.slice(-PREP_READ_LIMIT) : rounds.slice(-PREP_READ_LIMIT);
    const last = rounds.at(-1);
    if (last && !chosen.includes(last)) {
        return [...chosen, last];
    }
    return chosen;
}

function prepStageRounds(messages) {
    return readRoundsAfterUser(messages).filter(round => {
        const text = extractMessageText(round[0]);
        return PREP_STAMP_RE.test(text) && !extractHandoff(text);
    });
}

function scoutStageRounds(messages) {
    return readRoundsAfterUser(messages).filter(round => SCOUT_TASK_RE.test(extractMessageText(round[0])));
}

function finalStageRounds(messages) {
    let lastUser = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]?.role === 'user') {
            lastUser = i;
            break;
        }
    }
    let start = -1;
    for (let i = lastUser + 1; i < messages.length; i++) {
        if (messages[i]?.role === 'assistant' && extractHandoff(extractMessageText(messages[i]))) {
            start = i;
            break;
        }
    }
    if (start < 0) {
        return [];
    }
    return readRoundsAfterUser([{ role: 'user', content: '' }, ...messages.slice(start)]);
}

function capStageTools(body, rounds) {
    const limits = {
        body: countBucket(rounds, 'body') >= PREP_READ_LIMIT,
        nav: countBucket(rounds, 'nav') >= PREP_READ_LIMIT,
        shell: countBucket(rounds, 'shell') >= PREP_READ_LIMIT
    };
    if (!Array.isArray(body.tools)) {
        return limits;
    }
    const kept = body.tools.filter(tool => {
        const bucket = toolBucket(tool?.function?.name ?? '');
        return !limits[bucket];
    });
    if (kept.length > 0) {
        body.tools = kept;
    } else {
        delete body.tools;
        delete body.tool_choice;
    }
    return limits;
}

function readRoundsAfterUser(messages) {
    let lastUser = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]?.role === 'user') {
            lastUser = i;
            break;
        }
    }
    const rounds = [];
    for (let i = lastUser + 1; i < messages.length; i++) {
        const message = messages[i];
        if (message?.role === 'assistant' && hasRealToolCall(message.tool_calls)) {
            rounds.push([message]);
            continue;
        }
        if (message?.role === 'tool' && rounds.length > 0) {
            rounds.at(-1).push(message);
        }
    }
    return rounds;
}

function latestReadTail(messages, start) {
    const slice = messages.slice(Math.max(0, start)).filter(message =>
        message?.role === 'assistant' || message?.role === 'tool' || message?.role === 'user'
    );
    let lastCall = -1;
    for (let i = slice.length - 1; i >= 0; i--) {
        if (slice[i]?.role === 'assistant' && hasRealToolCall(slice[i].tool_calls)) {
            lastCall = i;
            break;
        }
    }
    return lastCall >= 0
        ? slice.slice(lastCall)
        : slice.filter(message => message?.role === 'tool' || message?.role === 'user');
}

async function applyPrepResume(body, controller, who) {
    rememberFullTools(body);
    const messages = Array.isArray(body.messages) ? body.messages : [];
    let start = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]?.role === 'assistant' && PREP_STAMP_RE.test(extractMessageText(messages[i]))) {
            start = i;
            break;
        }
    }
    const task = latestTask(messages);
    const work = await shrinkCarryPacket(task || priorWorkAnswer(messages, start), controller, who);
    noteSourceReply(body, messages, start);
    const packedTask = body.medoedTask ? await shrinkCarryPacket(body.medoedTask, controller, who) : '';
    const rounds = prepStageRounds(messages);
    const enough = countBucket(rounds, 'body') >= PREP_READ_LIMIT;
    const reads = promptRounds(rounds).flat();
    const preparing = body.medoedTurnIntent === 'prepare';
    body.messages = putTaskInUserMessage([
        { role: 'system', content: (preparing ? SMART_PREPARE_PROMPT : SMART_PREP_RESUME_PROMPT) + (enough ? (preparing ? '\n\nЧтений достаточно. Больше файл не открывай. Ответь по уже прочитанным фактам.' : '\n\nЧтений достаточно. Больше файл не открывай. Ниже эти чтения. Отдай пакет. Путь к коду бери из них и не спрашивай человека, в каком файле функция.') : '') },
        ...(work ? [{ role: 'assistant', content: work }] : []),
        ...(reads.length > 0 ? reads : latestReadTail(messages, start))
    ], packedTask);
    stripScoutWriteTools(body);
}

function installPrepPacket(body, packet) {
    rememberFullTools(body);
    body.messages = putTaskInUserMessage([
        { role: 'system', content: body.medoedTurnIntent === 'prepare' ? SMART_PREPARE_PROMPT : SMART_PREP_FROM_SCOUT_PROMPT },
        { role: 'user', content: packet }
    ], body.medoedTask);
    stripScoutWriteTools(body);
    }

    async function applyLookupContext(body, controller, who) {
    body.medoedNoHandoff = true;
    const messages = Array.isArray(body.messages) ? body.messages : [];
    body.messages = [
        { role: 'system', content: SMART_LOOKUP_PROMPT },
        ...await currentTaskThread(messages, controller, who)
    ];
    stripEditTools(body);
}

function applySummaryContext(body) {
    delete body.tools;
    delete body.tool_choice;
    body.medoedNoHandoff = true;
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const lastUser = messages.findLast(message => message?.role === 'user');
    const lastAssistant = messages.findLast(message => message?.role === 'assistant' && extractMessageText(message).trim());
    const recent = [];
    if (lastAssistant) {
        recent.push({ role: 'assistant', content: extractMessageText(lastAssistant) });
    }
    if (lastUser) {
        recent.push({ role: 'user', content: extractMessageText(lastUser) });
    }
    body.messages = [
        { role: 'system', content: SMART_SUMMARY_PROMPT },
        ...recent
    ];
}

/** Confirm waits for a yes. The last line the person sees is always «Верно?». */
function confirmAskSuffix(text) {
    const raw = typeof text === 'string' ? text : '';
    const visible = raw.replace(/<!--[\s\S]*?-->/g, ' ');
    const last = visible.split('\n').map(line => line.trim()).filter(Boolean).at(-1) ?? '';
    const hasAsk = /^верно\s*\?$/i.test(last);
    const hasMark = CONFIRM_MARKER_RE.test(raw);
    if (hasAsk && hasMark) {
        return '';
    }
    const lines = [];
    if (!hasAsk) {
        lines.push('Верно?');
    }
    if (!hasMark) {
        lines.push('<!-- medoed:confirm -->');
    }
    return `\n${lines.join('\n')}`;
}

function applyConfirm(body) {
    delete body.tools;
    delete body.tool_choice;
    body.medoedNoHandoff = true;
    if (Array.isArray(body.messages)) {
        body.messages = [
            ...body.messages,
            { role: 'system', content: SMART_CONFIRM_PROMPT }
        ];
    }
}

function applySmalltalkContext(body) {
    delete body.tools;
    delete body.tool_choice;
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const recent = messages.filter(msg => msg?.role === 'user' || msg?.role === 'assistant').slice(-4).map(msg => ({
        role: msg.role,
        content: extractMessageText(msg)
    }));
    body.messages = [
        { role: 'system', content: SMALLTALK_SYSTEM_PROMPT },
        ...recent
    ];
}

function plainCarry(text) {
    return String(text || '')
        .replace(HANDOFF_BODY_RE, ' $1 ')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/** Drops an earlier prep note so the next one does not wrap it again. */
function withoutPrepNote(text) {
    return String(text || '')
        .replace(/<!--\s*medoed:prep\b[\s\S]*?-->/gi, '\n')
        .replace(/^[ \t]*(?:Задача|Пакет)\s*:[^\n]*$/gm, '')
        .trim();
}

function asksUser(text) {
    if (typeof text !== 'string' || !text) {
        return false;
    }
    if (CONFIRM_MARKER_RE.test(text)) {
        return true;
    }
    const outside = text.replace(HANDOFF_BODY_RE, ' ').replace(/<!--[\s\S]*?-->/g, ' ');
    const last = outside.split('\n').map(line => line.trim()).filter(Boolean).at(-1) ?? '';
    return /\?\s*$/.test(last);
}

/** An assistant answer that says what to change: a packet, a path, or steps. A question and a bare remark do not. */
function statesChange(text) {
    if (extractHandoff(text)) {
        return true;
    }
    if (asksUser(text)) {
        return false;
    }
    const plain = plainCarry(text);
    if (!plain) {
        return false;
    }
    if (PROJECT_HINT_RE.test(plain) || CODE_ANCHOR_RE.test(plain) || PLAN_MARKER_RE.test(text)) {
        return true;
    }
    if (plain.length > 80) {
        return true;
    }
    return /\b(шаг\s*\d|шаги\s*:|правки\s*:)/i.test(plain);
}

function assistantReplyNo(messages, index) {
    let count = 0;
    for (let i = 0; i <= index && i < messages.length; i++) {
        if (messages[i]?.role === 'assistant' && extractMessageText(messages[i]).trim()) {
            count++;
        }
    }
    return count;
}

/** Nearest answer that states the change, with its number among assistant replies. */
function priorWorkHit(messages, beforeIndex) {
    let fallback = null;
    for (let i = beforeIndex - 1; i >= 0; i--) {
        if (messages[i]?.role !== 'assistant') {
            continue;
        }
        const text = withoutPrepNote(extractMessageText(messages[i])).trim();
        if (!text) {
            continue;
        }
        const hit = { text, replyNo: assistantReplyNo(messages, i) };
        if (!fallback) {
            fallback = hit;
        }
        if (statesChange(text)) {
            return hit;
        }
    }
    return fallback;
}

/** Walk assistant replies upward and keep the nearest one that states the change. */
function priorWorkAnswer(messages, beforeIndex) {
    return priorWorkHit(messages, beforeIndex)?.text || '';
}

/** The current task is the latest «Задача:» note. The chat is not searched while this note exists. */
function latestTask(messages) {
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]?.role !== 'assistant') {
            continue;
        }
        const notes = extractMessageText(messages[i]).match(/<!--\s*medoed:prep\b[\s\S]*?-->/gi) || [];
        for (let n = notes.length - 1; n >= 0; n--) {
            const body = notes[n].match(/Задача\s*:\s*([\s\S]*?)(?:-->\s*)?$/i);
            const task = cleanTaskText((body?.[1] || '').replace(/-->\s*$/, ''));
            if (task) {
                return task;
            }
        }
    }
    return '';
}

function taskNote(task) {
    if (!task) {
        return '';
    }
    return `<!-- medoed:prep\nЗадача: ${task}\n-->`;
}

/** Text of a «Верно?» reply, without the question line. That text is the current task. */
function confirmTaskText(text) {
    const visible = String(text || '').replace(/<!--[\s\S]*?-->/g, '\n');
    const lines = visible.split('\n').map(line => line.trim()).filter(Boolean);
    if (/^верно\s*\?$/i.test(lines.at(-1) || '')) {
        lines.pop();
    }
    return cleanTaskText(lines.join('\n'));
}

function noteSourceReply(body, messages, beforeIndex) {
    const hit = priorWorkHit(messages, beforeIndex >= 0 ? beforeIndex : messages.length);
    if (hit?.replyNo) {
        body.medoedSourceReply = hit.replyNo;
    }
    return hit;
}

const REWRITE_TASK_ASK = [
    'Собери одну актуальную задачу для prep.',
    'Ниже прошлая формулировка и новая реплика пользователя.',
    'Если новая реплика — отдельная команда или новая задача (запустить, перезапустить, пересобрать, проверить, сделать другое), задача — только новая реплика. Прошлую не добавляй.',
    'Если новая реплика уточняет или поправляет прошлую задачу, перепиши прошлую: новая реплика заменяет то, что ей противоречит.',
    'Короткое согласие (да, верно, выполняй) не заменяет задачу: оставь прошлую формулировку целиком.',
    'Один связный текст.',
    'Не пиши строки «Задача:» и «Пакет:». Не копируй старые пометки.'
].join('\n');

/** Leaked tool markup or a marker leftover («-->») is not a task. */
function isTaskJunk(text) {
    return /｜DSML｜|<\s*\/?\s*(?:tool_call|invoke|parameter)\b/i.test(text) || !/[\p{L}\p{N}]{3,}/u.test(text);
}

function cleanTaskText(text) {
    const cleaned = plainCarry(withoutPrepNote(text))
        .replace(/(?:^|\s)(?:Задача|Пакет)\s*:\s*/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return cleaned && isTaskJunk(cleaned) ? '' : cleaned;
}

async function rewriteCarryTask(previous, current, controller, who, intent) {
    const prior = cleanTaskText(previous);
    const next = cleanTaskText(current);
    if (!prior) {
        return next;
    }
    if (!next || prior === next || intent === 'confirm' || intent === 'smalltalk' || intent === 'summary' || intent === 'lookup' || intent === 'readonly' || intent === 'recap') {
        pipelineLog('task', { action: 'keep-prior', prior, next, intent: intent || '' });
        return prior;
    }
    const route = store.resolveSmartRole('scout');
    if (!route) {
        pipelineLog('task', { action: 'fallback', prior, next, result: next, reason: 'no-scout' });
        return next;
    }
    try {
        const turn = await askScoutDone(
            route,
            controller,
            who,
            REWRITE_TASK_ASK,
            `Прошлая формулировка:\n${prior}\n\nНовая реплика:\n${next}`
        );
        const rewritten = cleanTaskText(turn.content);
        if (rewritten) {
            pipelineLog('task', { action: 'rewrite', prior, next, result: rewritten });
            return rewritten;
        }
        pipelineLog('task', { action: 'keep-prior', prior, next, intent: intent || '', reason: 'rewrite-junk' });
        return prior;
    } catch (error) {
        log(`task rewrite skipped -> ${error instanceof Error ? error.message : 'error'}`);
    }
    pipelineLog('task', { action: 'fallback', prior, next, result: next, reason: 'scout-error' });
    return next;
}

const PREP_CARRY_CHARS = 10_000;
const PREP_CARRY_ASK = [
    'Сожми пакет для следующего шага prep.',
    'Оставь цель, пути, цитаты и шаги. Если вывод в конце, оставь и его.',
    'Уложись примерно в 10000 символов.',
    'Не обрывай слово и не обрывай предложение.'
].join('\n');

async function shrinkCarryPacket(packet, controller, who) {
    const text = String(packet || '').trim();
    if (!text) {
        return '';
    }
    if (text.length <= PREP_CARRY_CHARS) {
        return plainCarry(text);
    }
    const route = store.resolveSmartRole('scout');
    if (!route) {
        return plainCarry(text);
    }
    try {
        const turn = await askScoutDone(route, controller, who, PREP_CARRY_ASK, text);
        const shrunk = plainCarry(turn.content);
        if (shrunk) {
            return shrunk;
        }
    } catch (error) {
        log(`prep carry shrink skipped -> ${error instanceof Error ? error.message : 'error'}`);
    }
    return plainCarry(text);
}

function taskSeed(messages, intent) {
    const tasks = [];
    for (let i = messages.length - 1; i >= 0 && tasks.length < 3; i--) {
        if (messages[i]?.role !== 'assistant') {
            continue;
        }
        const notes = extractMessageText(messages[i]).match(/<!--\s*medoed:prep\b[\s\S]*?-->/gi) || [];
        for (let n = notes.length - 1; n >= 0 && tasks.length < 3; n--) {
            const line = notes[n].match(/Задача\s*:\s*([^\n]*)/i);
            const task = cleanTaskText(line?.[1] || '');
            if (task) {
                tasks.push(task);
            }
        }
    }
    let stored = tasks[0] || '';
    if (intent === 'confirm' && tasks[1] && stored.length + 80 < tasks[1].length) {
        stored = tasks[1];
    }
    if (stored) {
        return stored;
    }
    const nearest = messages.findLast(message => message?.role === 'assistant' && extractMessageText(message).trim());
    const agreed = confirmTaskText(extractMessageText(nearest));
    if (agreed && (CONFIRM_MARKER_RE.test(extractMessageText(nearest)) || /верно\s*\?/i.test(extractMessageText(nearest)))) {
        return agreed;
    }
    const priorWork = priorWorkAnswer(messages, messages.length);
    if (priorWork && !isTaskJunk(priorWork)) {
        return priorWork;
    }
    const packet = latestHandoff(messages)?.packet || '';
    return packet && !isTaskJunk(packet) ? packet : '';
}

async function prepCarryNote(body, controller, who) {
    const task = body.medoedTask || await rewriteCarryTask(taskSeed(body.messages || [], body.medoedIntent), body.medoedUserText, controller, who, body.medoedIntent);
    const note = taskNote(task);
    return note || PREP_STAMP;
}

function stampPrepBuffer(buffer, contentType, note) {
    const carried = note || PREP_STAMP;
    if (!contentType.includes('text/event-stream')) {
        try {
            const parsed = JSON.parse(buffer.toString('utf8'));
            const message = parsed?.choices?.[0]?.message;
            if (message && typeof message === 'object') {
                const content = typeof message.content === 'string' ? message.content : '';
                message.content = `${content}\n${carried}`;
            }
            return Buffer.from(JSON.stringify(parsed));
        } catch {
            return buffer;
        }
    }
    const head = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `\n${carried}` } }] })}\n\n`;
    return Buffer.concat([Buffer.from(head), buffer]);
}

function extractHandoff(text) {
    if (typeof text !== 'string' || !text) {
        return '';
    }
    HANDOFF_BODY_RE.lastIndex = 0;
    let packet = '';
    for (const match of text.matchAll(HANDOFF_BODY_RE)) {
        packet = match[1].trim();
    }
    return packet;
}

function latestHandoff(messages) {
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]?.role !== 'assistant') {
            continue;
        }
        const packet = extractHandoff(extractMessageText(messages[i]));
        if (packet) {
            return { index: i, packet };
        }
    }
    return undefined;
}

function applyReadOnlyPlanGate(body, prompt) {
    if (!Array.isArray(body.medoedFullTools) && Array.isArray(body.tools)) {
        body.medoedFullTools = body.tools;
    }
    if (Array.isArray(body.tools)) {
        const filtered = withoutFileEdits(body.tools);
        if (filtered.length > 0) {
            body.tools = filtered;
        } else {
            delete body.tools;
            delete body.tool_choice;
        }
    }
    if (Array.isArray(body.messages)) {
        body.messages = [
            ...body.messages,
            { role: 'system', content: prompt }
        ];
    }
}

function sourceReplyLine(body) {
    const replyNo = Number(body?.medoedSourceReply);
    if (!replyNo) {
        return '';
    }
    return `Ответ №${replyNo}. Бери этот ответ. Более поздние путаные ответы его не отменяют.\n`;
}

function finalHistory(messages) {
    const from = latestHandoff(messages)?.index ?? 0;
    const rounds = readRoundsAfterUser([{ role: 'user', content: '' }, ...messages.slice(from)]);
    const keep = new Set([
        ...rounds.filter(round => roundBuckets(round).has('body')).slice(-PREP_READ_LIMIT),
        ...rounds.slice(-PREP_READ_LIMIT)
    ]);
    return rounds.filter(round => keep.has(round)).flat();
}

function normalizeCallKey(call) {
    const name = String(call?.function?.name ?? '');
    const raw = String(call?.function?.arguments ?? '');
    if (SHELL_TOOL_RE.test(name)) {
        try {
            const parsed = JSON.parse(raw);
            if (typeof parsed?.command === 'string') {
                const cmd = parsed.command
                    .replace(/^\s*sleep\s+\d+\s*[;&]+\s*/gi, '')
                    .replace(/\s*2>&1\b.*$/g, '')
                    .replace(/\s*\|\s*(?:tail|head)\b.*$/gi, '')
                    .split(/\s+/)
                    .filter(token => token && !token.startsWith('-'))
                    .join(' ')
                    .trim();
                return `${name}\u0000${cmd}`;
            }
        } catch {
            // fall through to raw key
        }
    }
    return `${name}\u0000${raw}`;
}

/** The last assistant turn repeats a tool call made earlier since the last user message / handoff / code edit. */
function repeatsEarlierCall(messages) {
    const handoff = latestHandoff(messages)?.index;
    let from = handoff ?? 0;
    if (handoff === undefined) {
        for (let i = messages.length - 1; i >= 0; i--) {
            if (messages[i]?.role === 'user') {
                from = i + 1;
                break;
            }
        }
    }
    for (let i = messages.length - 1; i >= from; i--) {
        const tc = messages[i]?.tool_calls;
        if (messages[i]?.role === 'assistant' && Array.isArray(tc) && tc.some(c => isCodeEdit(c?.function?.name ?? ''))) {
            from = i + 1;
            break;
        }
    }
    const calls = [];
    for (const message of messages.slice(from)) {
        if (message?.role !== 'assistant' || !Array.isArray(message.tool_calls)) {
            continue;
        }
        calls.push(message.tool_calls.map(normalizeCallKey));
    }
    const last = calls.pop() ?? [];
    const earlier = new Set(calls.flat());
    return last.some(key => earlier.has(key));
}

const chatCallMemory = new Map();
const CHAT_MEMORY_LIMIT = 200;
const COMPOSE_UP_RE = /\bdocker[\s-]+compose\b[^|;&]*\bup\b|\bdocker-compose\b[^|;&]*\bup\b/i;

function chatCallFamily(call) {
    const name = String(call?.function?.name ?? '');
    if (SHELL_TOOL_RE.test(name)) {
        try {
            const command = JSON.parse(String(call?.function?.arguments ?? ''))?.command;
            if (typeof command === 'string' && COMPOSE_UP_RE.test(command)) {
                return { key: 'compose-up', limit: 3 };
            }
        } catch {
            // use the plain key
        }
    }
    return { key: normalizeCallKey(call), limit: 4 };
}

const TOOL_CEILING_SOFT = 15;
const TOOL_CEILING_HARD = 25;
const CEILING_SOFT_SENTENCE = 'Ты уже сделал много вызовов подряд. Заверши работу и отчитайся текстом, новых проверок не начинай.';
const CEILING_HARD_SENTENCE = 'Лимит вызовов исчерпан. Инструментов больше нет: ответь текстом, что сделано и что осталось.';

function chatKeyOf(messages) {
    const first = Array.isArray(messages) ? messages.find(message => message?.role === 'user') : undefined;
    const text = typeof first?.content === 'string' ? first.content : JSON.stringify(first?.content ?? '');
    return text ? createHash('sha1').update(text).digest('hex') : '';
}

/** Tool calls made in this chat since the last user message or code edit; read after chatRepeatLimitHit has updated the memory. */
function chatToolTotal(messages) {
    const key = chatKeyOf(messages);
    return key ? (chatCallMemory.get(key)?.total ?? 0) : 0;
}

function appendSystemSentence(body, sentence) {
    const system = body.messages?.find(message => message?.role === 'system' && typeof message.content === 'string');
    if (system && !system.content.includes(sentence)) {
        system.content = `${system.content}\n\n${sentence}`;
    }
}

/** Counts tool calls across the whole chat (the IDE sends only a short window); the chat is keyed by its first user message. */
function chatRepeatLimitHit(messages) {
    if (!Array.isArray(messages)) {
        return false;
    }
    const chatKey = chatKeyOf(messages);
    if (!chatKey) {
        return false;
    }
    let memory = chatCallMemory.get(chatKey);
    if (!memory) {
        if (chatCallMemory.size >= CHAT_MEMORY_LIMIT) {
            chatCallMemory.delete(chatCallMemory.keys().next().value);
        }
        memory = { seen: new Set(), counts: new Map(), lastUser: '', total: 0 };
        chatCallMemory.set(chatKey, memory);
    }
    const lastUser = [...messages].reverse().find(message => message?.role === 'user');
    const lastUserText = typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content ?? '');
    if (memory.lastUser && memory.lastUser !== lastUserText) {
        memory.counts.clear();
        memory.total = 0;
    }
    memory.lastUser = lastUserText;
    let lastCalls = [];
    for (const message of messages) {
        if (message?.role !== 'assistant' || !Array.isArray(message.tool_calls)) {
            continue;
        }
        lastCalls = [];
        for (const call of message.tool_calls) {
            const family = chatCallFamily(call);
            lastCalls.push(family);
            const id = call?.id ? String(call.id) : '';
            if (id && memory.seen.has(id)) {
                continue;
            }
            if (id) {
                memory.seen.add(id);
            }
            if (isCodeEdit(call?.function?.name ?? '')) {
                memory.counts.clear();
                memory.total = 0;
            } else {
                memory.counts.set(family.key, (memory.counts.get(family.key) ?? 0) + 1);
                memory.total += 1;
            }
        }
    }
    for (const [key, count] of memory.counts) {
        if (count >= (key === 'compose-up' ? 3 : 4)) {
            return true;
        }
    }
    return false;
}

const REPEAT_SENTENCE = 'Ты уже выполнял такой же вызов, результат выше. Не повторяй. Запиши правку или ответь текстом.';

function installFinalReads(body, messages) {
    rememberClosedPacket(body);
    rememberFullTools(body);
    const found = latestHandoff(messages);
    const packet = found?.packet || finalFallbackPacket(body) || 'Продолжи правку по сохранённой задаче.';
    installFinalPacket(body, packet);
    const rounds = finalStageRounds(messages);
    const history = finalHistory(messages);
    body.messages.push(...(history.length > 0 ? history : latestReadTail(messages, found?.index ?? 0)));
    if (repeatsEarlierCall(messages) || chatRepeatLimitHit(messages)) {
        capReadTools(body, REPEAT_SENTENCE, true);
    }
    if (countBucket(rounds, 'body') >= PREP_READ_LIMIT) {
        capReadTools(body, 'Чтений достаточно. Больше не читай. Запиши правку или ответь текстом.');
    }
}

function installSameJob(body, messages) {
    rememberClosedPacket(body);
    rememberFullTools(body);
    const found = latestHandoff(messages);
    const packet = found?.packet || finalFallbackPacket(body) || 'Продолжи правку по сохранённой задаче.';
    installFinalPacket(body, packet);
    const history = finalHistory(messages);
    body.messages.push(...(history.length > 0 ? history : latestReadTail(messages, 0)));
    if (repeatsEarlierCall(messages) || chatRepeatLimitHit(messages)) {
        capReadTools(body, REPEAT_SENTENCE, true);
    }
    const spent = finalStageRounds(messages);
    if (countBucket(spent, 'body') >= PREP_READ_LIMIT) {
        capReadTools(body, 'Чтений достаточно. Больше не читай. Запиши правку или ответь текстом.');
    }
}

function installFinalPacket(body, packet) {
    const tools = Array.isArray(body.medoedFullTools) ? body.medoedFullTools : body.tools;
    body.messages = [
        { role: 'system', content: FINAL_SYSTEM_PROMPT },
        { role: 'user', content: `${sourceReplyLine(body)}${packet}` }
    ];
    if (Array.isArray(tools) && tools.length > 0) {
        body.tools = tools;
    }
}

function applyFinalContext(body) {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const found = latestHandoff(messages);
    if (!found) {
        return;
    }
    const assistant = messages[found.index];
    const thread = [];
    if (Array.isArray(assistant?.tool_calls) && assistant.tool_calls.length > 0) {
        thread.push({ role: 'assistant', content: null, tool_calls: assistant.tool_calls });
    }
    for (const message of messages.slice(found.index + 1)) {
        if (message?.role === 'tool' || message?.role === 'assistant' || message?.role === 'user') {
            thread.push(message);
        }
    }
    installFinalPacket(body, found.packet);
    body.messages.push(...thread);
}

function hasRealToolCall(value) {
    if (!Array.isArray(value)) {
        return false;
    }
    return value.some(call => call && (call.id || call.function?.name || call.function?.arguments));
}

function inspectCompletion(buffer, contentType) {
    const text = buffer.toString('utf8');
    if (!contentType.includes('text/event-stream') && text.trim().startsWith('{')) {
        try {
            const parsed = JSON.parse(text);
            const message = parsed?.choices?.[0]?.message ?? {};
            return {
                content: typeof message.content === 'string' ? message.content : '',
                tools: hasRealToolCall(message.tool_calls),
                usage: parsed.usage && typeof parsed.usage === 'object' ? parsed.usage : null
            };
        } catch {
            // Not JSON. Fall through to the SSE reader.
        }
    }
    let content = '';
    let tools = false;
    let usage = null;
    for (const block of text.split(/\r?\n\r?\n/)) {
        const data = block.split(/\r?\n/)
            .filter(line => line.startsWith('data:'))
            .map(line => line.slice(5).trimStart())
            .join('\n')
            .trim();
        if (!data || data === '[DONE]') {
            continue;
        }
        try {
            const chunk = JSON.parse(data);
            const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
            const delta = choice?.delta;
            const message = choice?.message;
            if (typeof delta?.content === 'string') {
                content += delta.content;
            }
            if (typeof message?.content === 'string') {
                content += message.content;
            }
            if (hasRealToolCall(delta?.tool_calls) || hasRealToolCall(message?.tool_calls)) {
                tools = true;
            }
            if (chunk.usage && typeof chunk.usage === 'object') {
                usage = chunk.usage;
            }
        } catch {
            // A non-JSON SSE frame is not part of the model text.
        }
    }
    return { content, tools, usage };
}

function textAfterMarker(text, marker) {
    const source = String(text || '');
    const at = source.search(marker);
    if (at < 0) {
        return '';
    }
    return source.slice(at).replace(marker, '').replace(/<!--[\s\S]*?-->/g, ' ').replace(/\s+/g, ' ').trim();
}

function scoutTaskText(text) {
    const source = String(text || '');
    let found = '';
    for (const match of source.matchAll(/<!--\s*medoed:scout-task\b([^]*?)-->/gi)) {
        const inner = match[1].replace(/\s+/g, ' ').trim();
        if (inner) {
            found = inner;
        }
    }
    return found;
}

function scoutTaskNote(ask) {
    const text = String(ask || '').trim();
    return text ? `<!-- medoed:scout-task\n${text}\n-->` : '<!-- medoed:scout-task -->';
}

function installTodoScout(body, messages) {
    if (!Array.isArray(body.medoedTodoSource)) {
        body.medoedTodoSource = messages;
    }
    const source = body.medoedTodoSource;
    rememberClosedPacket(body);
    rememberFullTools(body);
    const found = latestHandoff(source);
    const task = String(body.medoedTask || '').trim();
    const parts = [];
    if (task) {
        parts.push(`Задача:\n${task}`);
    }
    if (found?.packet) {
        parts.push(`Пакет:\n${found.packet}`);
    }
    body.messages = [
        { role: 'system', content: SCOUT_TODO_PROMPT },
        { role: 'user', content: parts.join('\n\n') || 'Список дел ниже.' }
    ];
    body.messages.push(...latestReadTail(source, 0));
    restoreScoutTools(body);
}

function installScoutFetch(body, ask) {
    rememberClosedPacket(body);
    rememberFullTools(body);
    const task = String(ask || '').trim() || body.medoedScoutAsk || 'Найди путь и короткую цитату.';
    body.medoedScoutAsk = task;
    body.messages = [
        { role: 'system', content: SCOUT_FETCH_PROMPT },
        { role: 'user', content: task }
    ];
    restoreScoutTools(body);
}

function capReadTools(body, sentence, includeShell = false) {
    if (Array.isArray(body.tools)) {
        const kept = body.tools.filter(tool => {
            const bucket = toolBucket(tool?.function?.name ?? '');
            return bucket !== 'body' && (!includeShell || bucket !== 'shell');
        });
        if (kept.length > 0) {
            body.tools = kept;
        } else {
            delete body.tools;
            delete body.tool_choice;
        }
    }
    const system = body.messages?.find(message => message?.role === 'system' && typeof message.content === 'string');
    if (system && !system.content.includes(sentence)) {
        system.content = `${system.content}\n\n${sentence}`;
    }
}

function handoffPrefix(packet, replyNo) {
    const open = replyNo ? `<!-- medoed:handoff-body reply="${replyNo}" -->` : '<!-- medoed:handoff-body -->';
    return `${open}\n${packet}\n<!-- /medoed:handoff-body -->\n`;
}

async function prefixCompletion(response, prefix) {
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('text/event-stream') && response.body) {
        const head = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: prefix } }] })}\n\n`;
        const reader = response.body.getReader();
        const stream = new ReadableStream({
            async start(controller) {
                controller.enqueue(new TextEncoder().encode(head));
                try {
                    while (true) {
                        const step = await reader.read();
                        if (step.done) {
                            break;
                        }
                        controller.enqueue(step.value);
                    }
                } finally {
                    controller.close();
                }
            }
        });
        return new Response(stream, { status: response.status, headers: response.headers });
    }
    const raw = await response.text();
    try {
        const parsed = JSON.parse(raw);
        const message = parsed?.choices?.[0]?.message;
        if (message && typeof message === 'object') {
            message.content = prefix + (typeof message.content === 'string' ? message.content : '');
        }
        return new Response(JSON.stringify(parsed), {
            status: response.status,
            headers: { 'content-type': 'application/json' }
        });
    } catch {
        return new Response(raw, { status: response.status, headers: response.headers });
    }
}

async function prefixHandoff(response, packet, replyNo) {
    return prefixCompletion(response, handoffPrefix(packet, replyNo));
}

/**
 * A handoff packet replaces the chat. Scout's packet goes to prep.
 * Prep's packet goes to final.
 */
async function maybeHandoffToFinal(response, body, route, controller, attempt, recordAttempt, who) {
    rememberClosedPacket(body);
    let replay = () => undefined;
    const sendFinal = async packet => {
        if (body.medoedTurnIntent === 'prepare') {
            return replay();
        }
        const preferred = body.medoedSmartModels?.final;
        const finalRoute = store.resolveSmartRole('final', typeof preferred === 'string' ? preferred : undefined);
        if (!finalRoute) {
            log('smart handoff skipped: no model for final');
            return replay();
        }
        pipelineLog('handoff', { from: route.smartRole || 'prep', to: 'final', packet });
        installFinalPacket(body, packet);
        stats.upstreamRequests++;
        attachRolePrompt(body, 'final');
        promptLog({
            role: 'final',
            mode: 'packet',
            model: finalRoute.id,
            user: body.user,
            messages: body.messages
        });
        const next = await openUpstream({ route: finalRoute, body, controller, timeoutMs: UPSTREAM_TIMEOUT_MS });
        return { route: finalRoute, response: await prefixHandoff(next, packet, body.medoedSourceReply) };
    };
    if (body.medoedNoHandoff || !response.ok || (route.smartRole !== 'scout' && route.smartRole !== 'prep')) {
        return undefined;
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    replay = () => ({
        route,
        response: new Response(buffer, { status: response.status, headers: response.headers })
    });
    const contentType = response.headers.get('content-type') ?? '';
    const look = inspectCompletion(buffer, contentType);
    const marked = extractHandoff(look.content);
    if (route.smartRole === 'scout' && route.smartMode === 'fetch') {
        if (look.tools && body.medoedScoutReadsDone) {
            const found = (body.messages || []).filter(message => message?.role === 'tool').map(message => String(message.content || '')).join('\n\n').trim();
            const addition = found || body.medoedScoutAsk || '';
            if (!addition) {
                return replay();
            }
            pipelineLog('handoff', { from: 'scout', to: 'prep', mode: 'fetch', packet: addition, reason: 'read-limit' });
            const preferredPrep = body.medoedSmartModels?.prep;
            const prepRoute = store.resolveSmartRole('prep', typeof preferredPrep === 'string' ? preferredPrep : undefined);
            if (!prepRoute) {
                return replay();
            }
            prepRoute.smartMode = 'resume';
            installPrepPacket(body, `Дополнение скаута:\n${addition}`);
            stats.upstreamRequests++;
            attachRolePrompt(body, 'prep');
            const prepResponse = await openUpstream({ route: prepRoute, body, controller, timeoutMs: UPSTREAM_TIMEOUT_MS });
            return maybeHandoffToFinal(prepResponse, body, prepRoute, controller, attempt, recordAttempt, who);
        }
        if (look.tools) {
            const note = scoutTaskText(look.content) ? '' : scoutTaskNote(body.medoedScoutAsk);
            const stamped = note ? stampPrepBuffer(buffer, contentType, note) : buffer;
            return { route, response: new Response(stamped, { status: response.status, headers: response.headers }) };
        }
        const addition = textAfterMarker(look.content, PREP_ADD_RE) || look.content.replace(/<!--[\s\S]*?-->/g, ' ').trim();
        if (!addition || isTextToolCall(look.content) || isTextToolCall(addition)) {
            const packet = finalFallbackPacket(body);
            if (!packet) {
                return replay();
            }
            return sendFinal(packet);
        }
        pipelineLog('handoff', { from: 'scout', to: 'prep', mode: 'fetch', packet: addition });
        const preferredPrep = body.medoedSmartModels?.prep;
        const prepRoute = store.resolveSmartRole('prep', typeof preferredPrep === 'string' ? preferredPrep : undefined);
        if (!prepRoute) {
            return replay();
        }
        prepRoute.smartMode = 'resume';
        installPrepPacket(body, `Дополнение скаута:\n${addition}`);
        stats.upstreamRequests++;
        attachRolePrompt(body, 'prep');
        const prepResponse = await openUpstream({ route: prepRoute, body, controller, timeoutMs: UPSTREAM_TIMEOUT_MS });
        return maybeHandoffToFinal(prepResponse, body, prepRoute, controller, attempt, recordAttempt, who);
    }
    if (route.smartRole === 'scout' && route.smartMode === 'todo') {
        const saved = () => {
            const base = finalFallbackPacket(body);
            const found = (body.messages || []).filter(message => message?.role === 'tool').map(message => String(message.content || '')).join('\n\n').trim();
            if (!found || !base) {
                return base || found;
            }
            return base.includes(found.slice(0, 60)) ? base : `${base}\n\nЧтение:\n${found}`;
        };
        if (look.tools && body.medoedScoutReadsDone) {
            const packet = saved();
            if (!packet) {
                return replay();
            }
            return sendFinal(packet);
        }
        if (look.tools) {
            const note = TODO_RE.test(look.content) ? '' : '<!-- medoed:todo -->';
            const stamped = note ? stampPrepBuffer(buffer, contentType, note) : buffer;
            return { route, response: new Response(stamped, { status: response.status, headers: response.headers }) };
        }
        if (marked) {
            return sendFinal(packetWithTask(body, marked));
        }
        body.medoedTodoMiss = (body.medoedTodoMiss || 0) + 1;
        if (body.medoedTodoMiss <= PREP_READ_LIMIT) {
            installTodoScout(body, body.medoedTodoSource || []);
            const system = body.messages.find(message => message?.role === 'system' && typeof message.content === 'string');
            const sentence = 'Маркера пакета нет. Вызови инструмент чтения. Текст без маркера в final не отправляй.';
            if (system && !system.content.includes(sentence)) {
                system.content = `${system.content}\n\n${sentence}`;
            }
            restoreScoutTools(body);
            const preferredScout = body.medoedSmartModels?.scout;
            const scoutRoute = store.resolveSmartRole('scout', typeof preferredScout === 'string' ? preferredScout : undefined);
            if (!scoutRoute) {
                return replay();
            }
            scoutRoute.smartMode = 'todo';
            stats.upstreamRequests++;
            attachRolePrompt(body, 'scout');
            const scoutResponse = await openUpstream({ route: scoutRoute, body, controller, timeoutMs: UPSTREAM_TIMEOUT_MS });
            return maybeHandoffToFinal(scoutResponse, body, scoutRoute, controller, attempt, recordAttempt, who);
        }
        const fallback = finalFallbackPacket(body);
        if (!fallback) {
            return replay();
        }
        return sendFinal(fallback);
    }
    if (route.smartRole === 'scout') {
        // A work turn ends only when prep asks the user or final answers. Scout prose is not an ending.
        const scoutMayEnd = route.smartMode === 'smalltalk' || route.smartMode === 'summary' || route.smartMode === 'lookup' || route.smartMode === 'confirm' || route.smartMode === 'direct' || route.smartMode === 'explicit';
        const forwarded = !look.tools && !scoutMayEnd ? look.content.trim() : '';
        const packet = marked || forwarded;
        if (!packet) {
            const note = taskNote(body.medoedTask);
            if (!note || PREP_STAMP_RE.test(look.content)) {
                return replay();
            }
            pipelineLog('task', { action: 'stamp', task: body.medoedTask, mode: route.smartMode || '' });
            return {
                route,
                response: new Response(stampPrepBuffer(buffer, contentType, note), { status: response.status, headers: response.headers })
            };
        }
        if (route.smartMode !== 'read') {
            log(`smart scout prose -> prep mode=${route.smartMode || 'none'}`);
        }
        pipelineLog('handoff', { from: 'scout', to: 'prep', mode: route.smartMode || '', packet });
        const preferredPrep = body.medoedSmartModels?.prep;
        const prepRoute = store.resolveSmartRole('prep', typeof preferredPrep === 'string' ? preferredPrep : undefined);
        if (!prepRoute) {
            log('smart handoff skipped: no model for prep');
            return replay();
        }
        prepRoute.smartMode = 'packet';
        attempt.usage = look.usage;
        attempt.text = look.content;
        await recordAttempt('completed');
        attempt.usage = null;
        attempt.text = '';
        attempt.extra = 0;
        attempt.finish = null;
        attempt.errorSeen = false;
        installPrepPacket(body, packet);
        stats.upstreamRequests++;
        const prepResponse = await openUpstream({ route: prepRoute, body, controller, timeoutMs: UPSTREAM_TIMEOUT_MS });
        return maybeHandoffToFinal(prepResponse, body, prepRoute, controller, attempt, recordAttempt, who);
    }
    const sendScoutLookup = async ask => {
        if ((body.medoedScoutFetch || 0) >= 2) {
            return null;
        }
        body.medoedScoutFetch = (body.medoedScoutFetch || 0) + 1;
        pipelineLog('handoff', { from: 'prep', to: 'scout', mode: 'fetch', packet: ask });
        const preferredScout = body.medoedSmartModels?.scout;
        const scoutRoute = store.resolveSmartRole('scout', typeof preferredScout === 'string' ? preferredScout : undefined);
        if (!scoutRoute) {
            return replay();
        }
        scoutRoute.smartMode = 'fetch';
        installScoutFetch(body, ask);
        stats.upstreamRequests++;
        attachRolePrompt(body, 'scout');
        const scoutResponse = await openUpstream({ route: scoutRoute, body, controller, timeoutMs: UPSTREAM_TIMEOUT_MS });
        return maybeHandoffToFinal(scoutResponse, body, scoutRoute, controller, attempt, recordAttempt, who);
    };
    if (SCOUT_TASK_RE.test(look.content) && !look.tools) {
        const sent = await sendScoutLookup(textAfterMarker(look.content, SCOUT_TASK_RE));
        if (sent) {
            return sent;
        }
    }
    if (look.tools && !marked) {
        const note = await prepCarryNote(body, controller, who);
        pipelineLog('handoff', { from: 'prep', to: 'client', reason: 'tool', note });
        const stamped = stampPrepBuffer(buffer, contentType, note);
        return {
            route,
            response: new Response(stamped, { status: response.status, headers: response.headers })
        };
    }
    if (body.medoedTurnIntent === 'prepare') {
        return replay();
    }
    let endLabel = '';
    if (!marked && !look.tools && !SCOUT_TASK_RE.test(look.content)) {
        endLabel = await askPrepEnd(look.content, controller, who);
        if (endLabel === 'lookup') {
            const sent = await sendScoutLookup(look.content.trim());
            if (sent) {
                return sent;
            }
            const fallback = finalFallbackPacket(body);
            if (fallback) {
                return sendFinal(fallback);
            }
        }
        if (endLabel === 'ask') {
            pipelineLog('handoff', { from: 'prep', to: 'user', reason: 'ask' });
            const note = taskNote(body.medoedTask);
            if (!note || PREP_STAMP_RE.test(look.content)) {
                return replay();
            }
            pipelineLog('task', { action: 'stamp', task: body.medoedTask, mode: route.smartMode || '' });
            return {
                route,
                response: new Response(stampPrepBuffer(buffer, contentType, note), { status: response.status, headers: response.headers })
            };
        }
    }
    if (asksUser(look.content) && !marked && endLabel !== 'packet') {
        pipelineLog('handoff', { from: 'prep', to: 'user', reason: 'question' });
        const note = taskNote(body.medoedTask);
        if (!note || PREP_STAMP_RE.test(look.content)) {
            return replay();
        }
        pipelineLog('task', { action: 'stamp', task: body.medoedTask, mode: route.smartMode || '' });
        return {
            route,
            response: new Response(stampPrepBuffer(buffer, contentType, note), { status: response.status, headers: response.headers })
        };
    }
    const offered = marked || look.content.trim();
    const packet = isTextToolCall(offered)
        ? finalFallbackPacket(body)
        : (endLabel === 'packet' && !marked ? packetWithTask(body, offered) : offered);
    if (!packet || isTextToolCall(packet)) {
        return replay();
    }
    const preferred = body.medoedSmartModels?.final;
    const finalRoute = store.resolveSmartRole('final', typeof preferred === 'string' ? preferred : undefined);
    if (!finalRoute) {
        log('smart handoff skipped: no model for final');
        return replay();
    }
    attempt.usage = look.usage;
    attempt.text = look.content;
    await recordAttempt('completed');
    attempt.usage = null;
    attempt.text = '';
    attempt.extra = 0;
    attempt.finish = null;
    attempt.errorSeen = false;
    pipelineLog('handoff', { from: 'prep', to: 'final', packet });
    installFinalPacket(body, packet);
    stats.upstreamRequests++;
    attachRolePrompt(body, 'final');
    promptLog({
        role: 'final',
        mode: 'packet',
        model: finalRoute.id,
        user: body.user,
        messages: body.messages
    });
    const next = await openUpstream({ route: finalRoute, body, controller, timeoutMs: UPSTREAM_TIMEOUT_MS });
    return { route: finalRoute, response: await prefixHandoff(next, packet, body.medoedSourceReply) };
}

/**
 * A classifier call the provider answered is billed like any other call. The provider reports no
 * token counts for classification, so the input is estimated from the text; the price is the
 * classifier's own `costIn` (0 until the administrator sets it).
 */
async function recordClassifierCall(who, clsRoute, text) {
    if (!ledger || !who) {
        return;
    }
    const usage = { prompt_tokens: estimateTokens(text), completion_tokens: 0 };
    const cost = computeUsageCost(clsRoute, usage, store.config.billing);
    const record = {
        attemptId: randomUUID(),
        turnId: who.turnId,
        userId: who.userId,
        model: clsRoute.id,
        provider: clsRoute.providerName ?? '',
        role: 'classifier',
        status: 'completed',
        promptTokens: cost.promptTokens,
        completionTokens: 0,
        cachedTokens: 0,
        costUsd: usdString(cost.usd),
        costSource: 'estimated',
        usdRate: cost.rate
    };
    try {
        await ledger.settle(record);
    } catch (error) {
        log(`LEDGER WRITE FAILED user=${who.userId} attempt=${record.attemptId} model=${clsRoute.id} cost_usd=${record.costUsd} status=completed reason=${error?.code ?? error?.message}`);
    }
}

async function classifySmartLabel(text, who) {
    const classifier = store.config.classifier;
    const clsRoute = store.resolveClassifier();
    if (!clsRoute || !text) {
        return undefined;
    }
    try {
        const predictions = await openClassification({ route: clsRoute, text, timeoutMs: UPSTREAM_TIMEOUT_MS });
        await recordClassifierCall(who, clsRoute, text);
        const top = predictions?.[0];
        if (!top) {
            return undefined;
        }
        const minConf = typeof classifier?.minConfidence === 'number' ? classifier.minConfidence : 0.5;
        if (top.confidence < minConf) {
            return undefined;
        }
        log(`smart classify -> label=${top.label} confidence=${top.confidence.toFixed(2)}`);
        return top.label;
    } catch (error) {
        log(`smart classify skipped -> ${error instanceof UpstreamError ? error.code : 'error'}`);
        return undefined;
    }
}

const PREP_END_LABELS = new Set(['lookup', 'ask', 'packet']);
const PREP_END_ASK = [
    'medoed-prep-end',
    'Определи, чем закончился ответ prep. Ответь одним словом из списка.',
    'lookup — надо найти, дочитать или поискать файл, строки или функцию.',
    'ask — вопрос человеку.',
    'packet — закрытая задача на правку: цель и что менять.',
    'Никакого другого текста.'
].join('\n');

function prepEndWord(content) {
    const words = String(content || '').toLowerCase().match(/[a-z]+/g) || [];
    return words.find(word => PREP_END_LABELS.has(word)) || '';
}

async function askPrepEnd(text, controller, who) {
    const route = store.resolveSmartRole('scout');
    const source = String(text || '').trim();
    if (!route || !source) {
        return '';
    }
    try {
        const turn = await askScoutDone(route, controller, who, PREP_END_ASK, source);
        const label = prepEndWord(turn.content);
        pipelineLog('prep-end', { label, text: source });
        return label;
    } catch (error) {
        log(`prep end skipped -> ${error instanceof Error ? error.message : 'error'}`);
        return '';
    }
}

const USER_INTENTS = new Set(['confirm', 'revise', 'summary', 'lookup', 'vague', 'fix', 'readonly', 'smalltalk', 'recap', 'analyze', 'prepare', 'other']);
const INTENT_ASK = [
    'medoed-intent',
    'Определи, чего хочет пользователь этой репликой. Ответь одним словом из списка.',
    'Смотри на реплику в конце. Задача и последний ответ показывают, к чему она относится.',
    'confirm — реплика только соглашается с уже сказанным и просит продолжать.',
    'revise — реплика меняет уже сказанную задачу.',
    'summary — просит короче пересказать уже сказанное.',
    'lookup — вопрос о факте, без правки.',
    'vague — просит сделать, но не говорит, что именно и где.',
    'fix — конкретная правка.',
    'readonly — посмотреть, прочитать или проверить, без правки.',
    'analyze — проанализировать, объяснить или исследовать, без подготовки и без правки.',
    'prepare — предварительно исследовать, спланировать или подготовить будущую правку; сейчас код менять не просят.',
    'fix — если пользователь просит внести правки сейчас, даже если сначала потребуется исследование.',
    'smalltalk — болтовня не про задачу.',
    'recap — просит сказать, как понята задача («что понял?», «как понял?»). Задачу выполнять нельзя, даже если в реплике есть полное описание правки.',
    'other — всё остальное.',
    'Никакого другого текста.'
].join('\n');

function intentWord(content) {
    const words = String(content || '').toLowerCase().match(/[a-z]+/g) || [];
    return words.find(word => USER_INTENTS.has(word)) || 'other';
}

function intentContext(messages, line) {
    const task = latestTask(messages);
    let answer = '';
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]?.role !== 'assistant') {
            continue;
        }
        const visible = withoutPrepNote(extractMessageText(messages[i]))
            .replace(/<!--\s*medoed:handoff-body[\s\S]*?<!--\s*\/medoed:handoff-body\s*-->/gi, ' ')
            .replace(/<!--[\s\S]*?-->/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        if (visible) {
            answer = visible;
            break;
        }
    }
    return [
        task ? `Задача:\n${task}` : '',
        answer ? `Последний ответ:\n${answer}` : '',
        `Реплика:\n${line}`
    ].filter(Boolean).join('\n\n');
}

/** The cheap scout names what the user line means. The code does not match phrases. */
async function askUserIntent(body, controller, who) {
    const text = String(body.medoedUserText || classifierInput(body) || '').trim();
    const route = store.resolveSmartRole('scout');
    if (!route || !text) {
        return 'other';
    }
    try {
        const turn = await askScoutDone(route, controller, who, INTENT_ASK, intentContext(body.messages, text));
        const intent = intentWord(turn.content);
        pipelineLog('intent', { intent, user: text });
        return intent;
    } catch (error) {
        log(`intent skipped -> ${error instanceof Error ? error.message : 'error'}`);
        return 'other';
    }
}

function detectSmartRole(model, body, classifiedLabel) {
    if (model.startsWith('smart:')) {
        const suffix = canonicalSmartRole(model.slice('smart:'.length));
        if (SMART_ROLES.includes(suffix)) {
            return { role: suffix, mode: 'explicit' };
        }
    }
    if (typeof body.smart_role === 'string' && SMART_ROLES.includes(canonicalSmartRole(body.smart_role))) {
        return { role: canonicalSmartRole(body.smart_role), mode: 'explicit' };
    }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const lastMsg = messages.at(-1);
    if (lastMsg?.role === 'tool') {
        const lastAssistant = messages.findLast(message => message?.role === 'assistant' && Array.isArray(message.tool_calls));
        const names = (lastAssistant?.tool_calls ?? []).map(call => call?.function?.name ?? '').filter(Boolean);
        if (SCOUT_TASK_RE.test(extractMessageText(lastAssistant))) {
            return { role: 'scout', mode: 'fetch' };
        }
        if (names.some(name => isCodeEdit(name)) && !failedCodeEdit(messages, lastAssistant)) {
            // Scout never takes control back after final writes, with or without a packet in the history.
            return { role: 'final', mode: 'packet' };
        }
        if (failedCodeEdit(messages, lastAssistant) && latestHandoff(messages) && !PREP_STAMP_RE.test(extractMessageText(lastAssistant))) {
            return { role: 'final', mode: 'packet' };
        }
        const assistantText = extractMessageText(lastAssistant);
        if (body.medoedTurnIntent === 'analyze') {
            return { role: 'scout', mode: 'lookup' };
        }
        if (PREP_STAMP_RE.test(assistantText) && !extractHandoff(assistantText)) {
            return { role: 'prep', mode: 'resume' };
        }
        if (names.some(name => isTodoTool(name))) {
            return { role: 'final', mode: 'packet' };
        }
        if (TODO_RE.test(assistantText)) {
            return { role: 'scout', mode: 'todo' };
        }
        if (extractHandoff(assistantText)) {
            return { role: 'final', mode: 'packet' };
        }
        if (names.some(name => READ_TOOL_RE.test(name)) && latestHandoff(messages) && !PREP_STAMP_RE.test(assistantText)) {
            return { role: 'final', mode: 'packet' };
        }
        if (latestHandoff(messages) && !PREP_STAMP_RE.test(assistantText)) {
            // Once the packet is in the history, control stays with final: no scout after any tool result.
            return { role: 'final', mode: 'packet' };
        }
        if (isLookup(classifierInput(body), classifiedLabel)) {
            return { role: 'scout', mode: 'lookup' };
        }
        if (names.some(name => SHELL_TOOL_RE.test(name))) {
            if (latestHandoff(messages) && !PREP_STAMP_RE.test(assistantText)) {
                return { role: 'final', mode: 'packet' };
            }
            if (isFixTask(classifiedLabel)) {
                return { role: 'scout', mode: 'brief' };
            }
            return { role: 'scout', mode: 'plan_gate' };
        }
        if (names.some(name => READ_TOOL_RE.test(name))) {
            return { role: 'scout', mode: 'read' };
        }
        if (names.some(name => TASK_TOOL_RE.test(name))) {
            // A build, test or lint task is a check. Scout sees a short thread, not the whole chat.
            return { role: 'scout', mode: 'brief' };
        }
        return { role: 'gateway', mode: 'unknown' };
    }
    const text = classifierInput(body);
    const tools = Array.isArray(body.tools) ? body.tools : [];
    const toolNames = tools.map(tool => tool?.function?.name ?? '').filter(Boolean);
    const hasEditTools = toolNames.some(name => EDIT_TOOL_RE.test(name));
    const hasScoutTools = toolNames.some(name => SCOUT_TOOL_RE.test(name));
    const planExists = hasPlanInHistory(messages);

    const intent = body.medoedIntent || 'other';
    if (lastMsg?.role === 'user' && intent === 'recap') {
        return { role: 'scout', mode: 'confirm' };
    }
    if (lastMsg?.role === 'user' && intent === 'confirm') {
        // Agreement is not a new task. Prep reads the nearest answer above, not an older handoff.
        return { role: 'prep', mode: 'fix' };
    }
    if (lastMsg?.role === 'user' && intent === 'prepare') {
        return { role: 'prep', mode: 'prepare' };
    }
    if (lastMsg?.role === 'user' && (intent === 'analyze' || intent === 'readonly')) {
        return { role: 'scout', mode: 'lookup' };
    }
    if (lastMsg?.role === 'user' && intent === 'fix') {
        return { role: 'prep', mode: 'fix' };
    }
    if (lastMsg?.role === 'user' && (intent === 'summary' || (intent === 'other' && isSummaryRequest(classifiedLabel)))) {
        return { role: 'scout', mode: 'summary' };
    }
    if (lastMsg?.role === 'user' && (intent === 'lookup' || (intent === 'other' && isLookup(text, classifiedLabel)))) {
        return { role: 'scout', mode: 'lookup' };
    }
    if (lastMsg?.role === 'user' && intent === 'smalltalk') {
        return { role: 'scout', mode: 'smalltalk' };
    }
    if (lastMsg?.role === 'user' && intent === 'other' && ACTION_LABEL_RE.test(classifiedLabel || '')) {
        return { role: 'prep', mode: 'fix' };
    }
    if (hasConfirm(messages) && intent !== 'confirm' && lastMsg?.role === 'user') {
        return { role: 'scout', mode: 'confirm' };
    }
    if (planExists) {
        return { role: 'prep', mode: 'plan_gate' };
    }
    if (lastMsg?.role === 'user' && (intent === 'vague' || isVagueTask(classifiedLabel)) && !hasConfirm(messages)) {
        return { role: 'scout', mode: 'confirm' };
    }

    if (classifiedLabel) {
        if (SMALLTALK_LABEL_RE.test(classifiedLabel)) {
            return { role: 'scout', mode: 'smalltalk' };
        }
        if (DOCS_QA_LABEL_RE.test(classifiedLabel) && !PROJECT_HINT_RE.test(text)) {
            return { role: 'scout', mode: 'smalltalk' };
        }
        if (hasEditTools) {
            if (/^(explain_code|file_terminal|docs_qa)$/i.test(classifiedLabel)) {
                return { role: 'scout', mode: 'plan_gate' };
            }
            return { role: 'prep', mode: 'plan_gate' };
        }
        if (/^(explain_code|file_terminal|docs_qa)$/i.test(classifiedLabel)) {
            return { role: 'scout', mode: 'direct' };
        }
    }

    if (hasEditTools) {
        return { role: 'prep', mode: 'plan_gate' };
    }
    if (hasScoutTools && messages.length <= 2) {
        return { role: 'scout', mode: 'direct' };
    }
    return { role: 'prep', mode: 'plan_gate' };
}

async function smartRoute(res, model, body, who) {
    if (!store.config.smartPipeline?.enabled) {
        sendError(res, 503, 'Smart Pipeline is not enabled on the gateway', 'smart_pipeline_not_configured', 'server_error');
        return undefined;
    }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const lastMsg = messages.at(-1);
    const explicitSuffix = model.startsWith('smart:') && SMART_ROLES.includes(canonicalSmartRole(model.slice('smart:'.length)));
    const explicitBodyRole = typeof body.smart_role === 'string' && SMART_ROLES.includes(canonicalSmartRole(body.smart_role));
    const controller = new AbortController();
    res.on('close', () => {
        if (!res.writableFinished) {
            controller.abort();
        }
    });
    let classifiedLabel;
    if (!explicitSuffix && !explicitBodyRole) {
        classifiedLabel = await classifySmartLabel(smartClassifierInput(body), who);
        if (!body.medoedUserText) {
            body.medoedUserText = classifierInput(body);
        }
        if (classifierInput(body)) {
            body.medoedIntent = await askUserIntent(body, controller, who);
        }
        body.medoedTask = await rewriteCarryTask(
            taskSeed(messages, body.medoedIntent),
            body.medoedUserText,
            controller,
            who,
            body.medoedIntent
        );
    }
    if (!explicitSuffix && !explicitBodyRole) {
        const turnMessages = messages.slice(messages.findLastIndex(message => message?.role === 'user') + 1);
        const savedIntent = turnMessages.map(extractMessageText).join('\n').match(/<!--\s*medoed:turn-intent\s+(analyze|prepare)\s*-->/i)?.[1]?.toLowerCase();
        body.medoedTurnIntent = lastMsg?.role === 'tool' ? (savedIntent || 'edit') :
            (['analyze', 'readonly', 'lookup', 'summary', 'smalltalk', 'recap'].includes(body.medoedIntent) ? 'analyze' : body.medoedIntent === 'prepare' ? 'prepare' : 'edit');
    }
    const { role, mode } = detectSmartRole(model, body, classifiedLabel);
    if (body.medoedTurnIntent === 'edit' && role === 'scout' && ['lookup', 'summary', 'smalltalk', 'direct', 'confirm'].includes(mode)) {
        body.medoedTurnIntent = 'analyze';
    }
    if (!body.medoedUserText) {
        body.medoedUserText = classifierInput(body);
    }
    if (mode === 'unknown') {
        sendGatewayStop(res, body, unknownToolNames(messages));
        return undefined;
    }
    if (mode === 'todo') {
        installTodoScout(body, messages);
        const rounds = scoutStageRounds(messages);
        if (countBucket(rounds, 'body') >= PREP_READ_LIMIT) {
            body.medoedScoutReadsDone = true;
            delete body.tools;
            delete body.tool_choice;
            const system = body.messages.find(message => message?.role === 'system' && typeof message.content === 'string');
            const sentence = 'Чтений достаточно. Инструменты выключены. Отдай пакет для final из этих чтений.';
            if (system && !system.content.includes(sentence)) {
                system.content = `${system.content}\n\n${sentence}`;
            }
        }
    } else if (mode === 'smalltalk') {
        applySmalltalkContext(body);
    } else if (mode === 'confirm') {
        applyConfirm(body);
    } else if (mode === 'summary') {
        applySummaryContext(body);
    } else if (mode === 'lookup') {
        await applyLookupContext(body, controller, who);
    } else if (mode === 'read') {
        await applyReadContext(body, controller, who);
    } else if (mode === 'brief') {
        await applyBriefContext(body, controller, who);
    } else if (mode === 'prepare') {
        await applyFixContext(body, controller, who);
    } else if (mode === 'fix') {
        await applyFixContext(body, controller, who);
    } else if (mode === 'resume') {
        await applyPrepResume(body, controller, who);
    } else if (mode === 'packet') {
        const lastAssistant = messages.findLast(message => message?.role === 'assistant' && Array.isArray(message.tool_calls));
        const names = (lastAssistant?.tool_calls ?? []).map(call => call?.function?.name ?? '').filter(Boolean);
        const sameJob = names.some(name => isTodoTool(name)) && !names.some(name => isCodeEdit(name) || READ_TOOL_RE.test(name));
        const stayedWithFinal = latestHandoff(messages) && !extractHandoff(extractMessageText(lastAssistant));
        const wroteCode = names.some(name => isCodeEdit(name)) && !failedCodeEdit(messages, lastAssistant);
        const readAfterPacket = wroteCode || (stayedWithFinal && (failedCodeEdit(messages, lastAssistant) || names.some(name => READ_TOOL_RE.test(name) || SHELL_TOOL_RE.test(name))));
        if (sameJob) {
            installSameJob(body, messages);
        } else if (readAfterPacket) {
            installFinalReads(body, messages);
        } else {
            const finalReads = countBucket(finalStageRounds(messages), 'body') >= PREP_READ_LIMIT;
            applyFinalContext(body);
            if (finalReads) {
                capReadTools(body, 'Чтений достаточно. Больше не читай. Запиши правку или ответь текстом.');
            }
        }
    } else if (mode === 'plan_gate') {
        applyReadOnlyPlanGate(body, SMART_LOOP_PROMPT);
        body.messages = putTaskInUserMessage(body.messages, body.medoedTask);
    } else if (mode === 'fetch') {
        const lastScout = messages.findLast(message => message?.role === 'assistant') || {};
        const carried = scoutTaskText(extractMessageText(lastScout)) || textAfterMarker(extractMessageText(lastScout), SCOUT_TASK_RE);
        installScoutFetch(body, carried);
        const rounds = scoutStageRounds(messages);
        const enough = countBucket(rounds, 'body') >= PREP_READ_LIMIT;
        const reads = promptRounds(rounds).flat();
        body.messages.push(...(reads.length > 0 ? reads : latestReadTail(messages, 0)));
        if (enough) {
            const system = body.messages.find(message => message?.role === 'system' && typeof message.content === 'string');
            const sentence = 'Чтений достаточно. Больше файл не открывай. Отдай путь и цитату из этих чтений.';
            if (system && !system.content.includes(sentence)) {
                system.content = `${system.content}\n\n${sentence}`;
            }
        }
    }
    if (role === 'scout' && /^(fetch|read|brief|lookup|direct|explicit|plan_gate|todo)$/.test(mode) && !body.medoedScoutReadsDone) {
        restoreScoutTools(body);
    }
    const stageRounds = body.medoedTurnIntent === 'analyze'
        ? readRoundsAfterUser(messages)
        : role === 'final'
        ? finalStageRounds(messages)
        : role === 'prep'
            ? prepStageRounds(messages)
            : role === 'scout'
                ? scoutStageRounds(messages)
                : [];
    capStageTools(body, stageRounds);
    if (role === 'final' && stageRounds.length >= FINAL_ROUND_LIMIT) {
        delete body.tools;
        delete body.tool_choice;
        const system = body.messages?.find(message => message?.role === 'system' && typeof message.content === 'string');
        if (system && !system.content.includes(FINAL_ROUND_LIMIT_SENTENCE)) {
            system.content = `${system.content}\n\n${FINAL_ROUND_LIMIT_SENTENCE}`;
        }
    }
    const overrides = body.smart_models && typeof body.smart_models === 'object' ? body.smart_models : undefined;
    if (overrides) {
        body.medoedSmartModels = overrides;
    }
    const preferred = typeof overrides?.[role] === 'string' ? overrides[role] : undefined;
    delete body.smart_role;
    delete body.smart_models;
    const route = store.resolveSmartRole(role, preferred);
    if (!route) {
        sendError(res, 503, `no model is configured for Smart Pipeline role "${role}"`, 'smart_pipeline_not_configured', 'server_error');
        return undefined;
    }
    route.smartMode = mode;
    log(`smart[${role}:${mode}] -> ${route.id}`);
    pipelineLog('route', { role, mode, model: route.id, user: body.medoedUserText || '' });
    return route;
}

function classifierInput(body) {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const last = messages.findLast(message => message?.role === 'user');
    return extractMessageText(last).trim().slice(0, MAX_CLASSIFY_CHARS);
}

/**
 * Runs the configured classifier and returns the approved generation route, or
 * sends an explicit error and returns undefined. The text is never logged.
 */
async function classifyRoute(res, text, who) {
    const classifier = store.config.classifier;
    const clsRoute = store.resolveClassifier();
    if (!clsRoute) {
        sendError(res, 503, 'no classifier is configured for model "auto"', 'classifier_not_configured', 'server_error');
        return undefined;
    }
    if (!text) {
        sendError(res, 400, 'model "auto" needs a user message to classify', 'classifier_no_text');
        return undefined;
    }
    try {
        const predictions = await openClassification({ route: clsRoute, text, timeoutMs: UPSTREAM_TIMEOUT_MS });
        await recordClassifierCall(who, clsRoute, text);
        const picked = pickRoute(predictions, classifier);
        const route = store.resolve(picked.modelId);
        if (!route) {
            throw new UpstreamError(422, 'classifier_label_unknown', 'invalid_request_error', 'the approved route is no longer registered');
        }
        log(`classify -> ${route.id} confidence=${picked.confidence.toFixed(2)}`);
        return route;
    } catch (error) {
        if (!(error instanceof UpstreamError)) {
            throw error;
        }
        stats.upstreamErrors++;
        log(`classify -> ${error.status} code=${error.code}`);
        sendError(res, error.status, error.message, error.code, error.type, error.headers);
        return undefined;
    }
}

const limiter = createRateLimiter();

/**
 * The user a request is billed to. The Medoed backend signs `x-medoed-user` with the
 * gateway admin key, so a caller that merely reaches the gateway cannot spend
 * someone else's balance or run unmetered.
 */
function billedUser(req, body) {
    const userId = String(req.headers['x-medoed-user'] ?? '');
    if (!ADMIN_ENABLED || !verifyUser(ADMIN_KEY, userId, req.headers['x-medoed-user-sig'])) {
        return undefined;
    }
    return { userId, turnId: deriveTurnId(userId, body.messages, body.user) };
}

async function handleCompletion(req, res) {
    const body = await readJsonBody(req);
    setTraceUser(body.user);
    const model = typeof body.model === 'string' && body.model ? body.model : 'mock-fast';
    const who = ledger || model === 'free' ? billedUser(req, body) : undefined;
    if ((ledger || model === 'free') && !who && !MODEL_IDS.includes(model)) {
        log(`POST /v1/chat/completions -> 401 model=${model} reason=no signed user`);
        sendError(res, 401, 'The request is not tied to a signed-in user.', 'user_required', 'authentication_error');
        return;
    }
    if (!who) {
        await completeRequest(req, res, body, model, who);
        return;
    }
    // Fair use per account: refused before any provider (or classifier) call, so it costs nothing.
    const slot = limiter.acquire(who.userId, store.config.billing);
    if (!slot.ok) {
        log(`POST /v1/chat/completions -> 429 model=${model} reason=${slot.reason}`);
        sendError(res, 429, slot.reason === 'rate'
            ? 'Слишком много запросов за минуту. Повторите чуть позже.'
            : 'Слишком много одновременных запросов. Дождитесь завершения текущих.',
        slot.reason === 'rate' ? 'rate_limit_exceeded' : 'too_many_concurrent_requests', 'rate_limit_error',
        { 'Retry-After': String(slot.retryAfterSec) });
        return;
    }
    try {
        await completeRequest(req, res, body, model, who);
    } finally {
        slot.release();
    }
}

async function completeRequest(req, res, body, model, who) {
    const stream = body.stream === true;
    const id = `chatcmpl-mock-${Date.now().toString(36)}`;
    const promptTokens = estimateTokens(JSON.stringify(body.messages ?? []));

    stats.completions++;
    if (stream) {
        stats.streams++;
    }

    const missing = traceToolContinuation({ ...body, model });
    if (missing.length > 0) {
        const { session, request } = chatFolder(body.user);
        const { asked, received } = continuationIds(body.messages);
        pipelineLog('tool-stop', { session, chat: request, model, reason: 'missing-tool-result', count: missing.length, missing, asked, received });
        log(`tool stop reason=missing-tool-result session=${session} chat=${request} count=${missing.length}`);
        sendStopCompletion(res, body, model, 'Ответ инструмента не получен. Ход остановлен, модель не вызывалась.');
        return;
    }

    let route = store.resolve(model);
    if (model === 'free') {
        if (!ledger) {
            sendError(res, 503, 'Учёт бесплатных токенов временно недоступен.', 'free_usage_unavailable', 'server_error');
            return;
        }
        const candidate = store.config.freeModels.find(item => item.active !== false);
        route = candidate && store.resolveFree(candidate.id);
        if (!route) {
            sendError(res, 503, 'Бесплатная модель сейчас недоступна.', 'free_model_unavailable', 'server_error');
            return;
        }
        route.free = true;
    }
    if (!route && (model === SMART_MODEL || model.startsWith('smart:'))) {
        route = await smartRoute(res, model, body, who);
        if (!route) {
            return;
        }
    }
    if (!route && model === AUTO_MODEL) {
        // Only the virtual id "auto" asks the router to choose; any explicit model skips the classifier.
        route = await classifyRoute(res, classifierInput(body), who);
        if (!route) {
            return;
        }
    }
    if (route) {
        await handleUpstreamCompletion(req, res, body, route, who);
        return;
    }

    if (model === 'mock-error') {
        stats.errors++;
        log(`POST /v1/chat/completions -> 500 model=${model} stream=${stream} simulated=provider_failure`);
        sendError(res, 500, 'simulated provider failure', 'mock_provider_failure', 'server_error');
        return;
    }

    const toolCall = wantsToolCall(body);
    if (toolCall) {
        stats.toolCalls++;
    }
    const text = replyText(body);
    const usage = {
        prompt_tokens: promptTokens,
        completion_tokens: estimateTokens(text),
        total_tokens: promptTokens + estimateTokens(text)
    };

    log(`POST /v1/chat/completions -> 200 model=${model} stream=${stream} tool_call=${toolCall}`);

    if (stream) {
        streamCompletion(req, res, { id, model, text, toolCall });
        return;
    }
    if (toolCall) {
        sendJson(res, 200, completionResponse(id, model, {
            role: 'assistant',
            content: null,
            tool_calls: [{
                id: 'call_mock_1',
                type: 'function',
                function: { name: TOOL_NAME, arguments: JSON.stringify(TOOL_ARGS) }
            }]
        }, 'tool_calls', usage));
        return;
    }
    sendJson(res, 200, completionResponse(id, model, { role: 'assistant', content: text }, 'stop', usage));
}

/** What the admin page shows: the registry plus which key variables are set. Never key values. */
function adminView() {
    return {
        config: store.config,
        updatedAt: store.updatedAt,
        keys: keyStatus(store.config),
        mockModels: MODEL_IDS,
        clientAuthRequired: REQUIRE_AUTH,
        paymentSecretSet: Boolean(PAYMENT_SECRET_KEY),
        paymentPublicUrl: PAYMENT_PUBLIC_URL
    };
}

let checkInFlight;
let pricesInFlight;

async function handleAdmin(req, res, path) {
    if (!secretMatches(req.headers.authorization ?? '', `Bearer ${ADMIN_KEY}`)) {
        log(`${req.method} ${path} -> 401 admin key rejected`);
        sendError(res, 401, 'invalid admin key', 'invalid_admin_key', 'authentication_error');
        return;
    }
    if (path === '/admin/config' && req.method === 'GET') {
        sendJson(res, 200, adminView());
        return;
    }
    if (path === '/admin/config' && req.method === 'PUT') {
        const body = await readJsonBody(req, MAX_ADMIN_BODY_BYTES);
        try {
            await payments.synchronized(() => synchronizedConfig(async () => {
                const current = store.config.billing;
                if (body.billing && typeof body.billing === 'object' && !Array.isArray(body.billing)) {
                    body.billing = { ...body.billing };
                    if (body.billing.payments === undefined) body.billing.payments = current.payments;
                    else if (body.billing.payments && typeof body.billing.payments === 'object' && !Array.isArray(body.billing.payments)
                        && body.billing.payments.receipt === undefined) {
                        body.billing.payments = { ...body.billing.payments, receipt: current.payments.receipt };
                    }
                    if (current.usdToRubRateUpdatedAt && body.billing.usdToRubRateUpdatedAt !== current.usdToRubRateUpdatedAt) {
                        body.billing.usdToRubRate = current.usdToRubRate;
                        body.billing.usdToRubRateUpdatedAt = current.usdToRubRateUpdatedAt;
                    } else if (Number(body.billing.usdToRubRate) !== current.usdToRubRate) {
                        body.billing.usdToRubRateUpdatedAt = null;
                    }
                }
                if (body.freeModels === undefined) body.freeModels = store.config.freeModels;
                const next = store.validate(body);
                const nextPayments = next.billing.payments;
                if (nextPayments.enabled && (!ledger?.store?.createPayment || !PAYMENT_SECRET_KEY || !PAYMENT_PUBLIC_URL)) {
                    throw new ConfigError(['billing.payments: PostgreSQL, secret key and HTTPS public URL are required']);
                }
                if (nextPayments.shopId !== current.payments.shopId && ledger?.store?.canSetPaymentShop
                    && !await ledger.store.canSetPaymentShop(current.payments.shopId, nextPayments.shopId)) {
                    throw new ConfigError(['billing.payments.shopId: unfinished payments prevent changing the shop']);
                }
                store.save(body);
            }));
        } catch (error) {
            if (error instanceof ConfigError) {
                log(`PUT /admin/config -> 400 problems=${error.problems.length}`);
                sendError(res, 400, error.message, 'invalid_config');
                return;
            }
            log(`PUT /admin/config -> 500 reason=${error?.code ?? 'write failed'}`);
            sendError(res, 500, 'the configuration could not be saved', 'config_write_failed', 'server_error');
            return;
        }
        log(`PUT /admin/config -> 200 providers=${Object.keys(store.config.providers).length} models=${store.config.models.length}`);
        sendJson(res, 200, adminView());
        return;
    }
    if (path === '/admin/test' && req.method === 'POST') {
        const body = await readJsonBody(req, MAX_ADMIN_BODY_BYTES);
        const route = typeof body.model === 'string'
            ? body.free === true ? store.resolveFree(body.model) : store.resolve(body.model)
            : undefined;
        if (!route) {
            sendError(res, 404, 'that model is not in the saved configuration', 'model_not_configured');
            return;
        }
        const result = await probeModel({ route, timeoutMs: UPSTREAM_TIMEOUT_MS });
        log(`POST /admin/test -> ${result.ok ? 200 : result.status} model=${route.id} provider=${route.providerName} ok=${result.ok} ms=${result.ms}`);
        sendJson(res, 200, result);
        return;
    }
    if (path === '/admin/price-list' && req.method === 'GET') {
        const list = customerPriceList(store.config);
        log(`GET /admin/price-list -> 200 models=${list.models.length}`);
        sendJson(res, 200, list);
        return;
    }
    if (path === '/admin/prices' && req.method === 'POST') {
        pricesInFlight ??= fetchModelPrices({ config: store.config, timeoutMs: CHECK_TIMEOUT_MS })
            .finally(() => { pricesInFlight = undefined; });
        const result = await pricesInFlight;
        const found = result.models.filter(item => !item.error).length;
        log(`POST /admin/prices -> 200 models=${result.models.length} priced=${found}`);
        sendJson(res, 200, result);
        return;
    }
    if (path === '/admin/check' && req.method === 'POST') {
        const body = await readJsonBody(req, MAX_ADMIN_BODY_BYTES);
        const sample = typeof body.text === 'string' && body.text.trim() ? body.text.trim().slice(0, MAX_CLASSIFY_CHARS) : 'ping';
        // One run at a time: a second click joins the run in progress instead of doubling the provider traffic.
        checkInFlight ??= checkAll({ config: store.config, timeoutMs: CHECK_TIMEOUT_MS, sample })
            .finally(() => { checkInFlight = undefined; });
        const result = await checkInFlight;
        log(`POST /admin/check -> 200 total=${result.total} passed=${result.passed} failed=${result.failed} ms=${result.ms}`);
        sendJson(res, 200, result);
        return;
    }
    if (path === '/admin/classify' && req.method === 'POST') {
        const body = await readJsonBody(req, MAX_ADMIN_BODY_BYTES);
        const classifier = store.config.classifier;
        const route = store.resolveClassifier();
        const text = typeof body.text === 'string' ? body.text.trim().slice(0, MAX_CLASSIFY_CHARS) : '';
        if (!route || !text) {
            sendError(res, 400, 'a saved classifier and a text are required', 'classifier_not_configured');
            return;
        }
        try {
            const predictions = await openClassification({ route, text, timeoutMs: UPSTREAM_TIMEOUT_MS });
            let routed = null;
            let problem = null;
            try {
                routed = pickRoute(predictions, classifier);
            } catch (error) {
                problem = error instanceof UpstreamError ? error.code : 'classifier_failed';
            }
            log(`POST /admin/classify -> 200 ok=${!problem} code=${problem ?? 'none'}`);
            sendJson(res, 200, { predictions: predictions.slice(0, 5), routed, problem });
        } catch (error) {
            if (!(error instanceof UpstreamError)) {
                throw error;
            }
            log(`POST /admin/classify -> ${error.status} code=${error.code}`);
            sendError(res, error.status, error.message, error.code, error.type, error.headers);
        }
        return;
    }
    if (path === '/admin/blog' && req.method === 'POST') {
        await handleBlog(req, res);
        return;
    }
    if (path === '/admin/support' && req.method === 'POST') {
        try {
            await handleSupport(req, res);
        } catch (error) {
            if (!(error instanceof SupportRateLimitError)) throw error;
            sendError(res, 429, error.message, 'support_rate_limited', 'rate_limit_error',
                { 'Retry-After': String(error.retryAfterSec) });
        }
        return;
    }
    if (path.startsWith('/admin/billing')) {
        await handleBillingAdmin(req, res, path);
        return;
    }
    sendError(res, 404, `unknown path ${path}`, 'not_found');
}

async function handleBlog(req, res) {
    const blog = ledger?.store?.blog;
    if (!blog) {
        sendError(res, 503, 'Blog database is unavailable.', 'blog_unavailable');
        return;
    }
    const input = await readJsonBody(req, MAX_ADMIN_BODY_BYTES);
    try {
        if (input.action === 'list') {
            const page = Number(input.page ?? 1);
            const limit = Number(input.limit ?? 10);
            if (!Number.isInteger(page) || page < 1 || page > 10000 || !Number.isInteger(limit) || limit < 1 || limit > 50) {
                throw new Error('Invalid pagination.');
            }
            sendJson(res, 200, await blog.list(page, limit));
        } else if (input.action === 'save') {
            if (input.id !== undefined && (typeof input.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(input.id))) throw new Error('Invalid post id.');
            sendJson(res, 200, await blog.save(input, input.id));
        } else if (input.action === 'delete') {
            if (typeof input.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(input.id)) throw new Error('Invalid post id.');
            await blog.delete(input.id);
            sendJson(res, 200, { ok: true });
        } else if (input.action === 'generate') {
            if (typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 4000) throw new Error('A prompt of up to 4000 characters is required.');
            const route = typeof input.model === 'string' && input.model ? store.resolve(input.model) : store.resolveSmartRole('final');
            if (!route) throw new Error('Select an active model or configure the Smart Pipeline final model.');
            const response = await openUpstream({ route, controller: new AbortController(), timeoutMs: UPSTREAM_TIMEOUT_MS,
                body: { stream: false, messages: [
                    { role: 'system', content: `Write a factual blog post from the user's instructions in the same language. Do not invent facts. Return only JSON with title (max 160 characters), summary (max 500), body (plain text, max 12000), and icon (one of: ${BLOG_ICONS.join(', ')}).` },
                    { role: 'user', content: input.prompt.trim() }
                ] } });
            const result = JSON.parse(await response.text());
            const content = result?.choices?.[0]?.message?.content;
            if (typeof content !== 'string') throw new Error('Model returned an empty response.');
            sendJson(res, 200, parseGeneratedPost(content));
        } else {
            throw new Error('Unknown blog action.');
        }
    } catch (error) {
        sendError(res, 400, error instanceof UpstreamError ? 'The model request failed.' : error.message, 'blog_error');
    }
}

async function handleSupport(req, res) {
    const support = ledger?.store?.support;
    if (!support) {
        sendError(res, 503, 'Support database is unavailable.', 'support_unavailable');
        return;
    }
    const body = await readJsonBody(req, MAX_ADMIN_BODY_BYTES);
    const validUser = value => typeof value === 'string' && value.length > 0 && value.length <= 256;
    const validText = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 4000;
    const validId = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
    const admin = body.role === 'admin';
    if (!['user', 'admin'].includes(body.role) || !validUser(body.actor)) {
        sendError(res, 400, 'Invalid support actor.', 'invalid_support_request');
        return;
    }
    const userId = admin ? null : body.actor;
    let result;
    if (body.action === 'create' && !admin && validText(body.text)) {
        result = await support.create(body.actor, body.text.trim());
    } else if (body.action === 'import' && admin && validUser(body.userId) && validText(body.text)
        && typeof body.legacyId === 'string' && /^[a-f0-9]{16}$/.test(body.legacyId)
        && typeof body.createdAt === 'string' && !Number.isNaN(Date.parse(body.createdAt))) {
        result = await support.create(body.userId, body.text.trim(), { id: body.legacyId, createdAt: body.createdAt });
    } else if (body.action === 'list' && Number.isSafeInteger(body.offset) && body.offset >= 0 && body.offset <= 1000000) {
        result = await support.list(userId, body.offset);
    } else if (body.action === 'get' && validId(body.id)
        && (body.before === null || (typeof body.before === 'string' && /^[1-9][0-9]{0,18}$/.test(body.before)))) {
        result = await support.get(body.id, userId, body.before);
    } else if (body.action === 'reply' && validId(body.id) && validText(body.text)) {
        result = await support.reply(body.id, userId, body.role, body.actor, body.text.trim());
    } else if (body.action === 'status' && validId(body.id) && ['open', 'closed'].includes(body.status)) {
        result = await support.status(body.id, userId, body.status);
    } else {
        sendError(res, 400, 'Invalid support request.', 'invalid_support_request');
        return;
    }
    sendJson(res, 200, result ?? { ok: true });
}

const MAX_TOPUP_USD = Number(process.env.BILLING_MAX_TOPUP_USD ?? 1000) || 1000;
const BILLING_USER_RE = /^[A-Za-z0-9._@-]{1,64}$/;

async function handleBillingAdmin(req, res, path) {
    if (!ledger) {
        sendError(res, 404, 'billing is not enabled', 'billing_disabled');
        return;
    }
    try {
        if (req.method === 'POST' && ['/admin/billing/payments/quote', '/admin/billing/payments/create',
            '/admin/billing/payments/status', '/admin/billing/payments/history', '/admin/billing/payments/notification'].includes(path)) {
            const body = await readJsonBody(req, MAX_ADMIN_BODY_BYTES);
            try {
                let result;
                if (path.endsWith('/quote')) result = payments.quote(body.amountUsd);
                else if (path.endsWith('/create')) result = await payments.create(body.userId, body.amountUsd, body.amountRub, body.id, body.email);
                else if (path.endsWith('/status')) result = await payments.status(body.userId, body.id);
                else if (path.endsWith('/history')) result = await payments.history(body.userId);
                else { await payments.notification(body.paymentId, body.orderId); result = { ok: true }; }
                sendJson(res, 200, result);
            } catch (error) {
                log(`billing payment ${path} -> 400`);
                sendError(res, 400, error.message, 'payment_error');
            }
            return;
        }
        const account = /^\/admin\/billing\/accounts\/([^/]+)$/.exec(path);
        if (path === '/admin/billing/accounts' && req.method === 'GET') {
            sendJson(res, 200, { minBalanceUsd: ledger.minBalanceUsd, maxTopupUsd: MAX_TOPUP_USD, accounts: await ledger.listAccounts() });
            return;
        }
        if (path === '/admin/billing/history' && req.method === 'GET') {
            const q = new URL(req.url ?? '/', 'http://x').searchParams;
            const filterUser = q.get('userId') || undefined;
            const filterActor = q.get('actor') || undefined;
            if ((filterUser && !BILLING_USER_RE.test(filterUser)) || (filterActor && !BILLING_USER_RE.test(filterActor))) {
                sendError(res, 400, 'invalid filter', 'invalid_filter');
                return;
            }
            const entries = await ledger.history({ userId: filterUser, actor: filterActor, limit: Number(q.get('limit')) || 50, beforeId: Number(q.get('before')) || undefined });
            sendJson(res, 200, { maxTopupUsd: MAX_TOPUP_USD, entries });
            return;
        }
        if (account && req.method === 'GET') {
            const userId = decodeURIComponent(account[1]);
            if (!BILLING_USER_RE.test(userId)) {
                sendError(res, 400, 'invalid user id', 'invalid_user');
                return;
            }
            sendJson(res, 200, { minBalanceUsd: ledger.minBalanceUsd, ...await ledger.summary(userId) });
            return;
        }
        if (path === '/admin/billing/topup' && req.method === 'POST') {
            const body = await readJsonBody(req, MAX_ADMIN_BODY_BYTES);
            const amount = typeof body.amountUsd === 'string' ? body.amountUsd.trim() : String(body.amountUsd ?? '');
            if (!BILLING_USER_RE.test(String(body.userId ?? '')) || !/^-?\d{1,12}(\.\d{1,8})?$/.test(amount) || Number(amount) === 0) {
                sendError(res, 400, 'userId and a non-zero amountUsd (up to 8 decimals) are required', 'invalid_topup');
                return;
            }
            const note = typeof body.note === 'string' ? body.note.trim().slice(0, 200) : '';
            const actor = typeof body.actor === 'string' ? body.actor.trim().slice(0, 64) : '';
            const idemKey = typeof body.idempotencyKey === 'string' && /^[A-Za-z0-9._-]{8,80}$/.test(body.idempotencyKey) ? body.idempotencyKey : undefined;
            if (!actor) {
                sendError(res, 400, 'the administrator (actor) is required', 'invalid_topup');
                return;
            }
            if (!note) {
                sendError(res, 400, 'a comment is required for every top-up and adjustment', 'invalid_topup');
                return;
            }
            if (Math.abs(Number(amount)) > MAX_TOPUP_USD) {
                sendError(res, 400, `a single operation is limited to ${MAX_TOPUP_USD} USD`, 'topup_limit');
                return;
            }
            const result = await ledger.topUp({ userId: body.userId, amountUsd: amount, note, actor, idemKey });
            log(`POST /admin/billing/topup -> 200 user=${body.userId} amount_usd=${amount}`);
            sendJson(res, 200, { minBalanceUsd: ledger.minBalanceUsd, ...result });
            return;
        }
    } catch (error) {
        if (error?.status) {
            throw error;
        }
        log(`billing admin ${req.method} ${path} -> 500 reason=${error?.code ?? error?.message}`);
        sendError(res, 500, 'billing storage error', 'billing_error', 'server_error');
        return;
    }
    sendError(res, 404, `unknown path ${path}`, 'not_found');
}

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const path = url.pathname;
    const authHeader = req.headers.authorization ?? '';
    const authPresent = authHeader.startsWith('Bearer ');
    stats.requests++;

    try {
        if (path === '/healthz') {
            sendJson(res, 200, {
                status: 'ok',
                uptimeSeconds: Math.round(process.uptime()),
                models: MODEL_IDS,
                upstreamModels: store.config.models.map(model => model.id)
            });
            return;
        }
        if (path.startsWith('/admin/')) {
            if (!ADMIN_ENABLED) {
                sendError(res, 404, 'the gateway admin API is disabled', 'admin_disabled');
            } else {
                await handleAdmin(req, res, path);
            }
            return;
        }
        if (path === '/__stats' && DIAGNOSTICS_ENABLED) {
            sendJson(res, 200, stats);
            return;
        }
        if (path === '/v1/models' && req.method === 'GET') {
            stats.modelsListed++;
            log(`GET /v1/models -> 200 auth=${authPresent ? 'present' : 'absent'}`);
            sendJson(res, 200, {
                object: 'list',
                data: [
                    ...store.config.models.map(model => ({
                        id: model.id,
                        ...(model.displayName ? { displayName: model.displayName } : {}),
                        active: model.active !== false,
                        showByDefault: model.showByDefault !== false,
                        object: 'model',
                        owned_by: model.provider,
                        created: now()
                    })),
                    ...(store.config.freeModels.some(model => model.active !== false)
                        ? [{ id: 'free', displayName: 'Medoed Free', active: true, object: 'model', owned_by: 'medoed', created: now() }]
                        : []),
                    ...MODEL_IDS.map(modelId => ({ id: modelId, object: 'model', owned_by: 'mock-gateway', created: now() }))
                ],
                smartPipeline: store.config.smartPipeline,
                picker: store.config.picker
            });
            return;
        }

        // Fail closed: with auth required and no key configured nothing passes,
        // not even an empty bearer token.
        if (REQUIRE_AUTH && (!API_KEY || !secretMatches(authHeader, `Bearer ${API_KEY}`))) {
            stats.authRejected++;
            log(`POST ${path} -> 401 auth=${authPresent ? 'present' : 'absent'} (key not logged)`);
            sendError(res, 401, 'invalid api key', 'invalid_api_key', 'authentication_error');
            return;
        }

        if (path === '/v1/chat/completions' && req.method === 'POST') {
            const trace = req.headers['x-medoed-trace'] === '1' && req.httpVersionMajor === 1;
            const events = [];
            let traceBytes = 0;
            let traceDropped = false;
            let identity;
            if (trace) {
                res.setHeader('Trailer', 'x-medoed-trace');
                const end = res.end;
                res.end = function (...args) {
                    if (traceDropped && identity) {
                        events.push({ kind: 'pipeline', ...identity, body: { t: new Date().toISOString(), event: 'trace-truncated' } });
                    }
                    if (events.length && !res.destroyed) {
                        res.addTrailers({ 'x-medoed-trace': Buffer.from(JSON.stringify(events)).toString('base64') });
                    }
                    return end.apply(this, args);
                };
            }
            await withTrace(trace ? event => {
                identity = { session: event.session, request: event.request };
                const bytes = Buffer.byteLength(JSON.stringify(event));
                if (traceBytes + bytes <= 8 * 1024) {
                    events.push(event);
                    traceBytes += bytes;
                } else {
                    traceDropped = true;
                }
            } : undefined, () => handleCompletion(req, res));
            return;
        }

        log(`${req.method} ${path} -> 404`);
        sendError(res, 404, `unknown path ${path}`, 'not_found');
    } catch (error) {
        const status = error?.status ?? 500;
        stats.badRequests++;
        if (status >= 500) {
            stats.errors++;
        }
        log(`${req.method} ${path} -> ${status} reason=${error?.message ?? 'internal error'}`);
        if (!res.headersSent) {
            sendError(res, status, error?.message ?? 'internal error', status === 400 ? 'invalid_json' : 'gateway_error');
        } else {
            res.end();
        }
    }
});

server.listen(PORT, HOST, () => {
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : PORT;
    process.stdout.write(`[gateway] listening on http://${HOST}:${port}\n`);
    log(`auth_required=${REQUIRE_AUTH} log_requests=${LOG_ENABLED} diagnostics=${DIAGNOSTICS_ENABLED} admin_api=${ADMIN_ENABLED}`);
});
