// SPDX-License-Identifier: UNLICENSED
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startGateway, readSse } from './helpers.mjs';

const ADMIN_KEY = 'admin-key-0123456789abcdef0123456789';
const SHORT_SYSTEM = 'Base prompt.\n\nYour final answer must be no more than 600 characters, including spaces. Preserve important limitations.';
const LONG = 'длинное слово '.repeat(80);
const SHORTENED = 'Кратко: главное.';

function startProvider() {
    const state = { requests: [] };
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
            state.requests.push(body);
            const frame = (delta, finish = null) => `data: ${JSON.stringify({ id: 'p1', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
            if (body.stream) {
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                if (body.tools) {
                    res.write(frame({ role: 'assistant', content: LONG }));
                    res.write(frame({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'getFileContent', arguments: '{}' } }] }));
                    res.write(frame({}, 'tool_calls'));
                } else {
                    res.write(frame({ role: 'assistant', content: LONG.slice(0, 400) }));
                    res.write(frame({ content: LONG.slice(400) }));
                    res.write(frame({}, 'stop'));
                }
                res.end('data: [DONE]\n\n');
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                id: 'p1',
                object: 'chat.completion',
                choices: [{ index: 0, message: { role: 'assistant', content: SHORTENED }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
            }));
        });
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
        port: server.address().port,
        state,
        stop: () => server.close()
    })));
}

describe('Short answers in the stream', () => {
    let provider;
    let gateway;
    let directory;

    before(async () => {
        provider = await startProvider();
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-short-'));
        gateway = await startGateway({
            GATEWAY_ADMIN_KEY: ADMIN_KEY,
            GATEWAY_CONFIG_FILE: path.join(directory, 'config.json'),
            GATEWAY_ALLOW_INSECURE_UPSTREAM: '1',
            FAKE_PROVIDER_API_KEY: 'fake-provider-key-0123456789'
        });
        const saved = await fetch(`${gateway.url}/admin/config`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ADMIN_KEY}` },
            body: JSON.stringify({
                providers: { fake: { baseUrl: `http://127.0.0.1:${provider.port}/v1`, keyEnv: 'FAKE_PROVIDER_API_KEY' } },
                models: [
                    { id: 'cheap-scout', provider: 'fake', upstream: 'upstream/ok' },
                    { id: 'mid-planner', provider: 'fake', upstream: 'upstream/ok' },
                    { id: 'strong-coder', provider: 'fake', upstream: 'upstream/ok' }
                ],
                smartPipeline: {
                    enabled: true,
                    allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                    defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
                }
            })
        });
        assert.equal(saved.status, 200);
    });

    after(() => {
        gateway.stop();
        provider.stop();
        fs.rmSync(directory, { recursive: true, force: true });
    });

    const ask = (system, extra = {}) => fetch(`${gateway.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            model: 'strong-coder',
            stream: true,
            messages: [{ role: 'system', content: system }, { role: 'user', content: 'расскажи подробно' }],
            ...extra
        })
    });

    const contentOf = events => events
        .filter(item => item !== '[DONE]')
        .map(item => JSON.parse(item).choices?.[0]?.delta?.content ?? '')
        .join('');

    test('an over-long streamed answer is sent once, shortened by the scout', async () => {
        const events = await readSse(await ask(SHORT_SYSTEM));
        assert.equal(contentOf(events), SHORTENED);
        assert.equal(events.at(-1), '[DONE]');
        assert.ok(events.some(item => item !== '[DONE]' && JSON.parse(item).choices?.[0]?.finish_reason === 'stop'));
    });

    test('without Short the stream passes through whole', async () => {
        const events = await readSse(await ask('Base prompt only.'));
        assert.equal(contentOf(events), LONG);
    });

    test('a turn with a tool call keeps its text and is not shortened', async () => {
        const tools = [{ type: 'function', function: { name: 'getFileContent', description: 'read', parameters: { type: 'object' } } }];
        const events = await readSse(await ask(SHORT_SYSTEM, { tools }));
        assert.equal(contentOf(events), LONG);
        assert.ok(events.some(item => item !== '[DONE]' && JSON.parse(item).choices?.[0]?.delta?.tool_calls));
    });
});
