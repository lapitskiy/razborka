// SPDX-License-Identifier: UNLICENSED
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRateLimiter } from '../ratelimit.mjs';
import { ConfigError, defaultChatPicker, emptyBilling, validateConfig } from '../config.mjs';
import { computeUsageCost, customerPerMillion, customerPriceList, fetchModelPrices, pricesFromCatalog } from '../upstream.mjs';

test('requests per minute: the next one is refused with a retry hint, the window slides', () => {
    let time = 1_000_000;
    const limiter = createRateLimiter(() => time);
    const limits = { requestsPerMinute: 3, maxConcurrent: 0 };
    for (let i = 0; i < 3; i++) {
        assert.equal(limiter.acquire('u1', limits).ok, true);
    }
    const refused = limiter.acquire('u1', limits);
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'rate');
    assert.equal(refused.retryAfterSec, 60);
    time += 30_000;
    assert.equal(limiter.acquire('u1', limits).retryAfterSec, 30);
    time += 30_001;
    assert.equal(limiter.acquire('u1', limits).ok, true);
});

test('one account does not consume the limit of another', () => {
    const limiter = createRateLimiter(() => 5);
    const limits = { requestsPerMinute: 1, maxConcurrent: 0 };
    assert.equal(limiter.acquire('a', limits).ok, true);
    assert.equal(limiter.acquire('a', limits).ok, false);
    assert.equal(limiter.acquire('b', limits).ok, true);
});

test('simultaneous requests: a slot frees on release, and release is idempotent', () => {
    const limiter = createRateLimiter(() => 5);
    const limits = { requestsPerMinute: 0, maxConcurrent: 2 };
    const first = limiter.acquire('u', limits);
    const second = limiter.acquire('u', limits);
    assert.equal(limiter.acquire('u', limits).reason, 'concurrency');
    first.release();
    first.release();
    assert.equal(limiter.acquire('u', limits).ok, true);
    assert.equal(limiter.acquire('u', limits).reason, 'concurrency');
    second.release();
});

test('zero turns each limit off', () => {
    const limiter = createRateLimiter(() => 5);
    for (let i = 0; i < 500; i++) {
        assert.equal(limiter.acquire('u', { requestsPerMinute: 0, maxConcurrent: 0 }).ok, true);
    }
});

test('billing config: defaults, custom values and invalid input', () => {
    assert.equal(emptyBilling().requestsPerMinute, 120);
    assert.equal(emptyBilling().maxConcurrent, 3);
    const ok = validateConfig({ billing: { usdToRubRate: 90, requestsPerMinute: 60, maxConcurrent: 0 } });
    assert.equal(ok.billing.requestsPerMinute, 60);
    assert.equal(ok.billing.maxConcurrent, 0);
    assert.throws(() => validateConfig({ billing: { requestsPerMinute: -1, maxConcurrent: 1.5 } }), error => {
        return error instanceof ConfigError && error.problems.length === 2;
    });
});

test('chat list: a model can be kept out of the default chat list while staying active', () => {
    const provider = { p: { baseUrl: 'https://example.test/v1', keyEnv: 'OPENROUTER_API_KEY' } };
    const config = validateConfig({
        providers: provider,
        models: [
            { id: 'shown', provider: 'p', upstream: 'a/b' },
            { id: 'extra', provider: 'p', upstream: 'a/c', showByDefault: false }
        ]
    });
    assert.equal(config.models.find(model => model.id === 'shown').showByDefault, true);
    assert.equal(config.models.find(model => model.id === 'extra').showByDefault, false);
    assert.equal(config.models.find(model => model.id === 'extra').active, true);
    assert.throws(() => validateConfig({
        providers: provider,
        models: [{ id: 'bad', provider: 'p', upstream: 'a/b', showByDefault: 'no' }]
    }), error => error instanceof ConfigError);
});

test('chat list: provider models default to active, technical built-ins stay hidden', () => {
    const defaults = validateConfig({});
    assert.deepEqual(defaults.picker, defaultChatPicker());
    assert.equal(defaults.picker['smart:scout'], false);
    assert.equal(defaults.picker.auto, false);
    assert.equal(defaults.picker.smart, true);
    const shown = validateConfig({
        providers: { p: { baseUrl: 'https://example.test/v1', keyEnv: 'OPENROUTER_API_KEY' } },
        models: [
            { id: 'kept', provider: 'p', upstream: 'a/b' },
            { id: 'quiet', provider: 'p', upstream: 'a/c', active: false }
        ],
        picker: { auto: true, 'smart:final': true }
    });
    assert.equal(shown.models.find(model => model.id === 'kept').active, true);
    assert.equal(shown.models.find(model => model.id === 'quiet').active, false);
    assert.equal(shown.picker.auto, true);
    assert.equal(shown.picker['smart:final'], true);
    assert.equal(shown.picker['smart:scout'], false);
    const legacyPicker = validateConfig({ picker: { 'smart:coder': true, 'smart:planner': true } });
    assert.equal(legacyPicker.picker['smart:final'], true);
    assert.equal(legacyPicker.picker['smart:prep'], true);
    assert.equal(Object.hasOwn(legacyPicker.picker, 'smart:coder'), false);
    assert.throws(() => validateConfig({ picker: { nope: true } }), error => error instanceof ConfigError);
    assert.throws(() => validateConfig({
        providers: { p: { baseUrl: 'https://example.test/v1', keyEnv: 'OPENROUTER_API_KEY' } },
        models: [{ id: 'kept', provider: 'p', upstream: 'a/b', active: 'yes' }]
    }), error => error instanceof ConfigError);
});

test('model IDE fee is a percent from 0 to 100 and defaults to 0', () => {
    const provider = { p: { baseUrl: 'https://example.test/v1', keyEnv: 'OPENROUTER_API_KEY' } };
    const kept = validateConfig({
        providers: provider,
        models: [{ id: 'm', provider: 'p', upstream: 'a/b', feePercent: 12.5 }]
    });
    assert.equal(kept.models[0].feePercent, 12.5);
    const omitted = validateConfig({
        providers: provider,
        models: [{ id: 'm', provider: 'p', upstream: 'a/b' }]
    });
    assert.equal(omitted.models[0].feePercent, 0);
    assert.throws(() => validateConfig({
        providers: provider,
        models: [{ id: 'm', provider: 'p', upstream: 'a/b', feePercent: 101 }]
    }), error => error instanceof ConfigError && error.problems.some(item => item.includes('feePercent')));
});

test('IDE fee is added on top of the tariff and of a provider-reported cost', () => {
    const usage = { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 };
    const route = { costIn: 0.0015, costOut: 0.0075, costCache: 0, costCurrency: 'USD', feePercent: 0 };
    const plain = computeUsageCost(route, usage, { usdToRubRate: 85 });
    assert.equal(plain.usd, 9);
    const withFee = computeUsageCost({ ...route, feePercent: 10 }, usage, { usdToRubRate: 85 });
    assert.equal(withFee.usd, 9.9);
    const reported = computeUsageCost({ ...route, feePercent: 20 }, { ...usage, cost: 1 }, { usdToRubRate: 85 });
    assert.equal(reported.usd, 1.2);
    const covered = computeUsageCost({ ...route, routerFeePercent: 5.5 }, { ...usage, cost: 1 }, {});
    assert.ok(Math.abs(covered.usd - (1 / 0.945)) < 1e-9);
    const withBoth = computeUsageCost({ ...route, feePercent: 10, routerFeePercent: 5.5 }, { ...usage, cost: 1 }, {});
    assert.ok(Math.abs(withBoth.usd - (1 / 0.945) * 1.1) < 1e-9);
    const other = computeUsageCost({ ...route, routerFeePercent: 0 }, { ...usage, cost: 1 }, { routerFeePercent: 5.5 });
    assert.equal(other.usd, 1);
});
test('client price is the router price grossed up by the provider fee and the IDE fee', () => {
    const model = { id: 'deepseek', displayName: 'DeepSeek', provider: 'openrouter', upstream: 'deepseek/x', costIn: 0.00015, costOut: 0.0006, costCurrency: 'USD', feePercent: 10, active: true };
    const hidden = { ...model, id: 'old', active: false };
    const config = {
        providers: { openrouter: { feePercent: 5.5 } },
        billing: { usdToRubRate: 85 },
        models: [model, hidden, { id: 'cls', provider: 'openrouter', upstream: 'cls://x', active: true }]
    };
    const factor = (1 / 0.945) * 1.1;
    assert.ok(Math.abs(customerPerMillion(0.00015, model, config.providers.openrouter, config.billing) - 0.15 * factor) < 1e-6);
    const list = customerPriceList(config);
    assert.deepEqual(list.models.map(item => item.id), ['deepseek']);
    assert.equal(list.models[0].name, 'DeepSeek');
    assert.ok(Math.abs(list.models[0].input - 0.15 * factor) < 1e-6);
    assert.ok(Math.abs(list.models[0].output - 0.6 * factor) < 1e-6);
    assert.equal('feePercent' in list.models[0], false);
});
test('each provider keeps its own router fee', () => {
    const saved = validateConfig({
        providers: {
            openrouter: { baseUrl: 'https://openrouter.ai/api/v1', keyEnv: 'OPENROUTER_API_KEY', feePercent: 5.5 },
            yandex: { baseUrl: 'https://ai.api.cloud.yandex.net/v1', keyEnv: 'YANDEX_API_KEY', authScheme: 'Api-Key' }
        }
    });
    assert.equal(saved.providers.openrouter.feePercent, 5.5);
    assert.equal(saved.providers.yandex.feePercent, 0);
    const migrated = validateConfig({
        providers: { p: { baseUrl: 'https://example.test/v1', keyEnv: 'OPENROUTER_API_KEY' } },
        billing: { routerFeePercent: 5.5 }
    });
    assert.equal(migrated.providers.p.feePercent, 5.5);
    assert.throws(() => validateConfig({
        providers: { p: { baseUrl: 'https://example.test/v1', keyEnv: 'OPENROUTER_API_KEY', feePercent: 100 } }
    }), error => error instanceof ConfigError);
});

test('provider catalog prices are USD per token, converted to USD per 1M', async () => {
    const parsed = pricesFromCatalog({
        data: [
            { id: 'openai/gpt', pricing: { prompt: '0.0000015', completion: '0.0000075' } },
            { id: 'bare' }
        ]
    });
    assert.equal(parsed.get('openai/gpt').inPerMillion, 1.5);
    assert.equal(parsed.get('openai/gpt').outPerMillion, 7.5);
    assert.equal(parsed.has('bare'), false);
    const config = validateConfig({
        providers: { openrouter: { baseUrl: 'https://openrouter.ai/api/v1', keyEnv: 'OPENROUTER_API_KEY' } },
        models: [
            { id: 'mini', provider: 'openrouter', upstream: 'openai/gpt-4o-mini' },
            { id: 'missing', provider: 'openrouter', upstream: 'no/such' }
        ]
    });
    let seenUrl = '';
    let seenAuth = '';
    const result = await fetchModelPrices({
        config,
        timeoutMs: 1000,
        env: { OPENROUTER_API_KEY: 'secret-key' },
        fetchImpl: async (url, init) => {
            seenUrl = url;
            seenAuth = init.headers.Authorization;
            return new Response(JSON.stringify({
                data: [{ id: 'openai/gpt-4o-mini', pricing: { prompt: '0.00000015', completion: '0.0000006' } }]
            }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
    });
    assert.equal(seenUrl, 'https://openrouter.ai/api/v1/models');
    assert.equal(seenAuth, 'Bearer secret-key');
    assert.deepEqual(result.models.find(item => item.id === 'mini'), { id: 'mini', inPerMillion: 0.15, outPerMillion: 0.6 });
    assert.equal(result.models.find(item => item.id === 'missing').error, 'this model is not in the provider catalog');
});
