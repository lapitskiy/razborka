// SPDX-License-Identifier: UNLICENSED
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigError, validateConfig } from '../config.mjs';
import { actualServiceTier, formatFreeUsageFooter, formatUsageFooter, stripUsageFooter, upstreamPayload } from '../upstream.mjs';

const providers = { router: { baseUrl: 'https://example.test/api/v1', keyEnv: 'ROUTER_API_KEY' } };

function configWith(model) {
    return { providers, models: [{ id: 'terra', provider: 'router', upstream: 'openai/gpt-6.1-terra', ...model }] };
}

function routeOf(config) {
    const model = config.models[0];
    return { ...model, provider: config.providers[model.provider], providerName: model.provider };
}

test('footers report only confirmed tiers and are stripped from history', () => {
    const route = { id: 'terra', smartRole: 'final', serviceTier: 'flex', tokenLimit: 100 };
    const usage = { prompt_tokens: 9, completion_tokens: 2 };
    assert.match(formatUsageFooter(route, usage, {}, 'flex'), /final · terra \(flex\) · in 9/);
    assert.match(formatUsageFooter(route, usage, {}, 'default'), /final · terra \(default\) · in 9/);
    assert.match(formatUsageFooter(route, usage, {}), /final · terra · in 9/);
    assert.match(formatFreeUsageFooter(route, usage, { remaining: 100, retryAfter: 60 }, 'fast'), /terra \(fast\) · in 9/);
    assert.equal(stripUsageFooter('answer' + formatUsageFooter(route, usage, {}, 'flex')), 'answer');
    assert.equal(actualServiceTier('flex'), 'flex');
    assert.equal(actualServiceTier('unknown'), undefined);
    assert.equal(actualServiceTier({}), undefined);
});

test('service tier and max price reach the provider payload', () => {
    const config = validateConfig(configWith({
        serviceTier: 'flex',
        maxPrice: { prompt: 0.5, completion: 2.5 }
    }));
    const payload = upstreamPayload(routeOf(config), { messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(payload.model, 'openai/gpt-6.1-terra');
    assert.equal(payload.service_tier, 'flex');
    assert.deepEqual(payload.provider, { max_price: { prompt: 0.5, completion: 2.5 } });
});

test('a model without tier or price limits sends neither field', () => {
    const config = validateConfig(configWith({}));
    const payload = upstreamPayload(routeOf(config), { messages: [] });
    assert.equal(Object.hasOwn(payload, 'service_tier'), false);
    assert.equal(Object.hasOwn(payload, 'provider'), false);
});

test('fallback to standard is allowed only with flex', () => {
    assert.throws(() => validateConfig(configWith({ serviceTier: 'fast', fallbackToStandard: true })),
        error => error instanceof ConfigError && error.problems.some(item => item.includes('fallbackToStandard')));
    assert.throws(() => validateConfig(configWith({ fallbackToStandard: true })),
        error => error instanceof ConfigError && error.problems.some(item => item.includes('fallbackToStandard')));
});

test('unknown service tier and negative price are refused', () => {
    assert.throws(() => validateConfig(configWith({ serviceTier: 'turbo' })),
        error => error instanceof ConfigError && error.problems.some(item => item.includes('serviceTier')));
    assert.throws(() => validateConfig(configWith({ maxPrice: { prompt: -1 } })),
        error => error instanceof ConfigError && error.problems.some(item => item.includes('maxPrice.prompt')));
});
