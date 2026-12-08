// SPDX-License-Identifier: UNLICENSED
/**
 * Contracts of the mock LLM gateway, checked against a real HTTP server.
 * No external dependencies: node:test + fetch + AbortController.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { startGateway, readSse } from './helpers.mjs';

const TEST_KEY = 'test-key-9f3c-not-a-real-secret';

const chatBody = (extra = {}) => ({
    model: 'mock-fast',
    messages: [{ role: 'user', content: 'ping from integration test' }],
    ...extra
});

describe('mock gateway', () => {
    let gateway;

    before(async () => { gateway = await startGateway(); });
    after(() => gateway.stop());

    test('GET /healthz reports readiness', async () => {
        const response = await fetch(`${gateway.url}/healthz`);
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.status, 'ok');
        assert.ok(body.models.includes('mock-fast'));
    });

    test('GET /v1/models lists mock models', async () => {
        const response = await fetch(`${gateway.url}/v1/models`);
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.object, 'list');
        assert.deepEqual(body.data.map(model => model.id).sort(), ['mock-error', 'mock-fast', 'mock-slow', 'mock-tool']);
    });

    test('non-streaming completion returns content and usage', async () => {
        const response = await fetch(`${gateway.url}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(chatBody())
        });
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.object, 'chat.completion');
        assert.equal(body.choices[0].finish_reason, 'stop');
        assert.match(body.choices[0].message.content, /^\[mock-gateway\]/);
        assert.match(body.choices[0].message.content, /ping from integration test/);
        assert.ok(body.usage.total_tokens > 0);
    });

    test('streaming completion emits deltas, usage and [DONE]', async () => {
        const response = await fetch(`${gateway.url}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(chatBody({ stream: true }))
        });
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);

        const events = await readSse(response);
        assert.equal(events.at(-1), '[DONE]');

        const chunks = events.slice(0, -1).map(event => JSON.parse(event));
        const deltas = chunks.filter(chunk => chunk.choices?.[0]?.delta?.content);
        assert.ok(deltas.length >= 3, `expected several content deltas, got ${deltas.length}`);

        const text = deltas.map(chunk => chunk.choices[0].delta.content).join('');
        assert.match(text, /^\[mock-gateway\]/);

        // The final frame carries `usage` with empty `choices` (OpenAI shape),
        // so the finish reason lives in the last frame that still has choices.
        const withChoices = chunks.filter(chunk => chunk.choices?.length);
        assert.equal(withChoices.at(-1).choices[0].finish_reason, 'stop');
        const usageChunk = chunks.find(chunk => chunk.usage);
        assert.ok(usageChunk.usage.total_tokens > 0, 'usage frame expected');
    });

    test('tool call is returned when tools are declared', async () => {
        const tools = [{
            type: 'function',
            function: { name: 'get_workspace_info', description: 'mock tool', parameters: { type: 'object', properties: {} } }
        }];
        const response = await fetch(`${gateway.url}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(chatBody({ tools }))
        });
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.choices[0].finish_reason, 'tool_calls');
        const call = body.choices[0].message.tool_calls[0];
        assert.equal(call.type, 'function');
        assert.equal(call.function.name, 'get_workspace_info');
        assert.equal(JSON.parse(call.function.arguments).path, '/home/node/workspace');
    });

    test('tool call works in a stream and the follow-up turn returns text', async () => {
        const tools = [{ type: 'function', function: { name: 'get_workspace_info', parameters: { type: 'object', properties: {} } } }];
        const streamed = await fetch(`${gateway.url}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(chatBody({ tools, stream: true }))
        });
        const chunks = (await readSse(streamed)).slice(0, -1).map(event => JSON.parse(event));
        const withChoices = chunks.filter(chunk => chunk.choices?.length);
        assert.equal(withChoices.at(-1).choices[0].finish_reason, 'tool_calls');
        const streamedCall = chunks.flatMap(chunk => chunk.choices?.[0]?.delta?.tool_calls ?? []);
        assert.ok(streamedCall.length >= 1, 'tool_calls delta expected in stream');

        const followUp = await fetch(`${gateway.url}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'mock-fast',
                tools,
                messages: [
                    { role: 'user', content: 'inspect workspace' },
                    { role: 'assistant', content: null, tool_calls: [{ id: 'call_mock_1', type: 'function', function: { name: 'get_workspace_info', arguments: '{}' } }] },
                    { role: 'tool', tool_call_id: 'call_mock_1', content: '{"files":2}' }
                ]
            })
        });
        const followUpBody = await followUp.json();
        assert.equal(followUpBody.choices[0].finish_reason, 'stop');
        assert.match(followUpBody.choices[0].message.content, /^\[mock-gateway\]/);
    });

    test('a missing reply in a parallel batch stops direct, smart and auto before routing', async () => {
        const call = id => ({ role: 'assistant', tool_calls: [{ id, type: 'function', function: { name: 'getFileContent', arguments: '{}' } }] });
        const toolError = id => ({ role: 'tool', tool_call_id: id, content: '{"error":"File not found"}' });
        const messages = [{ role: 'user', content: 'read two files' }, call('missing'), call('answered'), toolError('answered')];
        const post = extra => fetch(`${gateway.url}/v1/chat/completions`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(chatBody(extra))
        });
        for (const model of ['mock-error', 'smart', 'auto']) {
            const response = await post({ model, messages });
            assert.equal(response.status, 200);
            const result = await response.json();
            assert.equal(result.model, model);
            assert.equal(result.usage.total_tokens, 0);
            assert.equal(result.choices[0].finish_reason, 'stop');
            assert.match(result.choices[0].message.content, /Ответ инструмента не получен/);
        }
        const streamed = await post({ model: 'smart', messages, stream: true });
        const frames = await readSse(streamed);
        assert.equal(frames.at(-1), '[DONE]');
        assert.match(JSON.parse(frames[0]).choices[0].delta.content, /Ответ инструмента не получен/);
        assert.equal(JSON.parse(frames[1]).choices[0].finish_reason, 'stop');

        const answered = await post({ messages: [...messages, toolError('missing')] });
        assert.match((await answered.json()).choices[0].message.content, /^\[mock-gateway\]/);
        const newTurn = await post({ messages: [...messages, { role: 'user', content: 'move on' }] });
        assert.match((await newTurn.json()).choices[0].message.content, /^\[mock-gateway\]/);
    });

    test('client abort is detected and stops the stream', async () => {
        const before = (await (await fetch(`${gateway.url}/__stats`)).json()).aborts;
        const controller = new AbortController();
        const response = await fetch(`${gateway.url}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(chatBody({ model: 'mock-slow', stream: true })),
            signal: controller.signal
        });
        const reader = response.body.getReader();
        await reader.read();
        controller.abort();

        let observed = before;
        for (let attempt = 0; attempt < 40 && observed === before; attempt++) {
            await delay(50);
            observed = (await (await fetch(`${gateway.url}/__stats`)).json()).aborts;
        }
        assert.ok(observed > before, 'gateway must record the aborted stream');
    });

    test('provider failure is reported as an OpenAI-style error', async () => {
        const response = await fetch(`${gateway.url}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(chatBody({ model: 'mock-error' }))
        });
        assert.equal(response.status, 500);
        const body = await response.json();
        assert.equal(body.error.code, 'mock_provider_failure');
        assert.equal(body.error.type, 'server_error');
    });

    test('malformed JSON is rejected with 400', async () => {
        const response = await fetch(`${gateway.url}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{not json'
        });
        assert.equal(response.status, 400);
        assert.equal((await response.json()).error.code, 'invalid_json');
    });

    test('unknown path returns 404', async () => {
        const response = await fetch(`${gateway.url}/v1/embeddings`);
        assert.equal(response.status, 404);
        assert.equal((await response.json()).error.code, 'not_found');
    });

    test('request log contains no prompts and no keys', async () => {
        const log = gateway.output();
        assert.ok(log.includes('POST /v1/chat/completions'), 'requests must be logged');
        assert.ok(!log.includes('ping from integration test'), 'prompt content must not be logged');
        assert.ok(!log.includes(TEST_KEY), 'api keys must never be logged');
    });
});

describe('mock gateway with auth enabled', () => {
    let gateway;

    before(async () => {
        gateway = await startGateway({ GATEWAY_REQUIRE_AUTH: '1', GATEWAY_API_KEY: TEST_KEY });
    });
    after(() => gateway.stop());

    test('request without key is rejected with 401', async () => {
        const response = await fetch(`${gateway.url}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(chatBody())
        });
        assert.equal(response.status, 401);
        const body = await response.json();
        assert.equal(body.error.code, 'invalid_api_key');
        assert.ok(!JSON.stringify(body).includes(TEST_KEY), 'error body must not echo the key');
    });

    test('request with a wrong key is rejected and the key is not echoed', async () => {
        const wrongKey = 'wrong-key-1111';
        const response = await fetch(`${gateway.url}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${wrongKey}` },
            body: JSON.stringify(chatBody())
        });
        assert.equal(response.status, 401);
        assert.ok(!(await response.text()).includes(wrongKey));
    });

    test('request with the configured key succeeds', async () => {
        const response = await fetch(`${gateway.url}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TEST_KEY}` },
            body: JSON.stringify(chatBody())
        });
        assert.equal(response.status, 200);
        assert.match((await response.json()).choices[0].message.content, /^\[mock-gateway\]/);
    });

    test('auth log records presence only, never the key', async () => {
        const log = gateway.output();
        assert.ok(log.includes('auth=present'), 'presence of credentials must be observable');
        assert.ok(log.includes('auth=absent'), 'missing credentials must be observable');
        assert.ok(!log.includes(TEST_KEY), 'api key must never appear in logs');
        assert.ok(!log.includes('wrong-key-1111'), 'rejected key must never appear in logs');
    });
});

describe('mock gateway with auth required but no key configured', () => {
    let gateway;

    before(async () => {
        gateway = await startGateway({ GATEWAY_REQUIRE_AUTH: '1', GATEWAY_API_KEY: '' });
    });
    after(() => gateway.stop());

    test('fails closed: an empty bearer token is not accepted', async () => {
        for (const authorization of ['Bearer ', 'Bearer', undefined]) {
            const response = await fetch(`${gateway.url}/v1/chat/completions`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...(authorization === undefined ? {} : { Authorization: authorization }) },
                body: JSON.stringify(chatBody())
            });
            assert.equal(response.status, 401, `authorization=${JSON.stringify(authorization)}`);
        }
    });
});

describe('admin and billing error codes', () => {
    const adminKey = 'admin-key-0123456789abcdef0123456789';

    test('missing or short gateway admin keys produce admin_disabled', async () => {
        for (const key of ['', 'too-short']) {
            const gateway = await startGateway({ GATEWAY_ADMIN_KEY: key, GATEWAY_REQUIRE_AUTH: '1' });
            try {
                const response = await fetch(`${gateway.url}/admin/billing/payments/quote`, { method: 'POST' });
                assert.equal(response.status, 404);
                assert.equal((await response.json()).error.code, 'admin_disabled');
            } finally {
                gateway.stop();
            }
        }
    });

    test('enabled admin API distinguishes authentication, missing paths, and disabled billing', async () => {
        const gateway = await startGateway({ GATEWAY_ADMIN_KEY: adminKey });
        const request = (route, key = adminKey) => fetch(`${gateway.url}${route}`, {
            headers: { Authorization: `Bearer ${key}` }
        });
        try {
            let response = await request('/admin/config', 'wrong-key');
            assert.equal(response.status, 401);
            assert.equal((await response.json()).error.code, 'invalid_admin_key');

            response = await request('/admin/unknown');
            assert.equal(response.status, 404);
            assert.equal((await response.json()).error.code, 'not_found');

            response = await request('/admin/billing/accounts');
            assert.equal(response.status, 404);
            assert.equal((await response.json()).error.code, 'billing_disabled');
        } finally {
            gateway.stop();
        }
    });
});

describe('gateway in production-like configuration (diagnostics off)', () => {
    let gateway;

    before(async () => {
        // Off is the server default; this overrides the test harness default.
        gateway = await startGateway({ GATEWAY_ENABLE_DIAGNOSTICS: '0' });
    });
    after(() => gateway.stop());

    test('statistics endpoint does not exist', async () => {
        const response = await fetch(`${gateway.url}/__stats`);
        assert.equal(response.status, 404);
    });

    test('health endpoint stays available for the container healthcheck', async () => {
        const response = await fetch(`${gateway.url}/healthz`);
        assert.equal(response.status, 200);
    });

    test('chat completions keep working without diagnostics', async () => {
        const response = await fetch(`${gateway.url}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(chatBody())
        });
        assert.equal(response.status, 200);
        assert.match((await response.json()).choices[0].message.content, /^\[mock-gateway\]/);
    });
});
