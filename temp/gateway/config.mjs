// SPDX-License-Identifier: UNLICENSED
/**
 * Provider and model registry of the gateway.
 *
 * What lives here (and why it is not a secret): provider endpoints, the NAME of
 * the environment variable that holds each provider key, and the mapping from a
 * stable public model id to the provider model. Provider keys themselves never
 * enter this file or the admin API; they come from the container environment
 * (an `env_file` owned by the operator).
 *
 * Storage is one JSON document written atomically. The gateway is its only
 * writer; moving it to a database later only has to replace `createConfigStore`.
 */
import fs from 'node:fs';
import path from 'node:path';

const PROVIDER_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/;
const DISPLAY_NAME = /^[^\u0000-\u001f\u007f]{1,80}$/;
// Only variables that look like credentials may be referenced, and never the
// gateway's own: otherwise a config edit could aim any env value at any URL.
const KEY_ENV = /^(?!GATEWAY_)[A-Z][A-Z0-9_]{1,59}_(?:KEY|TOKEN)$/;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const FORBIDDEN_HEADERS = new Set([
    'authorization', 'host', 'content-type', 'content-length', 'connection', 'transfer-encoding', 'cookie', 'proxy-authorization'
]);
const AUTH_SCHEMES = new Set(['Bearer', 'Api-Key']);
// '' means "do not touch": the request goes to the provider as the client built it.
export const REASONING_EFFORTS = ['', 'none', 'low', 'medium', 'high'];

export const MAX_PROVIDERS = 16;
export const MAX_MODELS = 64;

export class ConfigError extends Error {
    constructor(problems) {
        super(problems.slice(0, 10).join('; '));
        this.name = 'ConfigError';
        this.problems = problems;
    }
}

export const SMART_ROLES = ['scout', 'prep', 'final'];
export const COST_CURRENCIES = ['RUB', 'USD'];

/** Stored configs from before the rename still use planner/coder. */
export function canonicalSmartRole(role) {
    if (role === 'planner') {
        return 'prep';
    }
    if (role === 'coder') {
        return 'final';
    }
    return role;
}

export const emptySmartPipeline = () => ({
    enabled: false,
    allowedModels: [],
    defaults: { scout: '', prep: '', final: '' }
});

export const emptyBilling = () => ({
    usdToRubRate: 85,
    usdToRubRateUpdatedAt: null,
    showUsageFooter: false,
    // Per account; 0 turns the check off.
    requestsPerMinute: 120,
    maxConcurrent: 3,
    // Percent taken when router credits are bought. 0 leaves the token price unchanged.
    routerFeePercent: 0,
    payments: { provider: 'yookassa', enabled: false, shopId: '', receipt: { vatCode: null, paymentSubject: '', paymentMode: '' } }
    });

/** Built-in chat entries. Missing keys keep these defaults: phase ids and Auto stay out of the picker. */
export const defaultChatPicker = () => ({
    smart: true,
    'smart:scout': false,
    'smart:prep': false,
    'smart:final': false,
    auto: false
});

export const emptyConfig = () => ({
    version: 1,
    providers: {},
    models: [],
    freeModels: [],
    classifier: emptyClassifier(),
    smartPipeline: emptySmartPipeline(),
    picker: defaultChatPicker(),
    billing: emptyBilling()
});

function normalizeBaseUrl(value, allowInsecure, problems, where) {
    let url;
    try {
        url = new URL(String(value));
    } catch {
        problems.push(`${where}: not a valid URL`);
        return undefined;
    }
    if (url.protocol !== 'https:' && !(allowInsecure && url.protocol === 'http:')) {
        problems.push(`${where}: must be an https URL`);
        return undefined;
    }
    if (url.username || url.password) {
        problems.push(`${where}: must not contain credentials`);
        return undefined;
    }
    if (url.search || url.hash) {
        problems.push(`${where}: must not contain a query or fragment`);
        return undefined;
    }
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

function normalizeProxyUrl(value, problems, where) {
    if (value === undefined || value === null || value === '') {
        return undefined;
    }
    if (typeof value !== 'string') {
        problems.push(`${where}: must be a string`);
        return undefined;
    }
    const raw = value.trim();
    if (!raw) {
        return undefined;
    }
    if (raw.length > 512 || /[\u0000-\u001f\u007f\s]/.test(raw)) {
        problems.push(`${where}: not a valid proxy URL`);
        return undefined;
    }
    let url;
    try {
        url = new URL(raw);
    } catch {
        problems.push(`${where}: not a valid proxy URL`);
        return undefined;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        problems.push(`${where}: must be an http:// or https:// URL`);
        return undefined;
    }
    if (!url.hostname) {
        problems.push(`${where}: must include a host`);
        return undefined;
    }
    if ((url.pathname && url.pathname !== '/') || url.search || url.hash) {
        problems.push(`${where}: must not contain a path, query or fragment`);
        return undefined;
    }
    const auth = url.username
        ? `${url.username}${url.password ? `:${url.password}` : ''}@`
        : '';
    const port = url.port ? `:${url.port}` : '';
    return `${url.protocol}//${auth}${url.hostname}${port}`;
}

function normalizeProvider(name, input, allowInsecure, problems) {
    const where = `providers.${name}`;
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        problems.push(`${where}: must be an object`);
        return undefined;
    }
    const before = problems.length;
    const baseUrl = normalizeBaseUrl(input.baseUrl, allowInsecure, problems, `${where}.baseUrl`);
    const keyEnv = typeof input.keyEnv === 'string' ? input.keyEnv.trim() : '';
    if (!KEY_ENV.test(keyEnv)) {
        problems.push(`${where}.keyEnv: must be an upper-case variable name ending in _KEY or _TOKEN (not GATEWAY_*)`);
    }
    const authScheme = input.authScheme === undefined || input.authScheme === '' ? 'Bearer' : input.authScheme;
    if (!AUTH_SCHEMES.has(authScheme)) {
        problems.push(`${where}.authScheme: must be Bearer or Api-Key`);
    }
    const headers = {};
    const rawHeaders = input.headers ?? {};
    if (typeof rawHeaders !== 'object' || Array.isArray(rawHeaders) || rawHeaders === null) {
        problems.push(`${where}.headers: must be an object`);
    } else {
        const entries = Object.entries(rawHeaders);
        if (entries.length > 8) {
            problems.push(`${where}.headers: at most 8 headers`);
        }
        for (const [headerName, headerValue] of entries) {
            if (!HEADER_NAME.test(headerName) || FORBIDDEN_HEADERS.has(headerName.toLowerCase())) {
                problems.push(`${where}.headers.${headerName}: header name is not allowed`);
            } else if (typeof headerValue !== 'string' || !headerValue || headerValue.length > 256 || /[\r\n]/.test(headerValue)) {
                problems.push(`${where}.headers.${headerName}: value must be 1-256 characters on one line`);
            } else {
                headers[headerName] = headerValue;
            }
        }
    }
    // Optional full URL of the Text Classification endpoint when it lives on another host than baseUrl.
    let clsUrl;
    if (input.clsUrl !== undefined && input.clsUrl !== '') {
        clsUrl = normalizeBaseUrl(input.clsUrl, allowInsecure, problems, `${where}.clsUrl`);
    }
    const proxy = normalizeProxyUrl(input.proxy, problems, `${where}.proxy`);
    const feePercent = normalizeRouterFee(input.feePercent, `${where}.feePercent`, problems);
    return problems.length === before
        ? { baseUrl, keyEnv, authScheme, headers, feePercent, ...(clsUrl ? { clsUrl } : {}), ...(proxy ? { proxy } : {}) }
        : undefined;
}

/** Percent taken when this provider's credits are bought. 100 cannot be used: the charge is divided by 1−r. */
function normalizeRouterFee(value, where, problems) {
    if (value === undefined || value === null || value === '') {
        return 0;
    }
    const num = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(num) || num < 0 || num >= 100) {
        problems.push(`${where}: must be a percent from 0 up to 100, not including 100`);
        return 0;
    }
    return num;
}

/**
 * Validates untrusted input (admin request body or the stored file) and returns
 * the normalized document. Throws ConfigError listing every problem found.
 */
export function validateConfig(input, { allowInsecure = false, reservedModelIds = [] } = {}) {
    const problems = [];
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new ConfigError(['config: must be an object']);
    }
    const providers = {};
    const rawProviders = input.providers ?? {};
    if (typeof rawProviders !== 'object' || Array.isArray(rawProviders) || rawProviders === null) {
        problems.push('providers: must be an object');
    } else {
        const names = Object.keys(rawProviders);
        if (names.length > MAX_PROVIDERS) {
            problems.push(`providers: at most ${MAX_PROVIDERS}`);
        }
        for (const name of names) {
            if (!PROVIDER_NAME.test(name)) {
                problems.push(`providers.${name}: name must be 1-32 characters a-z, 0-9, _ or -`);
                continue;
            }
            const provider = normalizeProvider(name, rawProviders[name], allowInsecure, problems);
            if (provider) {
                providers[name] = provider;
            }
        }
    }

    const seen = new Set(reservedModelIds);
    function normalizeModels(rawModels, name) {
        const models = [];
        if (!Array.isArray(rawModels)) {
            problems.push(`${name}: must be an array`);
            return models;
        }
        if (rawModels.length > MAX_MODELS) {
            problems.push(`${name}: at most ${MAX_MODELS}`);
        }
        rawModels.forEach((model, index) => {
            const where = `${name}[${index}]`;
            if (!model || typeof model !== 'object' || Array.isArray(model)) {
                problems.push(`${where}: must be an object`);
                return;
            }
            const id = typeof model.id === 'string' ? model.id.trim() : '';
            const provider = typeof model.provider === 'string' ? model.provider.trim() : '';
            const upstream = typeof model.upstream === 'string' ? model.upstream.trim() : '';
            let displayName = '';
            if (model.displayName !== undefined && model.displayName !== null) {
                if (typeof model.displayName !== 'string') {
                    problems.push(`${where}.displayName: must be a string`);
                } else {
                    displayName = model.displayName.trim();
                    if (displayName && !DISPLAY_NAME.test(displayName)) {
                        problems.push(`${where}.displayName: 1-80 printable characters`);
                    }
                }
            }
            if (!MODEL_ID.test(id)) {
                problems.push(`${where}.id: 1-64 characters, letters, digits and . _ : / -`);
            } else if (seen.has(id)) {
                problems.push(`${where}.id: "${id}" is already used`);
            } else {
                seen.add(id);
            }
            if (!Object.hasOwn(providers, provider)) {
                problems.push(`${where}.provider: "${provider}" is not a valid configured provider`);
            }
            if (!upstream || upstream.length > 200 || /[\u0000-\u001f\u007f]/.test(upstream)) {
                problems.push(`${where}.upstream: provider model name, 1-200 printable characters`);
            }
            const transport = transportOf(upstream);
            let reasoningEffort = '';
            if (model.reasoningEffort !== undefined && model.reasoningEffort !== null) {
                if (!REASONING_EFFORTS.includes(model.reasoningEffort)) {
                    problems.push(`${where}.reasoningEffort: one of ${REASONING_EFFORTS.map(value => value || '(empty)').join(', ')}`);
                } else if (model.reasoningEffort && transport !== 'openai') {
                    problems.push(`${where}.reasoningEffort: applies to generation models only, not to a cls:// classifier`);
                } else {
                    reasoningEffort = model.reasoningEffort;
                }
            }
            const serviceTier = model.serviceTier ?? '';
            if (!['', 'flex', 'fast'].includes(serviceTier)) {
                problems.push(`${where}.serviceTier: must be empty, flex or fast`);
            }
            let maxPrice;
            if (model.maxPrice !== undefined && model.maxPrice !== null) {
                if (typeof model.maxPrice !== 'object' || Array.isArray(model.maxPrice)) {
                    problems.push(`${where}.maxPrice: must be an object`);
                } else {
                    maxPrice = {};
                    for (const key of ['prompt', 'completion']) {
                        const value = model.maxPrice[key];
                        if (value !== undefined && value !== null && value !== '') {
                            maxPrice[key] = normalizeCost(value, `${where}.maxPrice.${key}`, problems);
                        }
                    }
                    if (!Object.keys(maxPrice).length) maxPrice = undefined;
                }
            }
            const fallbackToStandard = model.fallbackToStandard ?? false;
            if (typeof fallbackToStandard !== 'boolean') {
                problems.push(`${where}.fallbackToStandard: must be a boolean`);
            } else if (fallbackToStandard && serviceTier !== 'flex') {
                problems.push(`${where}.fallbackToStandard: requires flex service tier`);
            }
            if (transport !== 'openai' && (serviceTier || maxPrice || fallbackToStandard)) {
                problems.push(`${where}: service tier and price limits apply to generation models only`);
            }
            const costIn = normalizeCost(model.costIn, `${where}.costIn`, problems);
            const costOut = normalizeCost(model.costOut, `${where}.costOut`, problems);
            const costCache = normalizeCost(model.costCache, `${where}.costCache`, problems);
            const feePercent = normalizeFeePercent(model.feePercent, `${where}.feePercent`, problems);
            const costCurrency = model.costCurrency === undefined || model.costCurrency === '' ? 'RUB' : model.costCurrency;
            if (!COST_CURRENCIES.includes(costCurrency)) {
                problems.push(`${where}.costCurrency: must be RUB or USD`);
            }
            let active = true;
            if (model.active !== undefined && model.active !== null) {
                if (typeof model.active !== 'boolean') {
                    problems.push(`${where}.active: must be true or false`);
                } else {
                    active = model.active;
                }
            }
            const showByDefault = model.showByDefault ?? true;
            if (name === 'models' && typeof showByDefault !== 'boolean') {
                problems.push(`${where}.showByDefault: must be true or false`);
            }
            let tokenLimit;
            let resetHours;
            if (name === 'freeModels') {
                tokenLimit = model.tokenLimit ?? 1000000;
                resetHours = model.resetHours ?? 24;
                if (!Number.isSafeInteger(tokenLimit) || tokenLimit < 1 || tokenLimit > 1000000000) {
                    problems.push(`${where}.tokenLimit: must be an integer from 1 to 1000000000`);
                }
                if (!Number.isSafeInteger(resetHours) || resetHours < 1 || resetHours > 8760) {
                    problems.push(`${where}.resetHours: must be an integer from 1 to 8760`);
                }
            }
            models.push({
                id,
                ...(displayName ? { displayName } : {}),
                provider,
                upstream,
                transport,
                reasoningEffort,
                serviceTier,
                ...(maxPrice ? { maxPrice } : {}),
                fallbackToStandard,
                costIn,
                costOut,
                costCache,
                feePercent,
                costCurrency,
                active,
                ...(name === 'models' ? { showByDefault: showByDefault !== false } : {}),
                ...(name === 'freeModels' ? { tokenLimit, resetHours } : {})
                });
        });
        return models;
    }
    const models = normalizeModels(input.models ?? [], 'models');
    const freeModels = normalizeModels(input.freeModels ?? [], 'freeModels');

    const classifier = normalizeClassifier(input.classifier, models, providers, problems);
    const smartPipeline = normalizeSmartPipeline(input.smartPipeline, models, problems);
    const picker = normalizeChatPicker(input.picker, problems);
    const billing = normalizeBilling(input.billing, problems);
    // A single router fee saved before fees were per provider applies to every provider that has none of its own.
    if (billing.routerFeePercent > 0 && input.providers && typeof input.providers === 'object' && !Array.isArray(input.providers)) {
        for (const [name, provider] of Object.entries(providers)) {
            const raw = input.providers[name];
            const specified = raw && raw.feePercent !== undefined && raw.feePercent !== null && raw.feePercent !== '';
            if (!specified) {
                provider.feePercent = billing.routerFeePercent;
            }
        }
    }

    if (problems.length > 0) {
        throw new ConfigError(problems);
    }
    return { version: 1, providers, models, freeModels, classifier, smartPipeline, picker, billing };
}

/** Which built-in ids appear in the IDE chat list. Omitted keys keep the defaults; unknown ids are refused. */
function normalizeChatPicker(input, problems) {
    const picker = defaultChatPicker();
    if (input === undefined || input === null) {
        return picker;
    }
    if (typeof input !== 'object' || Array.isArray(input)) {
        problems.push('picker: must be an object');
        return picker;
    }
    const pickerAliases = { 'smart:planner': 'smart:prep', 'smart:coder': 'smart:final' };
    const ranked = [
        ...Object.entries(input).filter(([id]) => Object.hasOwn(pickerAliases, id)),
        ...Object.entries(input).filter(([id]) => !Object.hasOwn(pickerAliases, id))
    ];
    for (const [rawId, value] of ranked) {
        const id = pickerAliases[rawId] ?? rawId;
        if (!Object.hasOwn(picker, id)) {
            problems.push(`picker.${rawId}: unknown chat model`);
            continue;
        }
        if (typeof value !== 'boolean') {
            problems.push(`picker.${id}: must be true or false`);
            continue;
        }
        picker[id] = value;
    }
    return picker;
}

/** IDE service fee, a percent added on top of the model price. Omitted means no fee. */
function normalizeFeePercent(value, where, problems) {
    if (value === undefined || value === null || value === '') {
        return 0;
    }
    const num = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(num) || num < 0 || num > 100) {
        problems.push(`${where}: must be a percent from 0 to 100`);
        return 0;
    }
    return num;
}

function normalizeCost(value, where, problems) {
    if (value === undefined || value === null || value === '') {
        return 0;
    }
    const num = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(num) || num < 0 || num > 100000) {
        problems.push(`${where}: must be a number from 0 to 100000`);
        return 0;
    }
    return num;
}

function normalizeBilling(input, problems) {
    if (input === undefined || input === null) {
        return emptyBilling();
    }
    if (typeof input !== 'object' || Array.isArray(input)) {
        problems.push('billing: must be an object');
        return emptyBilling();
    }
    const rawRate = input.usdToRubRate === undefined || input.usdToRubRate === '' ? 85 : Number(input.usdToRubRate);
    if (!Number.isFinite(rawRate) || rawRate <= 0 || rawRate > 100000) {
        problems.push('billing.usdToRubRate: must be a positive number');
    }
    const usdToRubRate = Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 85;
    const updatedAt = input.usdToRubRateUpdatedAt ?? null;
    if (updatedAt !== null && (typeof updatedAt !== 'string' || !Number.isFinite(Date.parse(updatedAt)))) {
        problems.push('billing.usdToRubRateUpdatedAt: must be a valid timestamp');
    }
    const showUsageFooter = input.showUsageFooter === undefined ? true : Boolean(input.showUsageFooter);
    const limit = (name, fallback) => {
        const raw = input[name];
        if (raw === undefined || raw === null || raw === '') {
            return fallback;
        }
        const num = Number(raw);
        if (!Number.isInteger(num) || num < 0 || num > 100000) {
            problems.push(`billing.${name}: must be a whole number from 0 to 100000 (0 turns the limit off)`);
            return fallback;
        }
        return num;
    };
    const defaults = emptyBilling();
    const rawRouter = input.routerFeePercent === undefined || input.routerFeePercent === '' ? 0 : Number(input.routerFeePercent);
    if (!Number.isFinite(rawRouter) || rawRouter < 0 || rawRouter >= 100) {
        problems.push('billing.routerFeePercent: must be a percent from 0 up to 100, not including 100');
    }
    const routerFeePercent = Number.isFinite(rawRouter) && rawRouter >= 0 && rawRouter < 100 ? rawRouter : 0;
    const paymentsInput = input.payments ?? {};
    if (typeof paymentsInput !== 'object' || Array.isArray(paymentsInput)) {
        problems.push('billing.payments: must be an object');
    }
    const provider = paymentsInput?.provider ?? 'yookassa';
    if (provider !== 'yookassa') problems.push('billing.payments.provider: unsupported provider');
    const enabled = paymentsInput?.enabled ?? false;
    if (typeof enabled !== 'boolean') problems.push('billing.payments.enabled: must be a boolean');
    const shopId = paymentsInput?.shopId ?? '';
    if (typeof shopId !== 'string' || (shopId !== '' && (!/^[\x21-\x39\x3b-\x7e]{1,128}$/.test(shopId)))) {
        problems.push('billing.payments.shopId: must be a printable ASCII identifier without whitespace or colon');
    }
    if (enabled === true && !shopId) problems.push('billing.payments.shopId: required when payments are enabled');
    const receiptInput = paymentsInput?.receipt ?? {};
    if (typeof receiptInput !== 'object' || Array.isArray(receiptInput)) problems.push('billing.payments.receipt: must be an object');
    const vatCode = receiptInput?.vatCode ?? null;
    const paymentSubject = receiptInput?.paymentSubject ?? '';
    const paymentMode = receiptInput?.paymentMode ?? '';
    if (vatCode !== null && (!Number.isInteger(vatCode) || vatCode < 1 || vatCode > 12)) {
        problems.push('billing.payments.receipt.vatCode: must be a number from 1 to 12');
    }
    if (!['', 'service', 'payment', 'another'].includes(paymentSubject)) problems.push('billing.payments.receipt.paymentSubject: unsupported value');
    if (!['', 'full_payment', 'full_prepayment'].includes(paymentMode)) problems.push('billing.payments.receipt.paymentMode: unsupported value');
    const payments = { provider: 'yookassa', enabled: enabled === true, shopId: typeof shopId === 'string' ? shopId : '',
        receipt: { vatCode, paymentSubject, paymentMode } };
    return {
        usdToRubRate,
        usdToRubRateUpdatedAt: updatedAt,
        showUsageFooter,
        requestsPerMinute: limit('requestsPerMinute', defaults.requestsPerMinute),
        maxConcurrent: limit('maxConcurrent', defaults.maxConcurrent),
        routerFeePercent,
        payments
    };
}

/** Transport is derived from the upstream, never stored as a separate input. */
export const transportOf = upstream => (String(upstream).startsWith('cls://') ? 'yandex-cls' : 'openai');

/** OpenRouter Decisions model id, for example perplexity/pplx-decider-flash-v1.2. */
export const OPENROUTER_DECISION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,80}\/[A-Za-z0-9][A-Za-z0-9._:~-]{0,120}$/;

/** How a classifier upstream is called: Yandex cls:// or an OpenRouter decision model. */
export function classifierTransport(upstream) {
    const value = String(upstream ?? '');
    if (value.startsWith('cls://')) {
        return 'yandex-cls';
    }
    return OPENROUTER_DECISION_ID.test(value) ? 'openrouter-decisions' : '';
}

/**
 * The classifier is not a generation model. It is named directly by a provider
 * and a `cls://<folder>/<model>` URI (`provider` + `upstream`) and is never
 * listed in /v1/models. `model` is the older form, a registered model whose
 * upstream is a cls:// URI; it still loads, but only one of the two may be set.
 * `taskDescription` (optional) makes it a prompt-based classifier: the labels
 * below are then sent to the provider together with the task.
 */
export const emptyClassifier = () => ({ model: '', provider: '', upstream: '', labels: {}, minConfidence: 0.5 });
const MAX_LABELS = 32;
const LABEL = /^[^\u0000-\u001f\u007f]{1,64}$/;
const MAX_TASK_DESCRIPTION = 1000;
const TASK_DESCRIPTION = /^[^\u0000-\u0008\u000b-\u001f\u007f]+$/;

/** What a prompt-based classifier adds to the request, or nothing for a fine-tuned one. */
export const classifierPrompt = classifier => (classifier.taskDescription
    ? { taskDescription: classifier.taskDescription, labels: Object.keys(classifier.labels) }
    : {});

const FINE_TUNED_URL = /\/textClassification$/;
const FEW_SHOT_URL = /\/fewShotTextClassification$/;

/**
 * A provider Classification URL that names one Yandex mode while the classifier
 * is set up for the other would post the body of one mode to the endpoint of the
 * other (the provider answers 400). Returns the reason, or undefined when all is
 * well. No URL, or a custom one that names neither mode, is never judged.
 */
export function classificationModeProblem(providerName, clsUrl, promptBased) {
    if (promptBased && FINE_TUNED_URL.test(clsUrl ?? '')) {
        return `provider "${providerName}": the Classification URL ends with /textClassification (fine-tuned classifier), `
            + 'but a Task description is set (prompt-based classifier). Clear the Task description, '
            + 'or end the URL with /fewShotTextClassification, or clear the URL';
    }
    if (!promptBased && FEW_SHOT_URL.test(clsUrl ?? '')) {
        return `provider "${providerName}": the Classification URL ends with /fewShotTextClassification (prompt-based classifier), `
            + 'but the Task description is empty (fine-tuned classifier). Fill in the Task description and the labels, '
            + 'or end the URL with /textClassification, or clear the URL';
    }
    return undefined;
}

/**
 * Mode/URL mismatch of the configured classifier, as save-time problems. Only a
 * save is refused: a stored file that already has the mismatch still loads, and
 * the classifier then reports the same reason instead of calling the provider.
 */
export function classifierModeProblems({ classifier, providers, models }) {
    if (classifier.upstream && classifierTransport(classifier.upstream) !== 'yandex-cls') {
        return [];
    }
    const providerName = classifier.upstream ? classifier.provider : models.find(model => model.id === classifier.model)?.provider;
    const reason = providerName && classificationModeProblem(providerName, providers[providerName]?.clsUrl, Boolean(classifier.taskDescription));
    return reason ? [`classifier: ${reason}`] : [];
}

function normalizeClassifier(input, models, providers, problems) {
    if (input === undefined || input === null) {
        return emptyClassifier();
    }
    if (typeof input !== 'object' || Array.isArray(input)) {
        problems.push('classifier: must be an object');
        return emptyClassifier();
    }
    const byId = new Map(models.map(model => [model.id, model]));
    const model = typeof input.model === 'string' ? input.model.trim() : '';
    const provider = typeof input.provider === 'string' ? input.provider.trim() : '';
    const upstream = typeof input.upstream === 'string' ? input.upstream.trim() : '';
    if (model && byId.get(model)?.transport !== 'yandex-cls') {
        problems.push('classifier.model: must be a registered model with a cls:// upstream');
    }
    if (upstream) {
        const kind = classifierTransport(upstream);
        const yandexOk = kind === 'yandex-cls' && upstream.length > 'cls://'.length && upstream.length <= 200 && !/[\u0000-\u001f\u007f\s]/.test(upstream);
        if (!yandexOk && kind !== 'openrouter-decisions') {
            problems.push('classifier.upstream: a cls://<folder>/<model> URI or an OpenRouter model id such as perplexity/pplx-decider-flash-v1.2, without spaces');
        }
        if (!Object.hasOwn(providers, provider)) {
            problems.push(`classifier.provider: "${provider}" is not a valid configured provider`);
        }
        if (model) {
            problems.push('classifier: set either a registered model or an upstream URI, not both');
        }
    } else if (provider) {
        problems.push('classifier.upstream: required when a classifier provider is chosen');
    }
    const minConfidence = input.minConfidence === undefined ? 0.5 : input.minConfidence;
    if (typeof minConfidence !== 'number' || !(minConfidence >= 0 && minConfidence <= 1)) {
        problems.push('classifier.minConfidence: number from 0 to 1');
    }
    let taskDescription = '';
    if (input.taskDescription !== undefined && input.taskDescription !== null) {
        taskDescription = typeof input.taskDescription === 'string' ? input.taskDescription.trim() : undefined;
        if (taskDescription === undefined || taskDescription.length > MAX_TASK_DESCRIPTION || (taskDescription && !TASK_DESCRIPTION.test(taskDescription))) {
            problems.push(`classifier.taskDescription: text of at most ${MAX_TASK_DESCRIPTION} characters without control characters`);
            taskDescription = '';
        }
    }
    const labels = {};
    const rawLabels = input.labels ?? {};
    if (typeof rawLabels !== 'object' || Array.isArray(rawLabels) || rawLabels === null) {
        problems.push('classifier.labels: must be an object');
    } else {
        const entries = Object.entries(rawLabels);
        if (entries.length > MAX_LABELS) {
            problems.push(`classifier.labels: at most ${MAX_LABELS}`);
        }
        for (const [label, target] of entries) {
            if (!LABEL.test(label)) {
                problems.push('classifier.labels: label must be 1-64 printable characters');
            } else if (typeof target !== 'string' || byId.get(target)?.transport !== 'openai') {
                problems.push(`classifier.labels.${label}: must be a registered generation model id`);
            } else {
                labels[label] = target;
            }
        }
    }
    // Price of one classifier call: per 1000 input tokens, like the models' tariffs (0 = not charged).
    const costIn = normalizeCost(input.costIn, 'classifier.costIn', problems);
    const costCurrency = input.costCurrency === undefined || input.costCurrency === '' ? 'RUB' : input.costCurrency;
    if (!COST_CURRENCIES.includes(costCurrency)) {
        problems.push(`classifier.costCurrency: one of ${COST_CURRENCIES.join(', ')}`);
    }
    return {
        model, provider, upstream, labels, minConfidence,
        ...(taskDescription ? { taskDescription } : {}),
        ...(costIn > 0 ? { costIn, costCurrency: COST_CURRENCIES.includes(costCurrency) ? costCurrency : 'RUB' } : {})
    };
}

function normalizeSmartPipeline(input, models, problems) {
    if (input === undefined || input === null) {
        return emptySmartPipeline();
    }
    if (typeof input !== 'object' || Array.isArray(input)) {
        problems.push('smartPipeline: must be an object');
        return emptySmartPipeline();
    }
    const byId = new Map(models.map(model => [model.id, model]));
    const enabled = Boolean(input.enabled);
    const allowedModels = [];
    const seen = new Set();
    const rawAllowed = input.allowedModels ?? [];
    if (!Array.isArray(rawAllowed)) {
        problems.push('smartPipeline.allowedModels: must be an array');
    } else if (rawAllowed.length > MAX_MODELS) {
        problems.push(`smartPipeline.allowedModels: at most ${MAX_MODELS}`);
    } else {
        rawAllowed.forEach((entry, index) => {
            const id = typeof entry === 'string' ? entry.trim() : '';
            if (!id || byId.get(id)?.transport !== 'openai') {
                problems.push(`smartPipeline.allowedModels[${index}]: must be a registered generation model id`);
            } else if (!seen.has(id)) {
                seen.add(id);
                allowedModels.push(id);
            }
        });
    }
    const defaults = { scout: '', prep: '', final: '' };
    const rawDefaults = input.defaults ?? {};
    if (typeof rawDefaults !== 'object' || Array.isArray(rawDefaults) || rawDefaults === null) {
        problems.push('smartPipeline.defaults: must be an object');
    } else {
        for (const role of SMART_ROLES) {
            const raw = rawDefaults[role] || (role === 'prep' ? rawDefaults.planner : role === 'final' ? rawDefaults.coder : '');
            const id = typeof raw === 'string' ? raw.trim() : '';
            if (!id) {
                if (enabled) {
                    problems.push(`smartPipeline.defaults.${role}: required when Smart Pipeline is enabled`);
                }
                continue;
            }
            if (byId.get(id)?.transport !== 'openai') {
                problems.push(`smartPipeline.defaults.${role}: must be a registered generation model id`);
                continue;
            }
            if (!seen.has(id)) {
                seen.add(id);
                allowedModels.push(id);
            }
            defaults[role] = id;
        }
    }
    return { enabled, allowedModels, defaults };
}

/**
 * Loads the stored document and keeps it in memory. A missing or broken file
 * means "no upstream models configured": the gateway still starts and serves
 * the mock models, and the problem is logged without file contents.
 */
export function createConfigStore({ file, allowInsecure = false, reservedModelIds = [], log = () => undefined }) {
    const options = { allowInsecure, reservedModelIds };
    let config = emptyConfig();
    let updatedAt = null;

    try {
        const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
        config = validateConfig(stored, options);
        updatedAt = typeof stored.updatedAt === 'string' ? stored.updatedAt : null;
        log(`config loaded providers=${Object.keys(config.providers).length} models=${config.models.length}`);
    } catch (error) {
        if (error?.code === 'ENOENT') {
            log('config absent: only mock models are served');
        } else {
            log(`config ignored: ${error instanceof ConfigError ? error.message : 'unreadable file'}`);
        }
    }

    return {
        get config() {
            return config;
        },
        get updatedAt() {
            return updatedAt;
        },
        validate(input) {
            return validateConfig(input, options);
        },
        /** Validates, writes atomically, then swaps the in-memory copy. */
        save(input) {
            const next = validateConfig(input, options);
            const modeProblems = classifierModeProblems(next);
            if (modeProblems.length > 0) {
                throw new ConfigError(modeProblems);
            }
            const stamp = new Date().toISOString();
            fs.mkdirSync(path.dirname(file), { recursive: true });
            const temporary = `${file}.${process.pid}.tmp`;
            fs.writeFileSync(temporary, `${JSON.stringify({ ...next, updatedAt: stamp }, null, 2)}\n`, { mode: 0o600 });
            fs.renameSync(temporary, file);
            config = next;
            updatedAt = stamp;
            return config;
        },
        resolve,
        resolveFree(modelId) {
            return resolveModel(config.freeModels.find(candidate => candidate.id === modelId));
        },
        /**
         * Resolves the generation route for a Smart Pipeline role ('scout' | 'prep' | 'final'),
         * optionally honoring a user-chosen model id when it belongs to `allowedModels`.
         */
        resolveSmartRole(role, preferredModelId) {
            const pipeline = config.smartPipeline;
            if (!pipeline?.enabled) {
                return undefined;
            }
            const canonical = canonicalSmartRole(role);
            const normalizedRole = SMART_ROLES.includes(canonical) ? canonical : 'final';
            const candidate = typeof preferredModelId === 'string' ? preferredModelId.trim() : '';
            const modelId = candidate && pipeline.allowedModels.includes(candidate)
                ? candidate
                : (pipeline.defaults[normalizedRole] || pipeline.defaults.final || pipeline.allowedModels[0] || '');
            const route = modelId ? resolve(modelId) : undefined;
            return route && { ...route, smartRole: normalizedRole };
        },
        /**
         * Route of the configured classifier: the direct provider + cls:// URI,
         * or (older form) a registered cls:// model. Undefined when none is set.
         */
        resolveClassifier() {
            const { model, provider, upstream } = config.classifier;
            const prompt = classifierPrompt(config.classifier);
            if (upstream) {
                return {
                    id: 'classifier', upstream, transport: classifierTransport(upstream), providerName: provider,
                    provider: config.providers[provider], ...prompt,
                    labels: Object.keys(config.classifier.labels),
                    costIn: config.classifier.costIn ?? 0, costOut: 0, costCache: 0, feePercent: 0,
                    routerFeePercent: config.providers[provider]?.feePercent ?? 0,
                    costCurrency: config.classifier.costCurrency ?? 'RUB'
                };
            }
            const registered = model ? resolve(model) : undefined;
            return registered && { ...registered, ...prompt };
        }
    };

    /** Resolves a public model id to its upstream route, if configured. */
    function resolve(modelId) {
        return resolveModel(config.models.find(candidate => candidate.id === modelId));
    }

    function resolveModel(model) {
        if (!model) {
            return undefined;
        }
        return {
            id: model.id,
            upstream: model.upstream,
            transport: model.transport,
            tokenLimit: model.tokenLimit,
            resetHours: model.resetHours,
            reasoningEffort: model.reasoningEffort,
            serviceTier: model.serviceTier,
            maxPrice: model.maxPrice,
            fallbackToStandard: model.fallbackToStandard,
            costIn: model.costIn ?? 0,
            costOut: model.costOut ?? 0,
            costCache: model.costCache ?? 0,
            feePercent: model.feePercent ?? 0,
            routerFeePercent: config.providers[model.provider]?.feePercent ?? 0,
            costCurrency: model.costCurrency ?? 'RUB',
            providerName: model.provider,
            provider: config.providers[model.provider]
        };
    }
}
