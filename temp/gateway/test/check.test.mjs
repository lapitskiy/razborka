// SPDX-License-Identifier: UNLICENSED
/**
 * Contracts of the admin "check everything" run: what it reports for a working
 * route and for every kind of failure, and that no key or prompt ever leaves.
 * The unit part injects `fetch`; the integration part drives a real gateway
 * process against a fake provider.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { checkAll } from '../check.mjs';
import { validateConfig } from '../config.mjs';
import { startGateway } from './helpers.mjs';

const KEY = 'unit-test-key-0123456789';
const ENV = { FAKE_API_KEY: KEY };
const CLS_URL = 'https://cls.example.test/foundationModels/v1/textClassification';

const json = (status, payload, headers = {}) =>
    new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const networkError = (code, message = code) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(message), { code }) });

const registry = (overrides = {}) => validateConfig({
    providers: {
        p: { baseUrl: 'https://api.example.test/v1', keyEnv: 'FAKE_API_KEY', authScheme: 'Api-Key', clsUrl: CLS_URL },
        nokey: { baseUrl: 'https://nokey.example.test/v1', keyEnv: 'ABSENT_API_KEY' },
        gone: { baseUrl: 'https://gone.example.test/v1', keyEnv: 'FAKE_API_KEY' }
    },
    models: [
        { id: 'ok', provider: 'p', upstream: 'up/ok' },
        { id: 'denied', provider: 'p', upstream: 'up/denied' },
        { id: 'limited', provider: 'p', upstream: 'up/limited' },
        { id: 'broken', provider: 'p', upstream: 'up/broken' },
        { id: 'empty', provider: 'p', upstream: 'up/empty' },
        { id: 'slow', provider: 'p', upstream: 'up/slow' },
        { id: 'missing-key', provider: 'nokey', upstream: 'up/ok' },
        { id: 'offline', provider: 'gone', upstream: 'up/ok' }
    ],
    classifier: { provider: 'p', upstream: 'cls://folder/model/latest', labels: { code: 'ok' }, minConfidence: 0.5 },
    ...overrides
}, { allowInsecure: false });

function fakeProviders() {
    const calls = [];
    const fetchImpl = (url, init) => {
        const target = new URL(url);
        calls.push({ url: String(url), method: init.method, headers: init.headers, body: init.body, redirect: init.redirect });
        if (target.host === 'gone.example.test') {
            throw networkError('ENOTFOUND');
        }
        if (init.method === 'GET') {
            return Promise.resolve(new Response('', { status: 404 }));
        }
        const body = JSON.parse(init.body);
        if (target.host === 'cls.example.test') {
            return Promise.resolve(json(200, { predictions: [{ label: 'chat', confidence: 0.1 }, { label: 'code', confidence: 0.9 }] }));
        }
        switch (body.model) {
            case 'up/ok':
                return Promise.resolve(json(200, { choices: [{ index: 0, message: { role: 'assistant', content: 'pong' } }] }));
            case 'up/denied':
                return Promise.resolve(json(401, { error: { message: `Incorrect API key provided: ${KEY}` } }));
            case 'up/limited':
                return Promise.resolve(json(429, { error: { message: 'slow down' } }));
            case 'up/broken':
                return Promise.resolve(json(500, { error: 'Internal Server Error' }, { 'x-request-id': 'req-123' }));
            case 'up/empty':
                return Promise.resolve(json(200, { id: 'x' }));
            default:
                return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
        }
    };
    return { calls, fetchImpl };
}

const find = (result, scope, name, role) => result.items.find(item => item.scope === scope && item.name === name && (role === undefined || item.role === role));

describe('checkAll', () => {
    test('reports every provider host, model and the classifier with the reason for each failure', async () => {
        const { calls, fetchImpl } = fakeProviders();
        const result = await checkAll({ config: registry(), env: ENV, fetchImpl, timeoutMs: 150 });

        assert.equal(result.ok, false);
        assert.equal(result.total, result.items.length);
        assert.equal(result.passed + result.failed, result.total);

        const api = find(result, 'provider', 'p', 'api');
        assert.deepEqual([api.ok, api.code, api.status, api.keyPresent, api.endpoint], [true, 'ok', 404, true, 'https://api.example.test']);
        assert.equal(find(result, 'provider', 'p', 'classification').endpoint, 'https://cls.example.test');
        const nokey = find(result, 'provider', 'nokey');
        assert.deepEqual([nokey.ok, nokey.code, nokey.keyPresent, nokey.reachable], [false, 'key_missing', false, true]);
        const gone = find(result, 'provider', 'gone');
        assert.deepEqual([gone.ok, gone.code, gone.reachable], [false, 'dns', false]);

        const ok = find(result, 'model', 'ok');
        assert.deepEqual([ok.ok, ok.code, ok.status, ok.endpoint], [true, 'ok', 200, 'https://api.example.test/v1/chat/completions']);
        assert.equal(typeof ok.ms, 'number');

        const denied = find(result, 'model', 'denied');
        assert.deepEqual([denied.ok, denied.code, denied.status], [false, 'auth', 401]);
        assert.match(denied.detail, /\[redacted\]/);

        assert.deepEqual([find(result, 'model', 'limited').code, find(result, 'model', 'limited').status], ['rate_limited', 429]);

        const broken = find(result, 'model', 'broken');
        assert.deepEqual([broken.code, broken.status, broken.requestId], ['server_error', 500, 'req-123']);
        assert.match(broken.detail, /Internal Server Error/);

        assert.equal(find(result, 'model', 'empty').code, 'bad_response');
        assert.deepEqual([find(result, 'model', 'slow').code, find(result, 'model', 'slow').status], ['timeout', null]);

        const missing = find(result, 'model', 'missing-key');
        assert.deepEqual([missing.code, missing.status, missing.ms], ['key_missing', null, 0]);
        assert.equal(find(result, 'model', 'offline').code, 'host_unreachable');

        const classifier = find(result, 'classifier', 'classifier');
        assert.deepEqual([classifier.ok, classifier.status, classifier.endpoint, classifier.transport], [true, 200, CLS_URL, 'yandex-cls']);
        assert.match(classifier.message, /top "code" 0\.90/);

        assert.ok(!JSON.stringify(result).includes(KEY), 'the key must not appear anywhere in the result');
        assert.ok(!calls.some(call => call.method === 'POST' && /nokey|gone/.test(call.url)), 'nothing is sent where the key or the host is missing');
    });

    test('the host probe sends no credentials and real requests never follow redirects', async () => {
        const { calls, fetchImpl } = fakeProviders();
        await checkAll({ config: registry(), env: ENV, fetchImpl, timeoutMs: 150 });
        const probes = calls.filter(call => call.method === 'GET');
        assert.ok(probes.length >= 3);
        for (const probe of probes) {
            assert.deepEqual(probe.headers, {});
        }
        const real = calls.filter(call => call.method === 'POST');
        assert.ok(real.length >= 6);
        for (const call of real) {
            assert.equal(call.redirect, 'error');
            assert.equal(call.headers.Authorization, `Api-Key ${KEY}`);
        }
    });

    test('the classifier request carries the URI and the sample text', async () => {
        const { calls, fetchImpl } = fakeProviders();
        await checkAll({ config: registry(), env: ENV, fetchImpl, timeoutMs: 150, sample: 'write a sorting function' });
        const request = calls.find(call => call.url === CLS_URL);
        assert.deepEqual(JSON.parse(request.body), { modelUri: 'cls://folder/model/latest', text: 'write a sorting function' });
    });

    test('the check asks a model with the reasoning effort saved for it, and only that model', async () => {
        const { calls, fetchImpl } = fakeProviders();
        const config = validateConfig({
            providers: { p: { baseUrl: 'https://api.example.test/v1', keyEnv: 'FAKE_API_KEY' } },
            models: [
                { id: 'quiet', provider: 'p', upstream: 'up/ok', reasoningEffort: 'none' },
                { id: 'plain', provider: 'p', upstream: 'up/ok' }
            ]
        });
        const result = await checkAll({ config, env: ENV, fetchImpl, timeoutMs: 150 });
        assert.equal(find(result, 'model', 'quiet').ok, true);
        const bodies = calls.filter(call => call.method === 'POST').map(call => JSON.parse(call.body));
        assert.equal(bodies.length, 2);
        assert.equal(bodies.filter(body => body.reasoning_effort === 'none').length, 1);
        assert.equal(bodies.filter(body => !Object.hasOwn(body, 'reasoning_effort')).length, 1);
    });

    test('network failures get stable codes', async () => {
        const failures = { 'tls.example.test': ['CERT_HAS_EXPIRED', 'certificate has expired'], 'refused.example.test': ['ECONNREFUSED'], 'reset.example.test': ['ECONNRESET'], 'route.example.test': ['EHOSTUNREACH'] };
        const providers = Object.fromEntries(Object.keys(failures).map(host => [host.split('.')[0], { baseUrl: `https://${host}/v1`, keyEnv: 'FAKE_API_KEY' }]));
        const config = validateConfig({ providers, models: [] });
        const fetchImpl = url => {
            const [code, message] = failures[new URL(url).host];
            throw networkError(code, message);
        };
        const result = await checkAll({ config, env: ENV, fetchImpl });
        assert.deepEqual(result.items.map(item => item.code), ['tls', 'refused', 'reset', 'unreachable']);
        assert.match(result.items[0].detail, /certificate has expired/);
        assert.ok(result.items.every(item => item.ok === false && item.status === null));
    });

    test('a redirect from the host still counts as an answer', async () => {
        const config = validateConfig({ providers: { r: { baseUrl: 'https://redirect.example.test/v1', keyEnv: 'FAKE_API_KEY' } }, models: [] });
        const redirected = await checkAll({ config, env: ENV, fetchImpl: () => Promise.resolve(new Response('', { status: 302, headers: { Location: 'https://elsewhere.test/' } })) });
        assert.deepEqual([redirected.items[0].ok, redirected.items[0].status], [true, 302]);
        const refused = await checkAll({ config, env: ENV, fetchImpl: () => { throw Object.assign(new TypeError('fetch failed'), { cause: new Error('unexpected redirect') }); } });
        assert.deepEqual([refused.items[0].ok, refused.items[0].code], [true, 'ok']);
    });

    test('requests after the overall deadline are not sent', async () => {
        const { calls, fetchImpl } = fakeProviders();
        const result = await checkAll({ config: registry(), env: ENV, fetchImpl, timeoutMs: 150, deadlineMs: 0 });
        assert.equal(find(result, 'model', 'ok').code, 'not_run');
        assert.equal(find(result, 'classifier', 'classifier').code, 'not_run');
        assert.ok(!calls.some(call => call.method === 'POST'));
    });

    test('an empty registry has nothing to check and is not reported as healthy', async () => {
        const result = await checkAll({ config: validateConfig({}), env: ENV, fetchImpl: () => assert.fail('no request expected') });
        assert.deepEqual([result.total, result.ok, result.items], [0, false, []]);
    });

    test('the older classifier form is checked once, as the registered model it is', async () => {
        const { fetchImpl } = fakeProviders();
        const config = validateConfig({
            providers: { p: { baseUrl: 'https://api.example.test/v1', keyEnv: 'FAKE_API_KEY', authScheme: 'Api-Key', clsUrl: CLS_URL } },
            models: [{ id: 'ok', provider: 'p', upstream: 'up/ok' }, { id: 'router', provider: 'p', upstream: 'cls://folder/model/latest' }],
            classifier: { model: 'router', labels: { code: 'ok' } }
        });
        const result = await checkAll({ config, env: ENV, fetchImpl, timeoutMs: 150 });
        assert.equal(result.items.filter(item => item.scope === 'classifier').length, 0);
        assert.deepEqual([find(result, 'model', 'router').ok, find(result, 'model', 'router').transport], [true, 'yandex-cls']);
    });

    test('a classifier with no mapped labels works but says that auto cannot route', async () => {
        const { fetchImpl } = fakeProviders();
        const config = registry({ classifier: { provider: 'p', upstream: 'cls://folder/model/latest', labels: {} } });
        const classifier = find(await checkAll({ config, env: ENV, fetchImpl, timeoutMs: 150 }), 'classifier', 'classifier');
        assert.equal(classifier.ok, true);
        assert.match(classifier.message, /cannot route/);
    });

    describe('prompt-based classifier', () => {
        const promptProvider = { baseUrl: 'https://api.example.test/v1', keyEnv: 'FAKE_API_KEY', authScheme: 'Api-Key' };
        const answering = calls => (url, init) => {
            calls.push({ url: String(url), method: init.method, body: init.body });
            if (init.method === 'GET') {
                return Promise.resolve(new Response('', { status: 404 }));
            }
            return Promise.resolve(String(url).endsWith('/chat/completions')
                ? json(200, { choices: [{ index: 0, message: { role: 'assistant', content: 'pong' } }] })
                : json(200, { predictions: [{ label: 'code', confidence: 0.9 }] }));
        };
        const postedTo = (calls, suffix) => calls.find(call => call.method === 'POST' && call.url.endsWith(suffix));

        test('is checked at the few-shot endpoint with the task and the labels', async () => {
            const calls = [];
            const config = validateConfig({
                providers: { p: promptProvider },
                models: [{ id: 'ok', provider: 'p', upstream: 'up/ok' }],
                classifier: { provider: 'p', upstream: 'cls://folder/model/latest', taskDescription: 'Decide: code or chat', labels: { code: 'ok' } }
            });
            const result = await checkAll({ config, env: ENV, fetchImpl: answering(calls), timeoutMs: 150, sample: 'hello' });
            const classifier = find(result, 'classifier', 'classifier');
            assert.deepEqual([classifier.ok, classifier.endpoint], [true, 'https://api.example.test/foundationModels/v1/fewShotTextClassification']);
            assert.deepEqual(JSON.parse(postedTo(calls, '/fewShotTextClassification').body), {
                modelUri: 'cls://folder/model/latest', text: 'hello', taskDescription: 'Decide: code or chat', labels: ['code']
            });
            assert.equal(postedTo(calls, '/textClassification'), undefined);
        });

        test('the older registered cls:// model is checked the same way', async () => {
            const calls = [];
            const config = validateConfig({
                providers: { p: promptProvider },
                models: [{ id: 'ok', provider: 'p', upstream: 'up/ok' }, { id: 'router', provider: 'p', upstream: 'cls://folder/model/latest' }],
                classifier: { model: 'router', taskDescription: 'Decide', labels: { code: 'ok' } }
            });
            const result = await checkAll({ config, env: ENV, fetchImpl: answering(calls), timeoutMs: 150 });
            assert.match(find(result, 'model', 'router').endpoint, /\/fewShotTextClassification$/);
            assert.deepEqual(JSON.parse(postedTo(calls, '/fewShotTextClassification').body).labels, ['code']);
            assert.equal(find(result, 'model', 'ok').endpoint, 'https://api.example.test/v1/chat/completions');
        });

        test('without labels it is reported as misconfigured and nothing is sent to it', async () => {
            const calls = [];
            const config = validateConfig({
                providers: { p: promptProvider },
                models: [],
                classifier: { provider: 'p', upstream: 'cls://folder/model/latest', taskDescription: 'Decide', labels: {} }
            });
            const classifier = find(await checkAll({ config, env: ENV, fetchImpl: answering(calls), timeoutMs: 150 }), 'classifier', 'classifier');
            assert.deepEqual([classifier.ok, classifier.code, classifier.status], [false, 'misconfigured', null]);
            assert.match(classifier.message, /at least one label/);
            assert.equal(calls.some(call => call.method === 'POST'), false);
        });

        test('a provider Classification URL of the same mode or a custom one overrides the derived endpoint', async () => {
            const few = 'https://cls.example.test/foundationModels/v1/fewShotTextClassification';
            for (const clsUrl of [few, 'https://cls.example.test/custom/classify']) {
                const calls = [];
                const config = validateConfig({
                    providers: { p: { ...promptProvider, clsUrl } },
                    models: [{ id: 'ok', provider: 'p', upstream: 'up/ok' }],
                    classifier: { provider: 'p', upstream: 'cls://folder/model/latest', taskDescription: 'Decide', labels: { code: 'ok' } }
                });
                const result = await checkAll({ config, env: ENV, fetchImpl: answering(calls), timeoutMs: 150 });
                const classifier = find(result, 'classifier', 'classifier');
                assert.deepEqual([classifier.ok, classifier.endpoint], [true, clsUrl]);
            }
        });

        test('a Classification URL of the other mode is reported as misconfigured and nothing is sent to it', async () => {
            const few = 'https://cls.example.test/foundationModels/v1/fewShotTextClassification';
            const cases = [
                [CLS_URL, 'Decide', /Task description is set/],
                [few, undefined, /Task description is empty/]
            ];
            for (const [clsUrl, taskDescription, reason] of cases) {
                const calls = [];
                const config = validateConfig({
                    providers: { p: { ...promptProvider, clsUrl } },
                    models: [{ id: 'ok', provider: 'p', upstream: 'up/ok' }],
                    classifier: { provider: 'p', upstream: 'cls://folder/model/latest', ...(taskDescription ? { taskDescription } : {}), labels: { code: 'ok' } }
                });
                const result = await checkAll({ config, env: ENV, fetchImpl: answering(calls), timeoutMs: 150 });
                const classifier = find(result, 'classifier', 'classifier');
                assert.deepEqual([classifier.ok, classifier.code, classifier.status], [false, 'misconfigured', null]);
                assert.match(classifier.message, reason);
                assert.equal(calls.some(call => call.method === 'POST' && call.url.includes('Classification')), false);
                assert.equal(find(result, 'model', 'ok').ok, true, 'the other rows are still checked');
            }
        });
    });
});

describe('POST /admin/check on a real gateway', () => {
    const ADMIN_KEY = 'admin-key-0123456789abcdef0123456789';
    const PROVIDER_KEY = 'fake-provider-key-0123456789';
    let server;
    let gateway;
    let directory;
    const seen = [];

    const admin = (method, route, body, key = ADMIN_KEY) => fetch(`${gateway.url}${route}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body)
    });

    before(async () => {
        server = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', chunk => chunks.push(chunk));
            req.on('end', async () => {
                const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
                seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body });
                const reply = (status, payload) => {
                    res.writeHead(status, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(payload));
                };
                if (req.method === 'GET') {
                    reply(404, {});
                } else if (req.url === '/foundationModels/v1/textClassification') {
                    reply(200, { predictions: [{ label: 'code', confidence: 0.9 }] });
                } else if (body.model === 'up/broken') {
                    reply(500, { error: { message: 'Internal Server Error', grpcCode: 13 } });
                } else {
                    await delay(150);
                    reply(200, { choices: [{ index: 0, message: { role: 'assistant', content: 'pong' } }] });
                }
            });
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-check-'));
        gateway = await startGateway({
            GATEWAY_ADMIN_KEY: ADMIN_KEY,
            GATEWAY_CONFIG_FILE: path.join(directory, 'config.json'),
            GATEWAY_ALLOW_INSECURE_UPSTREAM: '1',
            GATEWAY_UPSTREAM_TIMEOUT_MS: '2000',
            FAKE_PROVIDER_API_KEY: PROVIDER_KEY
        });
        const base = `http://127.0.0.1:${server.address().port}/v1`;
        const saved = await admin('PUT', '/admin/config', {
            providers: { y: { baseUrl: base, keyEnv: 'FAKE_PROVIDER_API_KEY', authScheme: 'Api-Key' } },
            models: [
                { id: 'good', provider: 'y', upstream: 'up/ok' },
                { id: 'bad', provider: 'y', upstream: 'up/broken' }
            ],
            classifier: { provider: 'y', upstream: 'cls://f/direct', labels: { code: 'good' }, minConfidence: 0.5 }
        });
        assert.equal(saved.status, 200);
    });
    after(() => {
        gateway.stop();
        server.closeAllConnections();
        server.close();
        fs.rmSync(directory, { recursive: true, force: true });
    });

    test('needs the admin key', async () => {
        assert.equal((await admin('POST', '/admin/check', {}, '')).status, 401);
        assert.equal((await admin('POST', '/admin/check', {}, 'wrong-admin-key-1111')).status, 401);
    });

    test('reports status, endpoint and the provider answer of a failing model, and no key', async () => {
        const response = await admin('POST', '/admin/check', { text: 'hello' });
        assert.equal(response.status, 200);
        const raw = await response.text();
        assert.ok(!raw.includes(PROVIDER_KEY));
        const result = JSON.parse(raw);
        const bad = find(result, 'model', 'bad');
        assert.deepEqual([bad.ok, bad.code, bad.status], [false, 'server_error', 500]);
        assert.match(bad.detail, /Internal Server Error/);
        assert.match(bad.endpoint, /\/v1\/chat\/completions$/);
        assert.equal(find(result, 'model', 'good').ok, true);
        const classifier = find(result, 'classifier', 'classifier');
        assert.equal(classifier.ok, true);
        assert.match(classifier.endpoint, /\/foundationModels\/v1\/textClassification$/);
        assert.deepEqual(seen.filter(call => call.url === '/foundationModels/v1/textClassification').at(-1).body, { modelUri: 'cls://f/direct', text: 'hello' });
        assert.equal(find(result, 'provider', 'y').ok, true);
        assert.equal(result.failed, 1);
    });

    test('a second click joins the run in progress instead of repeating it', async () => {
        const before = seen.filter(call => call.body.model === 'up/ok').length;
        const [first, second] = await Promise.all([admin('POST', '/admin/check', {}), admin('POST', '/admin/check', {})]);
        assert.equal(first.status, 200);
        assert.equal(second.status, 200);
        assert.equal(seen.filter(call => call.body.model === 'up/ok').length - before, 1);
    });
});
