// SPDX-License-Identifier: UNLICENSED
/**
 * "Check everything" for the admin page.
 *
 * For every provider host, every registered model and the classifier it sends
 * one tiny real request and reports whether the route works and, when it does
 * not, at which step it broke: key, network, TLS, HTTP status or reply shape.
 * The production path maps provider errors to client-facing ones; this keeps
 * the provider's real status, the endpoint, the elapsed time and a short
 * fragment of its answer, because the reader here is the operator.
 *
 * Never returned: provider keys (also stripped from any provider text),
 * prompts, whole response bodies. The host probe sends no credentials at all.
 */
import { classificationModeProblem, classifierPrompt, classifierTransport } from './config.mjs';
import { classificationBody, classificationEndpoint, decisionsBody, decisionsEndpoint, parseDecisionAnswers, parsePredictions, providerFetch, providerKey, readLimited, upstreamPayload } from './upstream.mjs';

const HOST_TIMEOUT_MS = 10_000;
const CONCURRENCY = 4;
const FRAGMENT_CHARS = 300;
// The host probe is unauthenticated: any HTTP status proves the network path.
// These failures mean the path does not exist, so requests behind it are skipped.
const UNREACHABLE = new Set(['dns', 'refused', 'tls', 'unreachable']);

const NETWORK_ERRORS = {
    ENOTFOUND: ['dns', 'the host name does not resolve'],
    EAI_AGAIN: ['dns', 'the DNS lookup failed'],
    ECONNREFUSED: ['refused', 'the host refused the connection'],
    ECONNRESET: ['reset', 'the connection was reset by the host'],
    EPIPE: ['reset', 'the connection was closed by the host'],
    UND_ERR_SOCKET: ['reset', 'the connection was closed by the host'],
    EHOSTUNREACH: ['unreachable', 'there is no route to the host'],
    ENETUNREACH: ['unreachable', 'the network is unreachable'],
    ETIMEDOUT: ['timeout', 'connecting to the host timed out'],
    UND_ERR_CONNECT_TIMEOUT: ['timeout', 'connecting to the host timed out'],
    UND_ERR_HEADERS_TIMEOUT: ['timeout', 'the host did not answer in time']
};
const TLS_ERROR = /^(CERT_|ERR_TLS_|ERR_SSL_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_|HOSTNAME_MISMATCH|EPROTO)/;

/** One line, the key removed, cut to a fragment. Redaction runs before the cut so a key cannot survive half-cut. */
function clean(text, key) {
    let value = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (key) {
        value = value.split(key).join('[redacted]');
    }
    return value.slice(0, FRAGMENT_CHARS);
}

/** The part of a provider answer worth reading: its error object or message, else the text itself. */
function fragmentOf(text, key) {
    let value = text;
    try {
        const parsed = JSON.parse(text);
        const raw = parsed?.error ?? parsed?.message ?? parsed;
        value = typeof raw === 'string' ? raw : JSON.stringify(raw);
    } catch {
        // Not JSON: the text is the message.
    }
    return clean(value, key);
}

function describeFailure(error, timedOut, key) {
    if (timedOut) {
        return { code: 'timeout', message: 'no answer within the time limit' };
    }
    const cause = error?.cause ?? error;
    const errno = typeof cause?.code === 'string' ? cause.code : '';
    if (Object.hasOwn(NETWORK_ERRORS, errno)) {
        const [code, message] = NETWORK_ERRORS[errno];
        return { code, message };
    }
    if (TLS_ERROR.test(errno)) {
        return { code: 'tls', message: 'the TLS handshake failed', detail: clean(cause.message, key) };
    }
    if (/redirect/i.test(String(cause?.message))) {
        return { code: 'redirect', message: 'the host answered with a redirect, which the gateway never follows' };
    }
    return { code: 'network', message: 'the request could not be completed', detail: clean(cause?.message ?? error?.message, key) };
}

function meaningOf(status) {
    if (status === 401 || status === 403) {
        return ['auth', 'the provider rejected the key or its permissions'];
    }
    if (status === 404) {
        return ['not_found', 'the endpoint or the model was not found'];
    }
    if (status === 429) {
        return ['rate_limited', 'the provider rate limit or quota was reached'];
    }
    if (status >= 500) {
        return ['server_error', 'the provider failed on its side'];
    }
    if (status >= 400) {
        return ['rejected', 'the provider rejected the request'];
    }
    return ['unexpected_status', 'unexpected HTTP status'];
}

const requestIdOf = headers => {
    const value = headers.get('x-request-id') ?? headers.get('x-yc-request-id') ?? '';
    return /^[\w.:-]{1,80}$/.test(value) ? value : undefined;
};

/**
 * One HTTP exchange. Never throws: a transport problem comes back as `failure`
 * with a stable code, so every probe ends in a row instead of an exception.
 */
async function exchange({ url, method, headers, body, timeoutMs, fetchImpl, key, redirect, readBody }) {
    const started = Date.now();
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, timeoutMs);
    try {
        const response = await fetchImpl(url, { method, headers, body, signal: controller.signal, redirect });
        let text = '';
        if (readBody) {
            text = await readLimited(response);
        } else {
            await response.body?.cancel().catch(() => undefined);
        }
        if (timedOut) {
            return { failure: describeFailure(undefined, true, key), ms: Date.now() - started };
        }
        return { status: response.status, ms: Date.now() - started, text, requestId: requestIdOf(response.headers) };
    } catch (error) {
        return { failure: describeFailure(error, timedOut, key), ms: Date.now() - started };
    } finally {
        clearTimeout(timer);
    }
}

async function runLimited(jobs, limit) {
    const results = new Array(jobs.length);
    let next = 0;
    const worker = async () => {
        while (next < jobs.length) {
            const index = next++;
            results[index] = await jobs[index]();
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, worker));
    return results;
}

/** Unauthenticated GET of a provider origin: is the host there, and does TLS hold. */
async function checkHost({ name, provider, origin, role, keyPresent, timeoutMs, fetchImpl }) {
    const effectiveFetch = providerFetch(provider, fetchImpl);
    const probe = await exchange({ url: `${origin}/`, method: 'GET', headers: {}, timeoutMs, fetchImpl: effectiveFetch, redirect: 'manual', readBody: false });
    // A redirect is still an answer from the host.
    const reachable = !probe.failure || probe.failure.code === 'redirect';
    const base = { scope: 'provider', name, provider: name, role, endpoint: origin, keyEnv: provider.keyEnv, keyPresent, reachable, ms: probe.ms };
    const hostNote = reachable ? `the host answers${probe.status ? ` (HTTP ${probe.status})` : ''}` : probe.failure.message;
    if (!keyPresent) {
        return {
            ...base, ok: false, code: 'key_missing', status: probe.status ?? null,
            message: `the variable ${provider.keyEnv} is not set in the gateway environment; ${hostNote}`,
            detail: probe.failure?.detail
        };
    }
    return reachable
        ? { ...base, ok: true, code: 'ok', status: probe.status ?? null, message: hostNote }
        : { ...base, ok: false, code: probe.failure.code, status: null, message: hostNote, detail: probe.failure.detail };
}

function endpointOf(target, provider) {
    if (target.transport === 'yandex-cls') {
        return classificationEndpoint(provider, Boolean(target.taskDescription));
    }
    if (target.transport === 'openrouter-decisions') {
        return decisionsEndpoint(provider);
    }
    return `${provider.baseUrl}/chat/completions`;
}

function judgeSuccess(target, base, reply, key, config) {
    let payload;
    try {
        payload = JSON.parse(reply.text);
    } catch {
        payload = undefined;
    }
    const finish = fields => ({ ...base, status: reply.status, ms: reply.ms, requestId: reply.requestId, ...fields });
    if (target.transport === 'yandex-cls' || target.transport === 'openrouter-decisions') {
        const predictions = target.transport === 'openrouter-decisions' ? parseDecisionAnswers(payload) : parsePredictions(payload);
        if (!predictions) {
            return finish({
                ok: false, code: 'bad_response', message: target.transport === 'openrouter-decisions'
                    ? 'the classifier answered 200 but not with answers.label.choice'
                    : 'the classifier answered 200 but not with predictions[{label, confidence}]',
                detail: fragmentOf(reply.text, key)
            });
        }
        const mapped = Object.keys(config.classifier.labels).length;
        const top = `top "${clean(predictions[0].label, key)}" ${predictions[0].confidence.toFixed(2)}`;
        const routing = target.scope === 'classifier' && mapped === 0 ? '; no labels are mapped to models yet, so "auto" cannot route' : '';
        return finish({ ok: true, code: 'ok', message: `answered with ${predictions.length} prediction(s), ${top}${routing}` });
    }
    if (!Array.isArray(payload?.choices)) {
        return finish({ ok: false, code: 'bad_response', message: 'the provider answered 200 but without choices', detail: fragmentOf(reply.text, key) });
    }
    return finish({ ok: true, code: 'ok', message: 'answered' });
}

async function checkTarget(target, context) {
    const { config, env, fetchImpl, sample, deadline, timeoutMs, unreachable } = context;
    const provider = config.providers[target.providerName];
    const endpoint = endpointOf(target, provider);
    const key = providerKey(provider, env);
    const base = {
        scope: target.scope, name: target.name, provider: target.providerName, transport: target.transport,
        upstream: target.upstream, endpoint, keyEnv: provider.keyEnv, keyPresent: key !== undefined
    };
    const skipped = (code, message) => ({ ...base, ok: false, code, status: null, ms: 0, message });
    if (!key) {
        return skipped('key_missing', `the variable ${provider.keyEnv} is not set in the gateway environment`);
    }
    const modeProblem = target.transport === 'yandex-cls'
        && classificationModeProblem(target.providerName, provider.clsUrl, Boolean(target.taskDescription));
    if (modeProblem) {
        return skipped('misconfigured', modeProblem);
    }
    if ((target.transport === 'openrouter-decisions' || target.taskDescription) && !target.labels?.length) {
        return skipped('misconfigured', 'a prompt-based classifier needs at least one label to choose from: add a label below and save');
    }
    const origin = new URL(endpoint).origin;
    const hostFailure = unreachable.get(`${target.providerName} ${origin}`);
    if (hostFailure) {
        return skipped('host_unreachable', `skipped: ${origin} is not reachable (${hostFailure}), see its provider row`);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
        return skipped('not_run', 'skipped: the overall time limit of the check was reached');
    }
    const payload = target.transport === 'yandex-cls'
        ? classificationBody(target, sample)
        : target.transport === 'openrouter-decisions'
            ? decisionsBody(target, sample)
            : upstreamPayload(target, { messages: [{ role: 'user', content: 'ping' }], max_tokens: 16, stream: false });
    const effectiveFetch = providerFetch(provider, fetchImpl);
    const reply = await exchange({
        url: endpoint,
        method: 'POST',
        headers: { ...provider.headers, 'Content-Type': 'application/json', Authorization: `${provider.authScheme} ${key}` },
        body: JSON.stringify(payload),
        timeoutMs: Math.min(timeoutMs, remaining),
        fetchImpl: effectiveFetch,
        key,
        // A redirect would re-send the request, key included, elsewhere.
        redirect: 'error',
        readBody: true
    });
    if (reply.failure) {
        return { ...base, ok: false, status: null, ms: reply.ms, ...reply.failure };
    }
    if (reply.status >= 200 && reply.status < 300) {
        return judgeSuccess(target, base, reply, key, config);
    }
    const [code, message] = meaningOf(reply.status);
    return { ...base, ok: false, code, status: reply.status, ms: reply.ms, message, detail: fragmentOf(reply.text, key), requestId: reply.requestId };
}

/**
 * Registered models, then the direct classifier. The older classifier form is a
 * registered model already; it is asked the way the router asks it.
 */
function targetsOf(config) {
    const prompt = classifierPrompt(config.classifier);
    const targets = [...config.models, ...(config.freeModels ?? [])].map(model => ({
        scope: 'model', name: model.id, providerName: model.provider, upstream: model.upstream, transport: model.transport,
        reasoningEffort: model.reasoningEffort,
        ...(model.id === config.classifier.model ? prompt : {})
    }));
    const { upstream, provider } = config.classifier;
    if (upstream) {
        targets.push({
            scope: 'classifier', name: 'classifier', providerName: provider, upstream,
            transport: classifierTransport(upstream), ...prompt, labels: Object.keys(config.classifier.labels)
        });
    }
    return targets;
}

/**
 * Checks the saved configuration. Providers first (host, TLS, key present),
 * then models and the classifier with one tiny request each; requests behind a
 * host that does not exist are skipped instead of waiting for timeouts.
 */
export async function checkAll({ config, env = process.env, fetchImpl = fetch, timeoutMs = 30_000, deadlineMs = 75_000, sample = 'ping' }) {
    const started = Date.now();
    const deadline = started + deadlineMs;
    const hostJobs = [];
    for (const [name, provider] of Object.entries(config.providers)) {
        const keyPresent = providerKey(provider, env) !== undefined;
        const origins = [{ origin: new URL(provider.baseUrl).origin, role: 'api' }];
        if (provider.clsUrl && new URL(provider.clsUrl).origin !== origins[0].origin) {
            origins.push({ origin: new URL(provider.clsUrl).origin, role: 'classification' });
        }
        for (const { origin, role } of origins) {
            hostJobs.push(() => checkHost({ name, provider, origin, role, keyPresent, timeoutMs: Math.min(HOST_TIMEOUT_MS, timeoutMs), fetchImpl }));
        }
    }
    const hosts = await runLimited(hostJobs, CONCURRENCY);
    const unreachable = new Map(hosts
        .filter(row => !row.reachable && UNREACHABLE.has(row.code))
        .map(row => [`${row.provider} ${row.endpoint}`, row.code]));

    const context = { config, env, fetchImpl, sample, deadline, timeoutMs, unreachable };
    const rest = await runLimited(targetsOf(config).map(target => async () => {
        try {
            return await checkTarget(target, context);
        } catch {
            return {
                scope: target.scope, name: target.name, provider: target.providerName, transport: target.transport,
                upstream: target.upstream, endpoint: '', keyEnv: config.providers[target.providerName]?.keyEnv ?? '', keyPresent: false,
                ok: false, code: 'check_failed', status: null, ms: 0, message: 'the check itself failed unexpectedly'
            };
        }
    }), CONCURRENCY);

    const items = [...hosts, ...rest];
    const passed = items.filter(item => item.ok).length;
    return {
        checkedAt: new Date(started).toISOString(),
        ms: Date.now() - started,
        ok: items.length > 0 && passed === items.length,
        total: items.length,
        passed,
        failed: items.length - passed,
        items
    };
}
