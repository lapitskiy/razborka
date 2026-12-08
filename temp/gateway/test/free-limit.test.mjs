// SPDX-License-Identifier: UNLICENSED
/**
 * Per-user, per-model token window of the free model: the limit, the busy lease
 * that keeps one user from running two free requests at once, and the reset once
 * the window has run its configured hours. Runs against the in-memory store with a fake clock.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBilling, createMemoryStore } from '../billing.mjs';
import { formatFreeUsageFooter, stripUsageFooter } from '../upstream.mjs';

const HOUR = 3600000;

function setup() {
    let clock = Date.UTC(2026, 0, 1);
    const store = createMemoryStore(() => clock);
    const billing = createBilling({ store, minBalanceUsd: 0 });
    let counter = 0;
    const reserve = (userId, model, tokenLimit = 1000, resetHours = 24) =>
        billing.store.reserveFree({ userId, model, tokenLimit, resetHours, leaseMs: HOUR });
    const settle = (userId, model, reservationId, promptTokens, completionTokens, cachedTokens = 0) => billing.settle({
        attemptId: `free-${++counter}`, turnId: 't', userId, model, provider: 'p', role: '', status: 'completed',
        promptTokens, completionTokens, cachedTokens, costUsd: '0.00000000', costSource: 'none', usdRate: 0,
        freeReservationId: reservationId
    });
    return {
        reserve,
        settle,
        advance: ms => { clock += ms; },
        userId: `free-user-${Date.now()}-${++counter}`
    };
}

test('a free request is admitted while the window has tokens left', async () => {
    const t = setup();
    const first = await t.reserve(t.userId, 'free-m');
    assert.equal(first.ok, true);
    assert.equal(first.remaining, 1000);
});

test('a second request for the same user and model waits for the running one', async () => {
    const t = setup();
    const first = await t.reserve(t.userId, 'free-m');
    const second = await t.reserve(t.userId, 'free-m');
    assert.equal(second.ok, false);
    assert.equal(second.reason, 'busy');
    assert.ok(second.retryAfter >= 1);
    assert.equal(first.ok, true);
});

test('settled tokens count against the limit and the next request is refused', async () => {
    const t = setup();
    const first = await t.reserve(t.userId, 'free-m');
    await t.settle(t.userId, 'free-m', first.reservationId, 600, 400);
    const next = await t.reserve(t.userId, 'free-m');
    assert.equal(next.ok, false);
    assert.equal(next.reason, 'limit');
    assert.equal(next.retryAfter, 24 * 3600);
});

test('cached input does not consume the configured limit', async () => {
    const t = setup();
    const first = await t.reserve(t.userId, 'free-m');
    await t.settle(t.userId, 'free-m', first.reservationId, 900, 50, 800);
    const next = await t.reserve(t.userId, 'free-m');
    assert.equal(next.remaining, 850);
    assert.equal(next.retryAfter, 24 * 3600);
});

test('free footer uses configured limit and excludes cache from spent tokens', () => {
    const footer = formatFreeUsageFooter({ id: 'free-model', tokenLimit: 5000 },
        { prompt_tokens: 900, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 800 } },
        { remaining: 4000, retryAfter: 3600 });
    assert.match(footer, /free · remaining 3850 · limit 5000 · reset 3600/);
    assert.equal(stripUsageFooter(`answer${footer}`), 'answer');
});

test('the window resets after the configured hours, without any scheduler', async () => {
    const t = setup();
    const first = await t.reserve(t.userId, 'free-m', 1000, 6);
    await t.settle(t.userId, 'free-m', first.reservationId, 1000, 0);
    assert.equal((await t.reserve(t.userId, 'free-m', 1000, 6)).reason, 'limit');
    t.advance(5 * HOUR);
    assert.equal((await t.reserve(t.userId, 'free-m', 1000, 6)).reason, 'limit');
    t.advance(HOUR);
    const after = await t.reserve(t.userId, 'free-m', 1000, 6);
    assert.equal(after.ok, true);
    assert.equal(after.remaining, 1000);
});

test('each model has its own window for the same user', async () => {
    const t = setup();
    const first = await t.reserve(t.userId, 'free-a');
    await t.settle(t.userId, 'free-a', first.reservationId, 1000, 0);
    assert.equal((await t.reserve(t.userId, 'free-a')).reason, 'limit');
    assert.equal((await t.reserve(t.userId, 'free-b')).ok, true);
});

test('two users have independent windows on the same model', async () => {
    const t = setup();
    const other = `${t.userId}-other`;
    const first = await t.reserve(t.userId, 'free-m');
    await t.settle(t.userId, 'free-m', first.reservationId, 1000, 0);
    assert.equal((await t.reserve(t.userId, 'free-m')).reason, 'limit');
    assert.equal((await t.reserve(other, 'free-m')).ok, true);
});
