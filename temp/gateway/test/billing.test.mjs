// SPDX-License-Identifier: UNLICENSED
/**
 * Prepaid balance and usage ledger: the store contract (memory and, when
 * TEST_BILLING_PG_HOST is set, PostgreSQL) and the gateway behaviour on top of it
 * (402 on an empty balance, charge on every outcome, signed user identity).
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createBilling, createMemoryStore, deriveTurnId, fromUnits, signUser, toolSnapshot, toUnits, verifyUser } from '../billing.mjs';
import { startGateway, readSse } from './helpers.mjs';

const ADMIN_KEY = 'admin-key-0123456789abcdef0123456789';

describe('money helpers', () => {
    test('decimal strings round-trip without floating point drift', () => {
        assert.equal(fromUnits(toUnits('0.1') + toUnits('0.2')), '0.30000000');
        assert.equal(fromUnits(toUnits('-12.5')), '-12.50000000');
        assert.equal(fromUnits(toUnits('0.000000019')), '0.00000001');
    });

    test('user signature is bound to the user and the key', () => {
        const sig = signUser(ADMIN_KEY, 'alice');
        assert.ok(verifyUser(ADMIN_KEY, 'alice', sig));
        assert.ok(!verifyUser(ADMIN_KEY, 'bob', sig));
        assert.ok(!verifyUser('another-key-another-key-123456', 'alice', sig));
        assert.ok(!verifyUser(ADMIN_KEY, 'alice', ''));
    });

    test('a turn id is stable across tool rounds and changes with the next user message', () => {
        const q1 = [{ role: 'user', content: 'fix it' }];
        const round2 = [...q1, { role: 'assistant', tool_calls: [{ id: 'c' }] }, { role: 'tool', content: 'ok' }];
        assert.equal(deriveTurnId('alice', q1), deriveTurnId('alice', round2));
        assert.notEqual(deriveTurnId('alice', q1), deriveTurnId('bob', q1));
        assert.notEqual(deriveTurnId('alice', q1), deriveTurnId('alice', [...round2, { role: 'user', content: 'again' }]));
    });

    test('a tool snapshot counts answered calls and their text size, not the text', () => {
        const messages = [
            { role: 'user', content: 'fix it' },
            { role: 'assistant', tool_calls: [
                { id: 'a', function: { name: 'getFileContent', arguments: '{"path":"secret"}' } },
                { id: 'b', function: { name: 'searchSymbols' } }
            ] },
            { role: 'tool', tool_call_id: 'b', content: 'none' },
            { role: 'tool', tool_call_id: 'a', content: [{ type: 'text', text: '12345' }] },
            { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'getFileContent' } }] },
            { role: 'tool', tool_call_id: 'missing', content: 'orphan' },
            { role: 'assistant', tool_calls: [{ id: 'pending', function: { name: 'getFileOutline' } }] }
        ];
        const rows = toolSnapshot(messages);
        const file = rows.find(row => row.name === 'getFileContent');
        assert.equal(file.calls, 1);
        assert.equal(file.resultChars, 5);
        assert.equal(rows.find(row => row.name === 'searchSymbols').resultChars, 4);
        assert.equal(rows.find(row => row.name === 'unknown').resultChars, 6);
        assert.equal(rows.some(row => row.name === 'getFileOutline'), false);
        assert.equal(JSON.stringify(rows).includes('secret'), false);
    });

    test('a chat tag from the IDE keeps equal first messages of different chats apart', () => {
        const q1 = [{ role: 'user', content: 'привет' }];
        const round2 = [...q1, { role: 'assistant', tool_calls: [{ id: 'c' }] }, { role: 'tool', content: 'ok' }];
        const a = deriveTurnId('alice', q1, 'medoed:session-a:req-1');
        const b = deriveTurnId('alice', q1, 'medoed:session-b:req-1');
        assert.notEqual(a, b);
        assert.equal(a, deriveTurnId('alice', round2, 'medoed:session-a:req-1'));
        assert.notEqual(a, deriveTurnId('bob', q1, 'medoed:session-a:req-1'));
        // A foreign `user` value is ignored: the text-based id is used.
        assert.equal(deriveTurnId('alice', q1, 'someone'), deriveTurnId('alice', q1));
    });
});

/** The same contract runs against every store implementation. */
function storeContract(name, makeStore) {
    describe(`ledger store: ${name}`, () => {
        let store;
        let billing;
        let user;
        let counter = 0;
        const attempt = (over = {}) => ({
            attemptId: `a-${name}-${Date.now()}-${++counter}`,
            turnId: 't1', userId: user, model: 'm1', provider: 'p', role: '', status: 'completed',
            promptTokens: 10, completionTokens: 5, cachedTokens: 0, costUsd: '0.25000000', costSource: 'tariff', usdRate: 85,
            ...over
        });

        before(async () => {
            store = await makeStore();
            billing = createBilling({ store, minBalanceUsd: 0 });
        });
        after(() => billing.close());
        const fresh = () => { user = `u-${name}-${++counter}-${Date.now()}`; };

        test('history lists only admin operations with the actor; idempotency key applies once', async () => {
            fresh();
            await billing.topUp({ userId: user, amountUsd: '2', note: 'first', actor: 'alice', idemKey: 'key-0000001-' + user });
            const again = await billing.topUp({ userId: user, amountUsd: '2', note: 'first', actor: 'alice', idemKey: 'key-0000001-' + user });
            assert.equal(again.duplicate, true);
            await billing.topUp({ userId: user, amountUsd: '-0.5', note: 'fix', actor: 'bob' });
            assert.equal((await billing.summary(user)).balance, '1.50000000');
            const rows = await billing.history({ userId: user });
            assert.deepEqual(rows.map(r => [r.kind, r.actor, r.note]), [['adjustment', 'bob', 'fix'], ['topup', 'alice', 'first']]);
            assert.equal((await billing.history({ userId: user, actor: 'alice' })).length, 1);
        });

        test('an empty account is blocked and cannot reserve', async () => {
            fresh();
            const reserved = await billing.reserve(user, 0.01);
            assert.equal(reserved.ok, false);
            assert.equal(reserved.reason, 'insufficient');
            assert.equal((await billing.summary(user)).blocked, true);
        });

        test('top-up unblocks; settle charges the exact amount and releases the reservation', async () => {
            fresh();
            await billing.topUp({ userId: user, amountUsd: '1.00', note: 'test', actor: 'admin' });
            const reserved = await billing.reserve(user, 0.5);
            assert.equal(reserved.ok, true);
            assert.equal((await billing.summary(user)).reserved, '0.50000000');
            await billing.settle({ ...attempt(), reservationId: reserved.reservationId });
            const summary = await billing.summary(user);
            assert.equal(summary.balance, '0.75000000');
            assert.equal(summary.reserved, '0.00000000');
            assert.equal(summary.spent, '0.25000000');
            assert.equal(summary.byModel[0].model, 'm1');
            assert.equal(summary.byModel[0].promptTokens, 10);
        });

        test('settling the same attempt twice charges once', async () => {
            fresh();
            await billing.topUp({ userId: user, amountUsd: '1' });
            const record = attempt();
            await billing.settle(record);
            await billing.settle(record);
            assert.equal((await billing.summary(user)).balance, '0.75000000');
        });

        test('failed, cancelled and disconnected attempts are charged too', async () => {
            fresh();
            await billing.topUp({ userId: user, amountUsd: '1' });
            for (const status of ['failed', 'cancelled', 'disconnected']) {
                await billing.settle(attempt({ status, costUsd: '0.10000000' }));
            }
            const summary = await billing.summary(user);
            assert.equal(summary.balance, '0.70000000');
            assert.equal(summary.byModel[0].attempts, 3);
        });

        test('summary groups calls into answers: one row per turn with its calls, sums equal the ledger', async () => {
            fresh();
            await billing.topUp({ userId: user, amountUsd: '5' });
            await billing.settle(attempt({ turnId: 'ta', costUsd: '0.10000000' }));
            await billing.settle(attempt({ turnId: 'ta', status: 'cancelled', costUsd: '0.20000000' }));
            await billing.settle(attempt({ turnId: 'tb', costUsd: '0.05000000' }));
            const summary = await billing.summary(user);
            assert.equal(summary.turns.length, 2);
            const a = summary.turns.find(t => t.turnId === 'ta');
            assert.equal(a.attempts, 2);
            assert.equal(a.cost, '0.30000000');
            assert.equal(a.promptTokens, 20);
            assert.deepEqual(a.calls.map(c => c.status).sort(), ['cancelled', 'completed']);
            const total = summary.turns.reduce((sum, t) => sum + Number(t.cost), 0);
            assert.equal(total.toFixed(8), summary.spent);
        });

        test('a charge may overdraw the balance; the account is then blocked until top-up', async () => {
            fresh();
            await billing.topUp({ userId: user, amountUsd: '0.10' });
            await billing.settle(attempt({ costUsd: '0.30000000' }));
            let summary = await billing.summary(user);
            assert.equal(summary.balance, '-0.20000000');
            assert.equal(summary.blocked, true);
            assert.equal((await billing.reserve(user, 0.01)).ok, false);
            await billing.topUp({ userId: user, amountUsd: '1' });
            summary = await billing.summary(user);
            assert.equal(summary.blocked, false);
            assert.equal((await billing.reserve(user, 0.01)).ok, true);
        });

        test('reservations stop a second parallel chat from overspending', async () => {
            fresh();
            await billing.topUp({ userId: user, amountUsd: '1' });
            const results = await Promise.all([billing.reserve(user, 1), billing.reserve(user, 1), billing.reserve(user, 1)]);
            assert.equal(results.filter(r => r.ok).length, 1);
        });

        test('a released reservation frees the balance', async () => {
            fresh();
            await billing.topUp({ userId: user, amountUsd: '1' });
            const first = await billing.reserve(user, 1);
            assert.equal((await billing.reserve(user, 1)).ok, false);
            await billing.release(first.reservationId);
            assert.equal((await billing.reserve(user, 1)).ok, true);
        });
    });
}

storeContract('memory', async () => createMemoryStore());

if (process.env.TEST_BILLING_PG_HOST) {
    storeContract('postgres', async () => {
        const { createPgStore } = await import('../ledger-pg.mjs');
        return createPgStore({
            host: process.env.TEST_BILLING_PG_HOST,
            port: Number(process.env.TEST_BILLING_PG_PORT ?? 5432),
            user: process.env.TEST_BILLING_PG_USER ?? 'medoed',
            database: process.env.TEST_BILLING_PG_DATABASE ?? 'medoed_billing_test',
            password: process.env.TEST_BILLING_PG_PASSWORD ?? ''
        });
    });
}

if (process.env.TEST_BILLING_PG_HOST) {
    test('postgres ledger rejects UPDATE and DELETE', async () => {
        const { createPgStore } = await import('../ledger-pg.mjs');
        const store = await createPgStore({
            host: process.env.TEST_BILLING_PG_HOST,
            port: Number(process.env.TEST_BILLING_PG_PORT ?? 5432),
            user: process.env.TEST_BILLING_PG_USER ?? 'medoed',
            database: process.env.TEST_BILLING_PG_DATABASE ?? 'medoed_billing_test',
            password: process.env.TEST_BILLING_PG_PASSWORD ?? ''
        });
        try {
            const user = `immut-${Date.now()}`;
            await store.topUp({ userId: user, amountUnits: 100000000n, note: 'n', actor: 'a' });
            await assert.rejects(store.pool.query('UPDATE ledger_entries SET amount = 0 WHERE user_id = $1', [user]), /append-only/);
            await assert.rejects(store.pool.query('DELETE FROM ledger_entries WHERE user_id = $1', [user]), /append-only/);
            await assert.rejects(store.pool.query('TRUNCATE ledger_entries'), /append-only/);
        } finally {
            await store.close();
        }
    });
}

function startProvider() {
    const state = { requests: [] };
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
            if (req.url.includes('/foundationModels/')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ predictions: [{ label: 'chat', confidence: 0.9 }] }));
                return;
            }
            state.requests.push(body);
            const frame = delta => `data: ${JSON.stringify({ id: 'p', object: 'chat.completion.chunk', choices: [{ index: 0, delta }] })}\n\n`;
            const usageFrame = `data: ${JSON.stringify({ id: 'p', choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })}\n\n`;
            if (body.model === 'up/broken') {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { message: 'overloaded' } }));
                return;
            }
            if (body.model === 'up/long') {
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                const timer = setInterval(() => res.write(frame({ content: 'xxxxxxxx' })), 20);
                res.on('close', () => clearInterval(timer));
                return;
            }
            if (body.model === 'up/flaky') {
                const count = state.requests.filter(r => r.model === 'up/flaky').length;
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                if (count === 1) {
                    res.end(`data: ${JSON.stringify({ error: { message: 'transient' } })}\n\n`);
                } else {
                    res.write(frame({ role: 'assistant', content: 'recovered' }));
                    res.write(`data: ${JSON.stringify({ id: 'p', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
                    res.write(usageFrame);
                    res.end('data: [DONE]\n\n');
                }
                return;
            }
            if (body.stream) {
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                res.write(frame({ role: 'assistant', content: 'real ' }));
                res.write(frame({ content: 'reply' }));
                res.write(`data: ${JSON.stringify({ id: 'p', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
                res.write(usageFrame);
                res.end('data: [DONE]\n\n');
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                id: 'p',
                object: 'chat.completion',
                choices: [{ index: 0, message: { role: 'assistant', content: 'real reply' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
            }));
        });
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
        port: server.address().port,
        state,
        stop: () => { server.closeAllConnections(); server.close(); }
    })));
}

describe('gateway billing', () => {
    let provider;
    let gateway;
    let directory;
    let counter = 0;

    const api = (method, route, body) => fetch(`${gateway.url}${route}`, {
        method,
        headers: { authorization: `Bearer ${ADMIN_KEY}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    const account = async user => (await api('GET', `/admin/billing/accounts/${user}`)).json();
    const topUp = (user, amountUsd) => api('POST', '/admin/billing/topup', { userId: user, amountUsd, actor: 'test', note: 'test top-up' });
    const chat = (user, model, extra = {}, sign = true, signal) => fetch(`${gateway.url}/v1/chat/completions`, {
        method: 'POST',
        signal,
        headers: {
            'content-type': 'application/json',
            ...(sign ? { 'x-medoed-user': user, 'x-medoed-user-sig': signUser(ADMIN_KEY, user) } : {})
        },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: `hi ${user}` }], ...extra })
    });
    const newUser = () => `user${++counter}`;

    before(async () => {
        provider = await startProvider();
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-billing-'));
        gateway = await startGateway({
            GATEWAY_ADMIN_KEY: ADMIN_KEY,
            GATEWAY_CONFIG_FILE: path.join(directory, 'config.json'),
            GATEWAY_ALLOW_INSECURE_UPSTREAM: '1',
            FAKE_PROVIDER_API_KEY: 'fake-provider-key-0123456789',
            BILLING_STORE: 'memory'
        });
        const base = `http://127.0.0.1:${provider.port}/v1`;
        const price = { costIn: 1, costOut: 2, costCache: 1, costCurrency: 'USD' };
        const saved = await api('PUT', '/admin/config', {
            providers: { fake: { baseUrl: base, keyEnv: 'FAKE_PROVIDER_API_KEY' } },
            models: ['ok', 'broken', 'long', 'flaky'].map(name => ({ id: name, provider: 'fake', upstream: `up/${name}`, ...price })),
            billing: { usdToRubRate: 100, showUsageFooter: true }
        });
        assert.equal(saved.status, 200);
    });
    after(() => {
        gateway.stop();
        provider.stop();
        fs.rmSync(directory, { recursive: true, force: true });
    });

    test('top-up needs actor and comment, is limited, and shows in history', async () => {
        const user = newUser();
        const post = body => api('POST', '/admin/billing/topup', { userId: user, amountUsd: '1', ...body });
        assert.equal((await post({ note: 'x' })).status, 400);
        assert.equal((await post({ actor: 'admin' })).status, 400);
        assert.equal((await post({ actor: 'admin', note: 'x', amountUsd: '999999' })).status, 400);
        const ok = await post({ actor: 'admin', note: 'paid invoice 7', idempotencyKey: 'idem-' + user });
        assert.equal(ok.status, 200);
        assert.equal((await post({ actor: 'admin', note: 'paid invoice 7', idempotencyKey: 'idem-' + user })).status, 200);
        const history = await (await api('GET', `/admin/billing/history?userId=${user}`)).json();
        assert.equal(history.entries.length, 1);
        assert.equal(history.entries[0].actor, 'admin');
        assert.equal((await account(user)).balance, '1.00000000');
    });

    test('a classifier call of an auto request is billed in the same turn as the answer', async () => {
        const current = (await (await api('GET', '/admin/config')).json()).config;
        const origin = new URL(current.providers.fake.baseUrl).origin;
        const saved = await api('PUT', '/admin/config', {
            ...current,
            providers: { ...current.providers, fake: { ...current.providers.fake, clsUrl: `${origin}/foundationModels/v1/textClassification` } },
            classifier: { provider: 'fake', upstream: 'cls://f/direct', labels: { chat: 'ok' }, minConfidence: 0.5, costIn: 4, costCurrency: 'USD' }
        });
        assert.equal(saved.status, 200, await saved.clone().text());
        const user = newUser();
        await topUp(user, '5');
        const answer = await chat(user, 'auto', { messages: [{ role: 'user', content: 'x'.repeat(4000) }] });
        assert.equal(answer.status, 200);
        const summary = await account(user);
        const byModel = Object.fromEntries(summary.byModel.map(row => [row.model, row]));
        assert.equal(byModel.classifier.attempts, 1);
        assert.equal(byModel.classifier.promptTokens, 1000);
        assert.equal(summary.spent, '4.00700000');
        const restored = await api('PUT', '/admin/config', current);
        assert.equal(restored.status, 200);
    });

    test('a request without a signed user is refused and never reaches the provider', async () => {
        const before = provider.state.requests.length;
        const unsigned = await chat('mallory', 'ok', {}, false);
        assert.equal(unsigned.status, 401);
        const forged = await fetch(`${gateway.url}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-medoed-user': 'alice', 'x-medoed-user-sig': 'deadbeef' },
            body: JSON.stringify({ model: 'ok', messages: [{ role: 'user', content: 'x' }] })
        });
        assert.equal(forged.status, 401);
        assert.equal(provider.state.requests.length, before);
    });

    test('an empty balance answers 402 and the provider is not called', async () => {
        const user = newUser();
        const before = provider.state.requests.length;
        const answer = await chat(user, 'ok');
        assert.equal(answer.status, 402);
        const error = (await answer.json()).error;
        assert.equal(error.code, 'insufficient_balance');
        assert.match(error.message, /Недостаточно средств на балансе/);
        assert.match(error.message, /\/finance/);
        assert.match(error.message, /бесплатную модель Free/);
        assert.equal(provider.state.requests.length, before);
    });

    test('non-streaming reply is charged by tariff and matches the footer', async () => {
        const user = newUser();
        await topUp(user, '5');
        const answer = await chat(user, 'ok');
        assert.equal(answer.status, 200);
        const text = (await answer.json()).choices[0].message.content;
        assert.match(text, /in 3 · out 2 · \$0\.007\*/);
        const summary = await account(user);
        assert.equal(summary.spent, '0.00700000');
        assert.equal(summary.balance, '4.99300000');
        assert.equal(summary.reserved, '0.00000000');
        assert.deepEqual(summary.byModel.map(row => [row.model, row.attempts, row.promptTokens, row.completionTokens]), [['ok', 1, 3, 2]]);
    });

    test('streaming reply is charged once, after the answer is complete', async () => {
        const user = newUser();
        await topUp(user, '5');
        const events = await readSse(await chat(user, 'ok', { stream: true }));
        assert.equal(events.at(-1), '[DONE]');
        await delay(100);
        const summary = await account(user);
        assert.equal(summary.spent, '0.00700000');
        assert.equal(summary.byModel[0].attempts, 1);
    });

    test('a provider HTTP error costs nothing and releases the reservation', async () => {
        const user = newUser();
        await topUp(user, '5');
        const answer = await chat(user, 'broken');
        assert.equal(answer.status, 502);
        const summary = await account(user);
        assert.equal(summary.spent, '0.00000000');
        assert.equal(summary.reserved, '0.00000000');
        assert.equal((await chat(user, 'ok')).status, 200);
    });

    test('a cancelled stream is still charged (estimated from what was generated)', async () => {
        const user = newUser();
        await topUp(user, '5');
        const controller = new AbortController();
        const answer = await chat(user, 'long', { stream: true }, true, controller.signal);
        const reader = answer.body.getReader();
        await reader.read();
        await delay(150);
        controller.abort();
        await delay(300);
        const summary = await account(user);
        assert.ok(Number(summary.spent) > 0, `spent ${summary.spent}`);
        assert.equal(summary.reserved, '0.00000000');
        assert.equal(summary.byModel[0].model, 'long');
        const recent = summary.recent[0];
        assert.equal(recent.kind, 'usage');
    });

    test('a retry after a provider error is its own attempt; both belong to one turn', async () => {
        const user = newUser();
        await topUp(user, '5');
        const events = await readSse(await chat(user, 'flaky', { stream: true }));
        assert.equal(events.at(-1), '[DONE]');
        await delay(100);
        const summary = await account(user);
        assert.equal(summary.byModel[0].attempts, 2);
        assert.equal(summary.spent, '0.00700000');
    });

    test('spending the balance blocks further chat until a top-up', async () => {
        const user = newUser();
        await topUp(user, '0.005');
        assert.equal((await chat(user, 'ok')).status, 200);
        assert.equal((await account(user)).blocked, true);
        assert.equal((await chat(user, 'ok')).status, 402);
        await topUp(user, '1');
        assert.equal((await chat(user, 'ok')).status, 200);
    });

    test('top-up input is validated', async () => {
        assert.equal((await topUp('', '5')).status, 400);
        assert.equal((await topUp('alice', 'abc')).status, 400);
        assert.equal((await topUp('alice', '0')).status, 400);
        assert.equal((await api('GET', '/admin/billing/accounts/bad%20user')).status, 400);
    });
});
