// SPDX-License-Identifier: UNLICENSED
/**
 * Contracts of the real-provider path and the admin API, checked against a real
 * gateway process and a fake OpenAI-compatible provider. No network leaves the
 * machine and no real key is involved.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startGateway, readSse } from './helpers.mjs';
import { upstreamPayload } from '../upstream.mjs';

const ADMIN_KEY = 'admin-key-0123456789abcdef0123456789';
const PROVIDER_KEY = 'fake-provider-key-0123456789';
const PROMPT = 'secret prompt text for the provider test';

/** Stand-in for the cheap scout. The gateway itself does not match these phrases. */
function mockIntent(text) {
    const line = text.trim().split('\n').at(-1) || '';
    if (line.includes('НАМЕРЕНИЕАНАЛИЗ')) {
        return 'analyze';
    }
    if (line.includes('НАМЕРЕНИЕПОДГОТОВКА')) {
        return 'prepare';
    }
    if (line.includes('НАМЕРЕНИЕПРАВКА')) {
        return 'fix';
    }
    if (/(?:что|как)\s+понял\s*\?\s*$/i.test(line)) {
        return 'recap';
    }
    if (/^(?:да[,.]?\s+)?(go|го|да|верно|выполняй|ok|yes)\s*[.!]?\s*$/i.test(line)) {
        return 'confirm';
    }
    if (/короче|проще|перескаж|summar/i.test(line)) {
        return 'summary';
    }
    if (/озон|ozon/i.test(line)) {
        return 'lookup';
    }
    if (/\b(log|logs|лог|логи)\b/i.test(line) || /^read\b/i.test(line)) {
        return 'readonly';
    }
    if (/исправ|поправ|рефактор|refactor|добав|выполни|внеси/i.test(line)) {
        return 'fix';
    }
    return 'other';
}

function notIntent(request) {
    const system = String(request.body?.messages?.[0]?.content || '');
    return !system.includes('medoed-intent') && !system.includes('medoed-prep-end');
}

function startProvider() {
    const state = { requests: [], aborted: 0 };
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
            state.requests.push({ url: req.url, authorization: req.headers.authorization, project: req.headers['openai-project'], body });
            if (req.url === '/foundationModels/v1/textClassification' || req.url === '/foundationModels/v1/fewShotTextClassification') {
                const text = String(body.text ?? '').toLowerCase();
                const label = /^(тут+|привет|hi)[?!.]*$/i.test(text)
                    ? 'small_talk'
                    : /(2\+2|что такое docker)/i.test(text)
                        ? 'docs_qa'
                        : /(проще|simpler|kürzer)/i.test(text)
                            ? 'summarize'
                            : /(озоне|ozon)/i.test(text)
                                ? 'lookup'
                        : 'write_code';
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ predictions: [{ label, confidence: 0.95 }] }));
                return;
            }
            const sse = () => res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            const frame = delta => `data: ${JSON.stringify({ id: 'p1', object: 'chat.completion.chunk', choices: [{ index: 0, delta }] })}\n\n`;
            switch (body.model) {
                case 'upstream/tier-flex':
                case 'upstream/tier-default':
                case 'upstream/tier-none':
                case 'upstream/tier-fallback': {
                    if (body.model === 'upstream/tier-fallback' && body.service_tier === 'flex') {
                        res.writeHead(503, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: { message: 'unavailable' } }));
                        break;
                    }
                    const tier = body.model === 'upstream/tier-flex' ? 'flex'
                        : body.model === 'upstream/tier-none' ? undefined : 'default';
                    const usage = { prompt_tokens: 3, completion_tokens: 2 };
                    if (body.stream) {
                        sse();
                        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'hello' } }], ...(tier ? { service_tier: tier } : {}) })}\n\n`);
                        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })}\n\n`);
                        res.end('data: [DONE]\n\n');
                    } else {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }], usage, ...(tier ? { service_tier: tier } : {}) }));
                    }
                    break;
                }
                case 'upstream/ok': {
                    const intentPrompt = String(body.messages?.find(message => message.role === 'system')?.content || '');
                    const blob = JSON.stringify(body.messages || []);
                    const intentReply = intentPrompt.includes('medoed-intent')
                        ? mockIntent(String(body.messages?.find(message => message.role === 'user')?.content || ''))
                        : intentPrompt.includes('medoed-prep-end') && blob.includes('найду функции')
                            ? 'lookup'
                            : intentPrompt.includes('medoed-prep-end') && (blob.includes('СПРОСИЧЕЛОВЕКА') || blob.includes('Сверить колонки'))
                                ? 'ask'
                                : intentPrompt.includes('medoed-prep-end')
                                    ? 'packet'
                        : intentPrompt.includes('[SMART PIPELINE — ПРАВКА]') && blob.includes('НАЙДУФУНКЦИЮ') && !blob.includes('Дополнение скаута:\\n')
                            ? 'Файл больше лимита, найду функции поиском.'
                            : intentPrompt.includes('[SMART PIPELINE — ПРАВКА]') && blob.includes('СПРОСИЧЕЛОВЕКА') && !blob.includes('Дополнение скаута:\\n')
                                ? 'Назови файл СПРОСИЧЕЛОВЕКА'
                        : intentPrompt.includes('Найди один факт для prep') && blob.includes('ТЕКСТВЫЗОВ')
                            ? '<tool_call> {"name": "read_file"} </tool_call>'
                            : intentPrompt.includes('Найди один факт для prep')
                            ? '<!-- medoed:prep-add --> main.py:2995 ЦИТАТАПУТИ'
                            : intentPrompt.includes('Список дел final') && blob.includes('НЕПАКЕТ')
                                ? 'Не хватает фактов по фронтенду'
                            : intentPrompt.includes('Список дел final')
                                ? '<!-- medoed:handoff-body -->\nПАКЕТСПИСКА\n<!-- /medoed:handoff-body -->'
                            : intentPrompt.includes('Чтений достаточно')
                                ? '<!-- medoed:scout-task --> Найди строки'
                            : intentPrompt.includes('[SMART PIPELINE — ПРАВКА]') && blob.includes('НУЖЕНПУТЬ') && !blob.includes('Дополнение скаута:\\n')
                                ? '<!-- medoed:scout-task --> Найди функцию в main.py'
                                : '';
                    if (body.stream) {
                        sse();
                        res.write(frame({ role: 'assistant', content: 'real ' }));
                        res.write(frame({ content: 'reply' }));
                        res.write(`data: ${JSON.stringify({ id: 'p1', choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })}\n\n`);
                        res.end('data: [DONE]\n\n');
                    } else {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({
                            id: 'p1',
                            object: 'chat.completion',
                            choices: [{ index: 0, message: { role: 'assistant', content: intentReply || 'real reply' }, finish_reason: 'stop' }],
                            usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
                        }));
                    }
                    break;
                }
                case 'upstream/long': {
                    sse();
                    let sent = 0;
                    const timer = setInterval(() => {
                        res.write(frame({ content: 'x' }));
                        if (++sent >= 200) {
                            clearInterval(timer);
                            res.end();
                        }
                    }, 50);
                    res.on('close', () => {
                        clearInterval(timer);
                        if (!res.writableFinished) {
                            state.aborted++;
                        }
                    });
                    break;
                }
                case 'upstream/unauthorized':
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${(req.headers.authorization ?? '').split(' ')[1]}` } }));
                    break;
                case 'upstream/limited':
                    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '7' });
                    res.end(JSON.stringify({ error: { message: 'slow down' } }));
                    break;
                case 'upstream/no-credits':
                    res.writeHead(402, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { message: 'This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 55748.' } }));
                    break;
                case 'upstream/broken':
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { message: 'overloaded' } }));
                    break;
                case 'upstream/invalid':
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { message: 'unsupported parameter' } }));
                    break;
                case 'upstream/text-parts-http':
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { message: 'text content parts must carry a string "text" (got undefined): private provider error' } }));
                    break;
                case 'upstream/text-parts-stream':
                    sse();
                    res.end(`data: ${JSON.stringify({ error: { code: 400, message: 'text content parts must carry a string "text" (got undefined): private provider error' } })}\n\n`);
                    break;
                case 'upstream/flaky-stream': {
                    const count = state.requests.filter(r => r.body.model === 'upstream/flaky-stream').length;
                    sse();
                    if (count === 1) {
                        res.end(`data: ${JSON.stringify({ error: { message: 'unexpected tokens remaining in message header: Some("………………………… leaked reasoning")' } })}\n\n`);
                    } else {
                        res.write(frame({ role: 'assistant', content: 'recovered reply' }));
                        res.end('data: [DONE]\n\n');
                    }
                    break;
                }
                case 'upstream/corrupt-stream':
                    sse();
                    res.end(`data: ${JSON.stringify({ error: { message: 'unexpected tokens remaining in message header: Some("………………………… leaked reasoning")' } })}\n\n`);
                    break;
                case 'upstream/scout-blank-tools': {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        id: 'blank',
                        choices: [{
                            index: 0,
                            message: {
                                role: 'assistant',
                                content: 'отступ сломан, функция не на уровне модуля',
                                tool_calls: []
                            },
                            finish_reason: 'stop'
                        }],
                        usage: { prompt_tokens: 4, completion_tokens: 4, total_tokens: 8 }
                    }));
                    break;
                }
                case 'upstream/scout-mixed': {
                    const packet = '<!-- medoed:handoff-body -->\ncheck failed, fix the header\n<!-- /medoed:handoff-body -->\nпроверка не прошла';
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        id: 'p1',
                        choices: [{
                            index: 0,
                            message: {
                                role: 'assistant',
                                content: packet,
                                tool_calls: [{ id: 't1', type: 'function', function: { name: 'todoWrite', arguments: '{}' } }]
                            },
                            finish_reason: 'tool_calls'
                        }],
                        usage: { prompt_tokens: 9, completion_tokens: 5, total_tokens: 14 }
                    }));
                    break;
                }
                case 'upstream/scout-brief': {
                    const packet = '<!-- medoed:handoff-body -->\nscout found total() in main.py\n<!-- /medoed:handoff-body -->\nкратко';
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        id: 'p1',
                        choices: [{ index: 0, message: { role: 'assistant', content: packet }, finish_reason: 'stop' }],
                        usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 }
                    }));
                    break;
                }
                case 'upstream/packet': {
                    const packet = '<!-- medoed:handoff-body -->\nfix accrual in main.py\n<!-- /medoed:handoff-body -->\nкоротко';
                    if (body.stream) {
                        sse();
                        res.write(frame({ content: packet }));
                        res.end('data: [DONE]\n\n');
                    } else {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({
                            id: 'p1',
                            choices: [{ index: 0, message: { role: 'assistant', content: packet }, finish_reason: 'stop' }],
                            usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }
                        }));
                    }
                    break;
                }
                case 'upstream/final-shot': {
                    if (body.stream) {
                        sse();
                        res.write(frame({ content: 'final answer' }));
                        res.end('data: [DONE]\n\n');
                    } else {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({
                            id: 'p1',
                            choices: [{ index: 0, message: { role: 'assistant', content: 'final answer' }, finish_reason: 'stop' }],
                            usage: { prompt_tokens: 6, completion_tokens: 2, total_tokens: 8 }
                        }));
                    }
                    break;
                }
                case 'upstream/prep-ask': {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        id: 'p1',
                        choices: [{ index: 0, message: { role: 'assistant', content: 'Сверить колонки в xlsx?' }, finish_reason: 'stop' }],
                        usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 }
                    }));
                    break;
                }
                case 'upstream/prep-hold': {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        id: 'p1',
                        choices: [{
                            index: 0,
                            message: {
                                role: 'assistant',
                                content: '',
                                tool_calls: [{ id: 'p8', type: 'function', function: { name: 'getFileContent', arguments: '{}' } }]
                            },
                            finish_reason: 'tool_calls'
                        }],
                        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }
                    }));
                    break;
                }
                case 'upstream/prep-reread':
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        id: 'p1',
                        choices: [{
                            index: 0,
                            message: {
                                role: 'assistant',
                                content: '',
                                tool_calls: [{ id: 'pr1', type: 'function', function: { name: 'getFileContent', arguments: '{}' } }]
                            },
                            finish_reason: 'tool_calls'
                        }],
                        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 }
                    }));
                    break;
                case 'upstream/prep-tool': {
                    const count = state.requests.filter(request => request.body.model === 'upstream/prep-tool').length;
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    const message = count === 1
                        ? { role: 'assistant', content: '', tool_calls: [{ id: 'p9', type: 'function', function: { name: 'getFileContent', arguments: '{}' } }] }
                        : { role: 'assistant', content: 'колонки сверены, можно править' };
                    res.end(JSON.stringify({
                        id: 'p1',
                        choices: [{ index: 0, message, finish_reason: count === 1 ? 'tool_calls' : 'stop' }],
                        usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 }
                    }));
                    break;
                }
                default:
                    // upstream/hang and anything unknown: never answer.
                    break;
            }
        });
    });
    return new Promise(resolve => {
        server.listen(0, '127.0.0.1', () => resolve({
            port: server.address().port,
            state,
            lastFor: model => state.requests.filter(request => request.body.model === model).at(-1),
            stop: () => {
                server.closeAllConnections();
                server.close();
            }
        }));
    });
}

const chat = (gateway, model, extra = {}) => {
    const { headers = {}, ...fields } = extra;
    return fetch(`${gateway.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: PROMPT }], ...fields })
    });
};

const traceTrailer = async (gateway, model, extra) => {
    const { headers = {}, ...fields } = extra;
    const url = new URL(`${gateway.url}/v1/chat/completions`);
    const body = JSON.stringify({ model, messages: [{ role: 'user', content: PROMPT }], ...fields });
    return new Promise((resolve, reject) => {
        const request = http.request(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers }
        }, response => {
            response.on('data', () => {});
            response.on('end', () => {
                const value = response.trailers['x-medoed-trace'];
                value ? resolve(value) : reject(new Error('no trace trailer'));
            });
            response.on('error', reject);
        });
        request.on('error', reject);
        request.end(body);
    });
};

const admin = (gateway, method, route, body, key = ADMIN_KEY) => fetch(`${gateway.url}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
});

describe('admin API and real provider path', () => {
    let provider;
    let gateway;
    let directory;
    let configFile;

    const registry = () => {
        const base = `http://127.0.0.1:${provider.port}/v1`;
        const fake = { baseUrl: base, keyEnv: 'FAKE_PROVIDER_API_KEY', headers: { 'OpenAI-Project': 'folder-123' } };
        return {
            providers: {
                fake,
                apikey: { baseUrl: base, keyEnv: 'FAKE_PROVIDER_API_KEY', authScheme: 'Api-Key' },
                nokey: { baseUrl: base, keyEnv: 'MISSING_PROVIDER_API_KEY' },
                dead: { baseUrl: 'http://127.0.0.1:9/v1', keyEnv: 'FAKE_PROVIDER_API_KEY' }
            },
            models: [
                { id: 'medoed-default', provider: 'fake', upstream: 'upstream/ok' },
                { id: 'scheme-apikey', provider: 'apikey', upstream: 'upstream/ok' },
                { id: 'rejected-key', provider: 'fake', upstream: 'upstream/unauthorized' },
                { id: 'rate-limited', provider: 'fake', upstream: 'upstream/limited' },
                { id: 'no-credits', provider: 'fake', upstream: 'upstream/no-credits' },
                { id: 'broken', provider: 'fake', upstream: 'upstream/broken' },
                { id: 'invalid', provider: 'fake', upstream: 'upstream/invalid' },
                { id: 'text-parts-http', provider: 'fake', upstream: 'upstream/text-parts-http' },
                { id: 'text-parts-stream', provider: 'fake', upstream: 'upstream/text-parts-stream' },
                { id: 'long', provider: 'fake', upstream: 'upstream/long' },
                { id: 'no-key', provider: 'nokey', upstream: 'upstream/ok' },
                { id: 'unreachable', provider: 'dead', upstream: 'upstream/ok' }
            ]
        };
    };

    before(async () => {
        provider = await startProvider();
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-test-'));
        configFile = path.join(directory, 'nested', 'config.json');
        gateway = await startGateway({
            GATEWAY_ADMIN_KEY: ADMIN_KEY,
            GATEWAY_CONFIG_FILE: configFile,
            GATEWAY_ALLOW_INSECURE_UPSTREAM: '1',
            GATEWAY_PIPELINE_LOG: path.join(directory, 'pipeline.log'),
            FAKE_PROVIDER_API_KEY: PROVIDER_KEY
        });
    });
    after(() => {
        gateway.stop();
        provider.stop();
        fs.rmSync(directory, { recursive: true, force: true });
    });

    test('admin API rejects a missing or wrong key without echoing it', async () => {
        const missing = await admin(gateway, 'GET', '/admin/config', undefined, '');
        assert.equal(missing.status, 401);
        const wrong = await admin(gateway, 'GET', '/admin/config', undefined, 'wrong-admin-key-1111');
        assert.equal(wrong.status, 401);
        assert.ok(!(await wrong.text()).includes('wrong-admin-key-1111'));
    });

    test('starts empty: only the mock models are listed', async () => {
        const view = await (await admin(gateway, 'GET', '/admin/config')).json();
        assert.deepEqual(view.config.models, []);
        assert.equal(view.updatedAt, null);
        const models = (await (await fetch(`${gateway.url}/v1/models`)).json()).data.map(model => model.id).sort();
        assert.deepEqual(models, ['mock-error', 'mock-fast', 'mock-slow', 'mock-tool']);
    });

    test('invalid registries are refused with every reason and change nothing', async () => {
        const base = `http://127.0.0.1:${provider.port}/v1`;
        const good = { baseUrl: base, keyEnv: 'FAKE_PROVIDER_API_KEY' };
        const cases = {
            'reserved gateway variable': { providers: { p: { ...good, keyEnv: 'GATEWAY_ADMIN_KEY' } }, models: [] },
            'arbitrary environment variable': { providers: { p: { ...good, keyEnv: 'PATH' } }, models: [] },
            'credentials in the URL': { providers: { p: { ...good, baseUrl: 'http://user:pw@127.0.0.1:1/v1' } }, models: [] },
            'overriding the Authorization header': { providers: { p: { ...good, headers: { Authorization: 'x' } } }, models: [] },
            'unknown auth scheme': { providers: { p: { ...good, authScheme: 'Basic' } }, models: [] },
            'model id of a mock model': { providers: { p: good }, models: [{ id: 'mock-fast', provider: 'p', upstream: 'm' }] },
            'duplicate model ids': { providers: { p: good }, models: [{ id: 'a', provider: 'p', upstream: 'm' }, { id: 'a', provider: 'p', upstream: 'm' }] },
            'model of an unknown provider': { providers: { p: good }, models: [{ id: 'a', provider: 'nope', upstream: 'm' }] },
            'not an object': []
        };
        for (const [name, body] of Object.entries(cases)) {
            const response = await admin(gateway, 'PUT', '/admin/config', body);
            assert.equal(response.status, 400, name);
            assert.equal((await response.json()).error.code, 'invalid_config', name);
        }
        const view = await (await admin(gateway, 'GET', '/admin/config')).json();
        assert.deepEqual(view.config.models, [], 'a refused update must not change the registry');
        assert.ok(!fs.existsSync(configFile), 'a refused update must not write the file');
    });

    test('a valid registry is saved atomically, lists key presence and no secret', async () => {
        const response = await admin(gateway, 'PUT', '/admin/config', registry());
        assert.equal(response.status, 200);
        const view = await response.json();
        assert.equal(view.config.models.length, 12);
        assert.deepEqual(view.keys, { FAKE_PROVIDER_API_KEY: true, MISSING_PROVIDER_API_KEY: false });
        assert.ok(view.updatedAt);
        assert.ok(!JSON.stringify(view).includes(PROVIDER_KEY), 'admin view must not contain key values');

        const stored = fs.readFileSync(configFile, 'utf8');
        assert.ok(!stored.includes(PROVIDER_KEY), 'config file must not contain key values');
        assert.equal(fs.statSync(configFile).mode & 0o777, 0o600);
        assert.deepEqual(fs.readdirSync(path.dirname(configFile)), ['config.json'], 'no temporary file left behind');
    });

    test('configured models appear in /v1/models and /healthz next to the mock ones', async () => {
        const models = (await (await fetch(`${gateway.url}/v1/models`)).json()).data.map(model => model.id);
        assert.ok(models.includes('medoed-default'));
        assert.ok(models.includes('mock-fast'));
        const health = await (await fetch(`${gateway.url}/healthz`)).json();
        assert.ok(health.upstreamModels.includes('medoed-default'));
    });

    test('non-streaming completion reaches the provider with the upstream model and the key', async () => {
        const response = await chat(gateway, 'medoed-default', { temperature: 0.2 });
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.choices[0].message.content, 'real reply');
        assert.equal(body.usage.total_tokens, 5);

        const seen = provider.lastFor('upstream/ok');
        assert.equal(seen.url, '/v1/chat/completions');
        assert.equal(seen.authorization, `Bearer ${PROVIDER_KEY}`);
        assert.equal(seen.project, 'folder-123');
        assert.equal(seen.body.model, 'upstream/ok', 'the public id must not leak upstream');
        assert.equal(seen.body.temperature, 0.2, 'other fields pass through unchanged');
        assert.equal(seen.body.messages[0].content, PROMPT);
    });

    test('the Api-Key scheme sends the matching Authorization header', async () => {
        const response = await chat(gateway, 'scheme-apikey');
        assert.equal(response.status, 200);
        assert.equal(provider.lastFor('upstream/ok').authorization, `Api-Key ${PROVIDER_KEY}`);
    });

    test('streaming is a pass-through of the provider SSE, usage included', async () => {
        const response = await chat(gateway, 'medoed-default', { stream: true });
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
        const events = await readSse(response);
        assert.equal(events.at(-1), '[DONE]');
        const chunks = events.slice(0, -1).map(event => JSON.parse(event));
        const text = chunks.map(chunk => chunk.choices?.[0]?.delta?.content ?? '').join('');
        assert.equal(text, 'real reply');
        assert.equal(chunks.find(chunk => chunk.usage).usage.total_tokens, 5);
    });

    test('provider failures become OpenAI-shaped errors and never leak the provider key', async () => {
        const rejected = await chat(gateway, 'rejected-key');
        assert.equal(rejected.status, 502, 'a provider 401 is not the client\'s 401');
        const rejectedText = await rejected.text();
        assert.equal(JSON.parse(rejectedText).error.code, 'upstream_auth_failed');
        assert.ok(!rejectedText.includes(PROVIDER_KEY));

        const limited = await chat(gateway, 'rate-limited');
        assert.equal(limited.status, 429);
        assert.equal(limited.headers.get('retry-after'), '7');
        assert.equal((await limited.json()).error.code, 'upstream_rate_limited');

        const noCredits = await chat(gateway, 'no-credits');
        assert.equal(noCredits.status, 402);
        const noCreditsBody = await noCredits.json();
        assert.equal(noCreditsBody.error.code, 'upstream_insufficient_credits');
        assert.match(noCreditsBody.error.message, /задача? .*отменена|отменена/);
        assert.doesNotMatch(noCreditsBody.error.message, /max_tokens/);

        const broken = await chat(gateway, 'broken');
        assert.equal(broken.status, 502);
        const brokenBody = await broken.json();
        assert.equal(brokenBody.error.code, 'upstream_error');
        assert.match(brokenBody.error.message, /overloaded/);

        const invalid = await chat(gateway, 'invalid');
        assert.equal(invalid.status, 400);
        const invalidBody = await invalid.json();
        assert.equal(invalidBody.error.code, 'upstream_rejected');
        assert.match(invalidBody.error.message, /unsupported parameter/);

        const unreachable = await chat(gateway, 'unreachable');
        assert.equal(unreachable.status, 502);
        assert.equal((await unreachable.json()).error.code, 'upstream_unreachable');
    });

    test('HTTP and streaming provider errors log the actual outbound message structure', async () => {
        const messages = [{ role: 'developer', content: 'private prompt' }, {
            role: 'user', content: [{ type: 'text', text: 'private question' }, { type: 'text' }]
        }];
        for (const [model, requestId, stream] of [
            ['text-parts-http', 'http-request', false], ['text-parts-stream', 'stream-request', true]
        ]) {
            const extra = { messages, user: `medoed:session-1:${requestId}`, stream, headers: { 'x-medoed-trace': '1' } };
            const trailer = await traceTrailer(gateway, model, extra);
            const rows = JSON.parse(Buffer.from(trailer, 'base64').toString('utf8')).filter(event => event.kind === 'upstream-error');
            const text = JSON.stringify(rows);
            assert.doesNotMatch(text, /private|fake-provider-key/);
            assert.equal(rows.length, stream ? 3 : 1);
            for (const row of rows) {
                assert.equal(row.body.category, 'invalid_text_part');
                assert.equal(row.body.phase, stream ? 'stream' : 'http');
                assert.equal(row.body.status, 400);
                assert.equal(row.body.requestShape.messages[0].role, 'system');
                assert.equal(row.body.requestShape.messages[1].parts[1].textType, 'missing');
            }
        }
    });

    test('a provider whose key variable is not set answers 503 naming the variable only', async () => {
        const response = await chat(gateway, 'no-key');
        assert.equal(response.status, 503);
        const body = await response.json();
        assert.equal(body.error.code, 'provider_key_missing');
        assert.match(body.error.message, /MISSING_PROVIDER_API_KEY/);
    });

    test('a client abort cancels the provider request', async () => {
        const before = (await (await fetch(`${gateway.url}/__stats`)).json()).aborts;
        const controller = new AbortController();
        const response = await fetch(`${gateway.url}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'long', stream: true, messages: [{ role: 'user', content: PROMPT }] }),
            signal: controller.signal
        });
        const reader = response.body.getReader();
        await reader.read();
        controller.abort();

        let aborted = provider.state.aborted;
        for (let attempt = 0; attempt < 60 && aborted === 0; attempt++) {
            await delay(50);
            aborted = provider.state.aborted;
        }
        assert.ok(aborted > 0, 'the provider connection must be closed when the client leaves');
        const after = (await (await fetch(`${gateway.url}/__stats`)).json()).aborts;
        assert.ok(after > before, 'the gateway must record the aborted stream');
    });

    test('admin test button: success, provider failure and unknown model', async () => {
        const good = await (await admin(gateway, 'POST', '/admin/test', { model: 'medoed-default' })).json();
        assert.equal(good.ok, true);
        assert.equal(good.status, 200);
        assert.equal(good.usage.total_tokens, 5);
        assert.ok(!('reply' in good), 'the reply text is not returned');

        const bad = await (await admin(gateway, 'POST', '/admin/test', { model: 'rejected-key' })).json();
        assert.equal(bad.ok, false);
        assert.equal(bad.code, 'upstream_auth_failed');

        const unknown = await admin(gateway, 'POST', '/admin/test', { model: 'nope' });
        assert.equal(unknown.status, 404);
    });

    test('direct models are isolated from the smart pipeline: no smart prompt and no read tool stripping', async () => {
        const messages = [
            { role: 'system', content: 'clean direct system prompt' },
            { role: 'user', content: 'проверь файлы' }
        ];
        for (let i = 0; i < 16; i++) {
            messages.push({
                role: 'assistant',
                content: '',
                tool_calls: [{ id: `c_${i}`, type: 'function', function: { name: 'getFileContent', arguments: '{"path":"main.py"}' } }]
            });
            messages.push({ role: 'tool', tool_call_id: `c_${i}`, content: 'line' });
        }
        const tools = [
            { type: 'function', function: { name: 'getFileContent' } },
            { type: 'function', function: { name: 'writeFileContent' } }
        ];
        const response = await chat(gateway, 'medoed-default', { messages, tools });
        assert.equal(response.status, 200);
        const seen = provider.lastFor('upstream/ok');
        assert.equal(seen.body.messages[0].content, 'clean direct system prompt');
        assert.equal(seen.body.tools?.length, 2);
    });

    test('the registry survives a restart', async () => {
        const second = await startGateway({
            GATEWAY_ADMIN_KEY: ADMIN_KEY,
            GATEWAY_CONFIG_FILE: configFile,
            GATEWAY_ALLOW_INSECURE_UPSTREAM: '1',
            FAKE_PROVIDER_API_KEY: PROVIDER_KEY
        });
        try {
            const view = await (await admin(second, 'GET', '/admin/config')).json();
            assert.equal(view.config.models.length, 12);
            assert.equal((await chat(second, 'medoed-default')).status, 200);
        } finally {
            second.stop();
        }
    });

    test('logs carry no prompts, completions, provider key or admin key', async () => {
        const log = gateway.output();
        assert.ok(log.includes('provider=fake'), 'provider requests must be logged');
        for (const secret of [PROMPT, PROVIDER_KEY, ADMIN_KEY, 'real reply']) {
            assert.ok(!log.includes(secret), `log leaked: ${secret.slice(0, 12)}...`);
        }
    });
});

describe('gateway without an admin key and with a stored registry', () => {
    let provider;
    let gateway;
    let directory;

    before(async () => {
        provider = await startProvider();
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-test-'));
        const file = path.join(directory, 'config.json');
        fs.writeFileSync(file, JSON.stringify({
            version: 1,
            providers: { fake: { baseUrl: `http://127.0.0.1:${provider.port}/v1`, keyEnv: 'FAKE_PROVIDER_API_KEY' } },
            models: [{ id: 'stored-model', provider: 'fake', upstream: 'upstream/hang' }]
        }));
        gateway = await startGateway({
            GATEWAY_CONFIG_FILE: file,
            GATEWAY_ALLOW_INSECURE_UPSTREAM: '1',
            GATEWAY_UPSTREAM_TIMEOUT_MS: '300',
            FAKE_PROVIDER_API_KEY: PROVIDER_KEY
        });
    });
    after(() => {
        gateway.stop();
        provider.stop();
        fs.rmSync(directory, { recursive: true, force: true });
    });

    test('the disabled admin API returns its own error code', async () => {
        for (const key of [ADMIN_KEY, '']) {
            const response = await admin(gateway, 'GET', '/admin/config', undefined, key);
            assert.equal(response.status, 404);
            assert.equal((await response.json()).error.code, 'admin_disabled');
        }
    });

    test('the stored registry is loaded at start', async () => {
        const models = (await (await fetch(`${gateway.url}/v1/models`)).json()).data.map(model => model.id);
        assert.ok(models.includes('stored-model'));
    });

    test('a provider that never answers ends with 504 after the configured timeout', async () => {
        const started = Date.now();
        const response = await chat(gateway, 'stored-model');
        assert.equal(response.status, 504);
        assert.equal((await response.json()).error.code, 'upstream_timeout');
        assert.ok(Date.now() - started < 5000);
    });
});

describe('gateway with an unreadable stored registry', () => {
    let gateway;
    let directory;

    before(async () => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-test-'));
        const file = path.join(directory, 'config.json');
        fs.writeFileSync(file, '{"providers": {"leak-me-123": ');
        gateway = await startGateway({ GATEWAY_CONFIG_FILE: file });
    });
    after(() => {
        gateway.stop();
        fs.rmSync(directory, { recursive: true, force: true });
    });

    test('starts with the mock models only and does not print the file', async () => {
        const health = await (await fetch(`${gateway.url}/healthz`)).json();
        assert.deepEqual(health.upstreamModels, []);
        assert.ok(gateway.output().includes('config ignored'));
        assert.ok(!gateway.output().includes('leak-me-123'));
    });
});

describe('endpoint policy (no insecure upstream flag)', () => {
    let gateway;
    let directory;

    before(async () => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-test-'));
        gateway = await startGateway({
            GATEWAY_ADMIN_KEY: ADMIN_KEY,
            GATEWAY_CONFIG_FILE: path.join(directory, 'config.json')
        });
    });
    after(() => {
        gateway.stop();
        fs.rmSync(directory, { recursive: true, force: true });
    });

    test('plain http endpoints are refused', async () => {
        const response = await admin(gateway, 'PUT', '/admin/config', {
            providers: { p: { baseUrl: 'http://api.example.com/v1', keyEnv: 'EXAMPLE_API_KEY' } },
            models: []
        });
        assert.equal(response.status, 400);
        assert.match((await response.json()).error.message, /https/);
    });

    test('an https endpoint is accepted and normalized', async () => {
        const response = await admin(gateway, 'PUT', '/admin/config', {
            providers: {
                openrouter: { baseUrl: 'https://openrouter.ai/api/v1/', keyEnv: 'OPENROUTER_API_KEY' },
                yandex: { baseUrl: 'https://ai.api.cloud.yandex.net/v1', keyEnv: 'YANDEX_API_KEY', authScheme: 'Api-Key', headers: { 'OpenAI-Project': 'b1g-folder' } }
            },
            models: [
                { id: 'medoed-default', provider: 'openrouter', upstream: 'openai/gpt-4o-mini' },
                { id: 'yandexgpt', provider: 'yandex', upstream: 'gpt://b1g-folder/yandexgpt/latest' }
            ]
        });
        assert.equal(response.status, 200);
        const view = await response.json();
        assert.equal(view.config.providers.openrouter.baseUrl, 'https://openrouter.ai/api/v1');
        assert.equal(view.config.providers.openrouter.authScheme, 'Bearer');
        assert.deepEqual(view.keys, { OPENROUTER_API_KEY: false, YANDEX_API_KEY: false });
    });
});

describe('yandex-cls classifier', () => {
    let server;
    let gateway;
    let directory;
    const seen = { cls: [], chat: [] };

    before(async () => {
        server = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', chunk => chunks.push(chunk));
            req.on('end', () => {
                const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
                const json = (status, payload) => {
                    res.writeHead(status, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(payload));
                };
                if (req.url === '/v1/chat/completions') {
                    seen.chat.push(body.model);
                    json(200, { id: 'c', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }] });
                    return;
                }
                if (req.url === '/api/alpha/decisions') {
                    seen.cls.push({ url: req.url, authorization: req.headers.authorization, body });
                    json(200, {
                        answers: {
                            label: {
                                type: 'choice', choice: 'code', confidence: 0.8,
                                probabilities: { chat: 0.1, code: 0.9 }
                            }
                        }
                    });
                    return;
                }
                if (!['/foundationModels/v1/textClassification', '/foundationModels/v1/fewShotTextClassification'].includes(req.url)) {
                    json(404, {});
                    return;
                }
                seen.cls.push({ url: req.url, authorization: req.headers.authorization, body });
                const answers = {
                    code: () => json(200, { predictions: [{ label: 'chat', confidence: 0.1 }, { label: 'code', confidence: 0.9 }] }),
                    weak: () => json(200, { predictions: [{ label: 'code', confidence: 0.2 }] }),
                    alien: () => json(200, { predictions: [{ label: 'poetry', confidence: 0.95 }] }),
                    bad: () => json(200, { result: 1 }),
                    limited: () => json(429, { message: 'slow' }),
                    denied: () => json(401, { message: 'no' }),
                    boom: () => json(500, { message: 'down' }),
                    ping: () => json(200, { predictions: [{ label: 'chat', confidence: 0.5 }] })
                };
                answers[body.text]?.();
            });
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const base = `http://127.0.0.1:${server.address().port}/v1`;
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-cls-'));
        gateway = await startGateway({
            GATEWAY_ADMIN_KEY: ADMIN_KEY,
            GATEWAY_CONFIG_FILE: path.join(directory, 'config.json'),
            GATEWAY_ALLOW_INSECURE_UPSTREAM: '1',
            GATEWAY_UPSTREAM_TIMEOUT_MS: '500',
            FAKE_PROVIDER_API_KEY: PROVIDER_KEY
        });
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            providers: { y: { baseUrl: base, keyEnv: 'FAKE_PROVIDER_API_KEY', authScheme: 'Api-Key' } },
            models: [
                { id: 'coder', provider: 'y', upstream: 'gpt://f/coder' },
                { id: 'talker', provider: 'y', upstream: 'gpt://f/talker' },
                { id: 'router', provider: 'y', upstream: 'cls://f/yandexgpt-lite' }
            ],
            classifier: { model: 'router', labels: { code: 'coder', chat: 'talker' }, minConfidence: 0.5 }
        });
        assert.equal(saved.status, 200);
    });
    after(() => {
        gateway.stop();
        server.closeAllConnections();
        server.close();
        fs.rmSync(directory, { recursive: true, force: true });
    });

    const auto = text => fetch(`${gateway.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: text }] })
    });

    test('transport is derived and the classifier survives save and reload', async () => {
        const view = await (await admin(gateway, 'GET', '/admin/config')).json();
        assert.deepEqual(view.config.models.map(model => model.transport), ['openai', 'openai', 'yandex-cls']);
        assert.equal(view.config.classifier.model, 'router');
        assert.deepEqual(view.config.classifier.labels, { code: 'coder', chat: 'talker' });
    });

    test('invalid classifier references are rejected', async () => {
        const base = (await (await admin(gateway, 'GET', '/admin/config')).json()).config;
        for (const classifier of [
            { model: 'coder', labels: {} },
            { model: 'router', labels: { code: 'router' } },
            { model: 'router', labels: { code: 'missing' } },
            { model: 'router', labels: {}, minConfidence: 2 }
        ]) {
            const response = await admin(gateway, 'PUT', '/admin/config', { ...base, classifier });
            assert.equal(response.status, 400);
        }
    });

    test('auto routes by label through the Yandex classification endpoint', async () => {
        const response = await auto('code');
        assert.equal(response.status, 200);
        assert.equal(seen.chat.at(-1), 'gpt://f/coder');
        const call = seen.cls.at(-1);
        assert.deepEqual(call.body, { modelUri: 'cls://f/yandexgpt-lite', text: 'code' });
        assert.equal(call.authorization, `Api-Key ${PROVIDER_KEY}`);
    });

    test('unknown label, low confidence and bad shape are explicit errors without a fallback', async () => {
        const before = seen.chat.length;
        const expected = { alien: 'classifier_label_unknown', weak: 'classifier_low_confidence', bad: 'classifier_invalid_response' };
        for (const [text, code] of Object.entries(expected)) {
            const response = await auto(text);
            assert.notEqual(response.status, 200);
            assert.equal((await response.json()).error.code, code);
        }
        assert.equal(seen.chat.length, before);
    });

    test('provider errors and timeout map to gateway errors', async () => {
        const expected = { denied: [502, 'upstream_auth_failed'], limited: [429, 'upstream_rate_limited'], boom: [502, 'upstream_error'], hang: [504, 'upstream_timeout'] };
        for (const [text, [status, code]] of Object.entries(expected)) {
            const response = await auto(text);
            assert.equal(response.status, status);
            assert.equal((await response.json()).error.code, code);
        }
    });

    test('an explicit model never calls the classifier', async () => {
        const calls = seen.cls.length;
        const response = await fetch(`${gateway.url}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'talker', messages: [{ role: 'user', content: 'code' }] })
        });
        assert.equal(response.status, 200);
        assert.equal(seen.cls.length, calls);
    });

    test('admin test and classify work for the cls model', async () => {
        const probe = await (await admin(gateway, 'POST', '/admin/test', { model: 'router' })).json();
        assert.equal(probe.ok, true);
        const result = await (await admin(gateway, 'POST', '/admin/classify', { text: 'code' })).json();
        assert.equal(result.routed.modelId, 'coder');
        assert.equal(result.problem, null);
    });

    test('a classifier named by provider and URI needs no registered model', async () => {
        const base = (await (await admin(gateway, 'GET', '/admin/config')).json()).config;
        const models = base.models.filter(model => model.transport === 'openai');
        const classifier = { provider: 'y', upstream: 'cls://f/direct', labels: { code: 'coder', chat: 'talker' }, minConfidence: 0.5 };
        const saved = await admin(gateway, 'PUT', '/admin/config', { ...base, models, classifier });
        assert.equal(saved.status, 200);
        const view = (await saved.json()).config;
        assert.deepEqual(view.classifier, { model: '', ...classifier });
        assert.deepEqual(view.models.map(model => model.id), ['coder', 'talker']);

        const listed = await (await fetch(`${gateway.url}/v1/models`)).json();
        assert.equal(listed.data.some(entry => /cls|classifier|direct/.test(entry.id)), false, 'the classifier is not a listed model');

        const response = await auto('code');
        assert.equal(response.status, 200);
        assert.equal(seen.chat.at(-1), 'gpt://f/coder');
        const call = seen.cls.at(-1);
        assert.deepEqual(call.body, { modelUri: 'cls://f/direct', text: 'code' });
        assert.equal(call.authorization, `Api-Key ${PROVIDER_KEY}`);

        const result = await (await admin(gateway, 'POST', '/admin/classify', { text: 'code' })).json();
        assert.equal(result.routed.modelId, 'coder');
        assert.equal(result.problem, null);
    });

    test('the direct classifier is read back from the stored file', async () => {
        const second = await startGateway({
            GATEWAY_ADMIN_KEY: ADMIN_KEY,
            GATEWAY_CONFIG_FILE: path.join(directory, 'config.json'),
            GATEWAY_ALLOW_INSECURE_UPSTREAM: '1',
            FAKE_PROVIDER_API_KEY: PROVIDER_KEY
        });
        try {
            const view = await (await admin(second, 'GET', '/admin/config')).json();
            assert.equal(view.config.classifier.provider, 'y');
            assert.equal(view.config.classifier.upstream, 'cls://f/direct');
            assert.deepEqual(view.config.classifier.labels, { code: 'coder', chat: 'talker' });
        } finally {
            second.stop();
        }
    });

    test('invalid direct classifier settings are rejected and change nothing', async () => {
        const base = (await (await admin(gateway, 'GET', '/admin/config')).json()).config;
        for (const classifier of [
            { provider: 'y', upstream: 'gpt://f/coder', labels: {} },
            { provider: 'y', upstream: 'cls://', labels: {} },
            { provider: 'y', upstream: 'cls://f/two words', labels: {} },
            { provider: 'missing', upstream: 'cls://f/direct', labels: {} },
            { upstream: 'cls://f/direct', labels: {} },
            { provider: 'y', labels: {} }
        ]) {
            const response = await admin(gateway, 'PUT', '/admin/config', { ...base, classifier });
            assert.equal(response.status, 400, JSON.stringify(classifier));
        }
        const models = [...base.models, { id: 'router', provider: 'y', upstream: 'cls://f/yandexgpt-lite' }];
        const both = await admin(gateway, 'PUT', '/admin/config', {
            ...base, models, classifier: { model: 'router', provider: 'y', upstream: 'cls://f/direct', labels: {} }
        });
        assert.equal(both.status, 400);
        assert.match((await both.json()).error.message, /not both/);
        const view = (await (await admin(gateway, 'GET', '/admin/config')).json()).config;
        assert.equal(view.classifier.upstream, 'cls://f/direct');
        assert.deepEqual(view.models.map(model => model.id), ['coder', 'talker']);
    });

    test('an OpenRouter decision model id is accepted and called at /api/alpha/decisions', async () => {
        const base = (await (await admin(gateway, 'GET', '/admin/config')).json()).config;
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...base,
            providers: {
                ...base.providers,
                openrouter: { baseUrl: base.providers.y.baseUrl, keyEnv: 'FAKE_PROVIDER_API_KEY', authScheme: 'Bearer' }
            },
            classifier: {
                provider: 'openrouter',
                upstream: 'perplexity/pplx-decider-flash-v1.2',
                taskDescription: 'Pick a label',
                labels: { code: 'coder', chat: 'talker' },
                minConfidence: 0.5
            }
        });
        const raw = await saved.text();
        assert.equal(saved.status, 200, raw);
        const response = await auto('code');
        assert.equal(response.status, 200);
        const call = seen.cls.at(-1);
        assert.equal(call.url, '/api/alpha/decisions');
        assert.equal(call.body.model, 'perplexity/pplx-decider-flash-v1.2');
        assert.equal(call.body.state.text, 'code');
        assert.equal(call.body.questions.label.instructions, 'Pick a label');
        assert.deepEqual(call.body.questions.label.criteria, { code: null, chat: null });
        assert.equal(call.authorization, `Bearer ${PROVIDER_KEY}`);
        const restored = await admin(gateway, 'PUT', '/admin/config', base);
        assert.equal(restored.status, 200);
    });

    test('a task description makes it a prompt-based classifier: few-shot endpoint, the task and the labels in the body', async () => {
        const base = (await (await admin(gateway, 'GET', '/admin/config')).json()).config;
        const classifier = {
            provider: 'y', upstream: 'cls://f/prompt', taskDescription: '  Decide: code or chat  ',
            labels: { code: 'coder', chat: 'talker' }, minConfidence: 0.5
        };
        const saved = await admin(gateway, 'PUT', '/admin/config', { ...base, classifier });
        assert.equal(saved.status, 200);
        assert.equal((await saved.json()).config.classifier.taskDescription, 'Decide: code or chat');

        const response = await auto('code');
        assert.equal(response.status, 200);
        assert.equal(seen.chat.at(-1), 'gpt://f/coder');
        const call = seen.cls.at(-1);
        assert.equal(call.url, '/foundationModels/v1/fewShotTextClassification');
        assert.deepEqual(call.body, {
            modelUri: 'cls://f/prompt', text: 'code', taskDescription: 'Decide: code or chat', labels: ['code', 'chat']
        });
        assert.equal(call.authorization, `Api-Key ${PROVIDER_KEY}`);

        const result = await (await admin(gateway, 'POST', '/admin/classify', { text: 'code' })).json();
        assert.equal(result.routed.modelId, 'coder');
        assert.equal(seen.cls.at(-1).url, '/foundationModels/v1/fewShotTextClassification');
    });

    test('the older registered cls:// model is asked the same prompt-based way', async () => {
        const base = (await (await admin(gateway, 'GET', '/admin/config')).json()).config;
        const models = [...base.models, { id: 'router', provider: 'y', upstream: 'cls://f/yandexgpt-lite' }];
        const classifier = { model: 'router', taskDescription: 'Decide', labels: { code: 'coder' }, minConfidence: 0.5 };
        const saved = await admin(gateway, 'PUT', '/admin/config', { ...base, models, classifier });
        assert.equal(saved.status, 200);
        assert.equal((await auto('code')).status, 200);
        const call = seen.cls.at(-1);
        assert.equal(call.url, '/foundationModels/v1/fewShotTextClassification');
        assert.deepEqual(call.body, { modelUri: 'cls://f/yandexgpt-lite', text: 'code', taskDescription: 'Decide', labels: ['code'] });
    });

    test('a prompt-based classifier without labels fails clearly and calls nothing', async () => {
        const base = (await (await admin(gateway, 'GET', '/admin/config')).json()).config;
        const classifier = { provider: 'y', upstream: 'cls://f/prompt', taskDescription: 'Decide', labels: {} };
        assert.equal((await admin(gateway, 'PUT', '/admin/config', { ...base, classifier })).status, 200);
        const calls = seen.cls.length;
        const response = await auto('code');
        assert.equal(response.status, 503);
        assert.equal((await response.json()).error.code, 'classifier_no_labels');
        assert.equal(seen.cls.length, calls);
    });

    test('an empty task description is not stored; a bad one is rejected and changes nothing', async () => {
        const base = (await (await admin(gateway, 'GET', '/admin/config')).json()).config;
        const classifier = { provider: 'y', upstream: 'cls://f/direct', labels: { code: 'coder' } };
        const plain = await (await admin(gateway, 'PUT', '/admin/config', { ...base, classifier: { ...classifier, taskDescription: '   ' } })).json();
        assert.equal(Object.hasOwn(plain.config.classifier, 'taskDescription'), false);
        for (const taskDescription of [42, 'x'.repeat(1001), 'bad\u0000text', 'bad\rtext']) {
            const response = await admin(gateway, 'PUT', '/admin/config', { ...base, classifier: { ...classifier, taskDescription } });
            assert.equal(response.status, 400, JSON.stringify(taskDescription).slice(0, 40));
            assert.match((await response.json()).error.message, /taskDescription/);
        }
        const view = (await (await admin(gateway, 'GET', '/admin/config')).json()).config;
        assert.equal(Object.hasOwn(view.classifier, 'taskDescription'), false);
        const multiline = await admin(gateway, 'PUT', '/admin/config', { ...base, classifier: { ...classifier, taskDescription: 'one\n\ttwo' } });
        assert.equal(multiline.status, 200);
    });

    describe('Classification URL against the mode of the classifier', () => {
        const labels = { code: 'coder', chat: 'talker' };
        const fineTuned = { provider: 'y', upstream: 'cls://f/direct', labels, minConfidence: 0.5 };
        const promptBased = { ...fineTuned, upstream: 'cls://f/prompt', taskDescription: 'Decide: code or chat' };
        const stored = async () => (await (await admin(gateway, 'GET', '/admin/config')).json()).config;
        const urls = base => {
            const origin = new URL(base.providers.y.baseUrl).origin;
            return {
                fineTuned: `${origin}/foundationModels/v1/textClassification`,
                fewShot: `${origin}/foundationModels/v1/fewShotTextClassification`,
                custom: `${origin}/custom/classify`
            };
        };
        const save = (base, clsUrl, classifier, models = base.models) => admin(gateway, 'PUT', '/admin/config', {
            ...base, models, providers: { ...base.providers, y: { ...base.providers.y, clsUrl } }, classifier
        });

        test('the other mode is refused on save with a reason, in both directions, and nothing changes', async () => {
            const base = await stored();
            const link = urls(base);
            const promptOnFineTuned = await save(base, link.fineTuned, promptBased);
            assert.equal(promptOnFineTuned.status, 400);
            assert.match((await promptOnFineTuned.json()).error.message, /\/textClassification \(fine-tuned classifier\).*Task description is set/);
            const fineTunedOnFewShot = await save(base, link.fewShot, fineTuned);
            assert.equal(fineTunedOnFewShot.status, 400);
            assert.match((await fineTunedOnFewShot.json()).error.message, /\/fewShotTextClassification \(prompt-based classifier\).*Task description is empty/);

            const models = [...base.models.filter(model => model.id !== 'router'), { id: 'router', provider: 'y', upstream: 'cls://f/yandexgpt-lite' }];
            const olderForm = await save(base, link.fewShot, { model: 'router', labels: { code: 'coder' } }, models);
            assert.equal(olderForm.status, 400, 'the older registered form is judged by the provider of its model');
            assert.match((await olderForm.json()).error.message, /Task description is empty/);
            assert.deepEqual(await stored(), base);
        });

        test('the same mode, a custom URL and no URL are saved, and the endpoint is used as set', async () => {
            const base = await stored();
            const link = urls(base);
            for (const [clsUrl, classifier] of [
                [link.fineTuned, fineTuned], [link.fewShot, promptBased],
                [link.custom, fineTuned], [link.custom, promptBased],
                [undefined, fineTuned], [undefined, promptBased]
            ]) {
                const response = await save(base, clsUrl, classifier);
                assert.equal(response.status, 200, `${clsUrl} ${classifier.taskDescription ?? 'fine-tuned'}`);
            }

            assert.equal((await save(base, link.fewShot, promptBased)).status, 200);
            assert.equal((await auto('code')).status, 200);
            assert.equal(seen.cls.at(-1).url, '/foundationModels/v1/fewShotTextClassification');
            assert.equal(seen.cls.at(-1).body.taskDescription, 'Decide: code or chat');

            assert.equal((await save(base, link.fineTuned, fineTuned)).status, 200);
            assert.equal((await auto('code')).status, 200);
            assert.equal(seen.cls.at(-1).url, '/foundationModels/v1/textClassification');
            assert.deepEqual(seen.cls.at(-1).body, { modelUri: 'cls://f/direct', text: 'code' });
            assert.equal((await admin(gateway, 'PUT', '/admin/config', base)).status, 200);
        });

        test('a stored mismatch still loads, the classifier then fails clearly without calling the provider, and a save of it is refused', async () => {
            const base = await stored();
            const link = urls(base);
            const mismatch = {
                ...base, providers: { ...base.providers, y: { ...base.providers.y, clsUrl: link.fewShot } }, classifier: fineTuned
            };
            const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-cls-mode-'));
            fs.writeFileSync(path.join(folder, 'config.json'), JSON.stringify(mismatch));
            const old = await startGateway({
                GATEWAY_ADMIN_KEY: ADMIN_KEY,
                GATEWAY_CONFIG_FILE: path.join(folder, 'config.json'),
                GATEWAY_ALLOW_INSECURE_UPSTREAM: '1',
                GATEWAY_UPSTREAM_TIMEOUT_MS: '500',
                FAKE_PROVIDER_API_KEY: PROVIDER_KEY
            });
            try {
                const view = (await (await admin(old, 'GET', '/admin/config')).json()).config;
                assert.equal(view.classifier.upstream, 'cls://f/direct');
                assert.equal(view.providers.y.clsUrl, link.fewShot);

                const calls = seen.cls.length;
                const routed = await fetch(`${old.url}/v1/chat/completions`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'code' }] })
                });
                assert.equal(routed.status, 503);
                const failure = (await routed.json()).error;
                assert.equal(failure.code, 'classifier_misconfigured');
                assert.match(failure.message, /Task description is empty/);
                const classified = await admin(old, 'POST', '/admin/classify', { text: 'code' });
                assert.equal(classified.status, 503);
                assert.equal((await classified.json()).error.code, 'classifier_misconfigured');
                assert.equal(seen.cls.length, calls, 'nothing was sent to the provider');

                const refused = await admin(old, 'PUT', '/admin/config', mismatch);
                assert.equal(refused.status, 400);
                const fixed = await admin(old, 'PUT', '/admin/config', { ...mismatch, classifier: promptBased });
                assert.equal(fixed.status, 200, 'filling in the task description fixes it');
            } finally {
                old.stop();
                fs.rmSync(folder, { recursive: true, force: true });
            }
        });
    });

    test('a config saved without a classifier gets the defaults', async () => {
        const base = (await (await admin(gateway, 'GET', '/admin/config')).json()).config;
        const { classifier, ...old } = base;
        const view = await (await admin(gateway, 'PUT', '/admin/config', old)).json();
        assert.deepEqual(view.config.classifier, { model: '', provider: '', upstream: '', labels: {}, minConfidence: 0.5 });
        const response = await auto('code');
        assert.equal(response.status, 503);
        assert.equal((await response.json()).error.code, 'classifier_not_configured');
    });
});

describe('actual service tier in usage footers', () => {
    let provider;
    let gateway;
    let directory;

    before(async () => {
        provider = await startProvider();
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-tier-'));
        gateway = await startGateway({ GATEWAY_ADMIN_KEY: ADMIN_KEY, GATEWAY_CONFIG_FILE: path.join(directory, 'config.json'), GATEWAY_ALLOW_INSECURE_UPSTREAM: '1', FAKE_PROVIDER_API_KEY: PROVIDER_KEY });
        const response = await admin(gateway, 'PUT', '/admin/config', {
            providers: { fake: { baseUrl: `http://127.0.0.1:${provider.port}/v1`, keyEnv: 'FAKE_PROVIDER_API_KEY' } },
            models: ['flex', 'default', 'none', 'fallback'].map(id => ({ id, provider: 'fake', upstream: `upstream/tier-${id}`, serviceTier: 'flex', fallbackToStandard: true })),
            billing: { showUsageFooter: true }
        });
        assert.equal(response.status, 200);
    });
    after(() => {
        gateway.stop();
        provider.stop();
        fs.rmSync(directory, { recursive: true, force: true });
    });

    for (const stream of [false, true]) {
        for (const [model, expected] of [['flex', 'flex'], ['default', 'default'], ['none', undefined], ['fallback', 'default']]) {
            test(`${stream ? 'stream' : 'JSON'} reports only confirmed tier for ${model}`, async () => {
                const start = provider.state.requests.length;
                const response = await chat(gateway, model, { stream });
                assert.equal(response.status, 200);
                const text = stream
                    ? (await readSse(response)).filter(event => event !== '[DONE]').map(event => JSON.parse(event).choices?.[0]?.delta?.reasoning || '').join('')
                    : (await response.json()).choices[0].message.content;
                assert.ok(text.includes(`*${model}${expected ? ` (${expected})` : ''} · in 3 · out 2`), text);
                if (model === 'fallback') {
                    const requests = provider.state.requests.slice(start);
                    assert.equal(requests.length, 2);
                    assert.equal(requests[0].body.service_tier, 'flex');
                    assert.equal(Object.hasOwn(requests[1].body, 'service_tier'), false);
                }
            });
        }
    }
});

describe('reasoning effort of a model', () => {
    let provider;
    let gateway;
    let directory;
    let configFile;

    const registry = models => ({
        providers: { fake: { baseUrl: `http://127.0.0.1:${provider.port}/v1`, keyEnv: 'FAKE_PROVIDER_API_KEY' } },
        models
    });
    const models = () => [
        { id: 'quiet', provider: 'fake', upstream: 'upstream/ok', reasoningEffort: 'none' },
        { id: 'plain', provider: 'fake', upstream: 'upstream/ok' }
    ];
    const startOn = file => startGateway({
        GATEWAY_ADMIN_KEY: ADMIN_KEY,
        GATEWAY_CONFIG_FILE: file,
        GATEWAY_ALLOW_INSECURE_UPSTREAM: '1',
        FAKE_PROVIDER_API_KEY: PROVIDER_KEY
    });
    // Both models share one provider model name, so the last request is the one just sent.
    const sentBody = () => provider.lastFor('upstream/ok').body;
    const viewOf = async target => (await (await admin(target, 'GET', '/admin/config')).json()).config;

    before(async () => {
        provider = await startProvider();
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-effort-'));
        configFile = path.join(directory, 'config.json');
        gateway = await startOn(configFile);
        assert.equal((await admin(gateway, 'PUT', '/admin/config', registry(models()))).status, 200);
    });
    after(() => {
        gateway.stop();
        provider.stop();
        fs.rmSync(directory, { recursive: true, force: true });
    });

    test('the saved effort is added to the request, streaming or not; a model without one is forwarded as sent', async () => {
        await (await chat(gateway, 'quiet')).text();
        assert.equal(sentBody().reasoning_effort, 'none');
        assert.equal(sentBody().model, 'upstream/ok');

        const streamed = await chat(gateway, 'quiet', { stream: true });
        assert.deepEqual((await readSse(streamed)).at(-1), '[DONE]');
        assert.equal(sentBody().reasoning_effort, 'none');

        await (await chat(gateway, 'plain')).text();
        assert.equal(Object.hasOwn(sentBody(), 'reasoning_effort'), false);
    });

    test('an effort chosen by the client wins over the saved one', async () => {
        await (await chat(gateway, 'quiet', { reasoning_effort: 'high' })).text();
        assert.equal(sentBody().reasoning_effort, 'high');

        await (await chat(gateway, 'quiet', { reasoning: { effort: 'low' } })).text();
        assert.deepEqual(sentBody().reasoning, { effort: 'low' });
        assert.equal(Object.hasOwn(sentBody(), 'reasoning_effort'), false);
    });

    test('the admin test button sends the saved effort', async () => {
        const probe = await (await admin(gateway, 'POST', '/admin/test', { model: 'quiet' })).json();
        assert.equal(probe.ok, true);
        assert.equal(sentBody().reasoning_effort, 'none');
        assert.equal(sentBody().max_tokens, 16);
    });

    test('an unknown value is refused with 400 and changes nothing', async () => {
        const cases = {
            'unknown word': 'minimal',
            'wrong case': 'NONE',
            'a number': 3,
            'a boolean': true,
            'an object': { level: 'none' }
        };
        for (const [name, reasoningEffort] of Object.entries(cases)) {
            const response = await admin(gateway, 'PUT', '/admin/config', registry([{ ...models()[0], reasoningEffort }]));
            assert.equal(response.status, 400, name);
            assert.match((await response.json()).error.message, /reasoningEffort/, name);
        }
        const classifierModel = await admin(gateway, 'PUT', '/admin/config',
            registry([{ id: 'router', provider: 'fake', upstream: 'cls://f/model', reasoningEffort: 'none' }]));
        assert.equal(classifierModel.status, 400);
        assert.match((await classifierModel.json()).error.message, /generation models only/);

        const view = await viewOf(gateway);
        assert.deepEqual(view.models.map(model => [model.id, model.reasoningEffort]), [['quiet', 'none'], ['plain', '']]);
    });

    test('the effort survives saving and is read back from the stored file', async () => {
        const stored = JSON.parse(fs.readFileSync(configFile, 'utf8'));
        assert.deepEqual(stored.models.map(model => [model.id, model.reasoningEffort]), [['quiet', 'none'], ['plain', '']]);

        const second = await startOn(configFile);
        try {
            const view = await viewOf(second);
            assert.deepEqual(view.models.map(model => [model.id, model.reasoningEffort]), [['quiet', 'none'], ['plain', '']]);
            await (await chat(second, 'quiet')).text();
            assert.equal(sentBody().reasoning_effort, 'none');
        } finally {
            second.stop();
        }
    });

    test('a stored file from before the setting loads with the default and sends nothing extra', async () => {
        const oldFile = path.join(directory, 'old.json');
        fs.writeFileSync(oldFile, JSON.stringify({
            version: 1,
            providers: registry([]).providers,
            models: [{ id: 'legacy', provider: 'fake', upstream: 'upstream/ok', transport: 'openai' }],
            updatedAt: '2026-01-01T00:00:00.000Z'
        }));
        const third = await startOn(oldFile);
        try {
            const view = await viewOf(third);
            assert.deepEqual(view.models.map(model => [model.id, model.reasoningEffort]), [['legacy', '']]);
            await (await chat(third, 'legacy')).text();
            assert.equal(Object.hasOwn(sentBody(), 'reasoning_effort'), false);
        } finally {
            third.stop();
        }
    });

    test('clearing the setting stops sending it', async () => {
        const cleared = models().map(model => ({ ...model, reasoningEffort: '' }));
        const saved = await admin(gateway, 'PUT', '/admin/config', registry(cleared));
        assert.equal(saved.status, 200);
        await (await chat(gateway, 'quiet')).text();
        assert.equal(Object.hasOwn(sentBody(), 'reasoning_effort'), false);
    });
});

describe('smartPipeline multi-model routing', () => {
    let provider;
    let gateway;
    let directory;
    let configFile;

    before(async () => {
        provider = await startProvider();
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-smart-'));
        configFile = path.join(directory, 'config.json');
        gateway = await startGateway({
            GATEWAY_ADMIN_KEY: ADMIN_KEY,
            GATEWAY_CONFIG_FILE: configFile,
            GATEWAY_ALLOW_INSECURE_UPSTREAM: '1',
            FAKE_PROVIDER_API_KEY: PROVIDER_KEY
        });
    });
    after(() => {
        gateway.stop();
        provider.stop();
        fs.rmSync(directory, { recursive: true, force: true });
    });

    const baseRegistry = () => ({
        providers: { fake: { baseUrl: `http://127.0.0.1:${provider.port}/v1`, keyEnv: 'FAKE_PROVIDER_API_KEY' } },
        models: [
            { id: 'cheap-scout', provider: 'fake', upstream: 'upstream/ok', reasoningEffort: 'none' },
            { id: 'mid-planner', provider: 'fake', upstream: 'upstream/ok', reasoningEffort: 'low' },
            { id: 'strong-coder', provider: 'fake', upstream: 'upstream/ok', reasoningEffort: 'high' }
        ]
    });

    test('validates smartPipeline and routes scout, prep and final phases', async () => {
        const disabled = await chat(gateway, 'smart');
        assert.equal(disabled.status, 503);
        assert.equal((await disabled.json()).error.code, 'smart_pipeline_not_configured');

        const missingRole = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            smartPipeline: { enabled: true, allowedModels: ['cheap-scout'], defaults: { scout: 'cheap-scout', prep: '', final: 'strong-coder' } }
        });
        assert.equal(missingRole.status, 400);
        assert.match((await missingRole.json()).error.message, /smartPipeline\.defaults\.prep/);

        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(saved.status, 200);
        const modelsResp = await (await fetch(`${gateway.url}/v1/models`)).json();
        assert.equal(modelsResp.smartPipeline.enabled, true);
        assert.deepEqual(modelsResp.smartPipeline.defaults, {
            scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder'
        });

        // 1. Reading logs -> scout (reasoning_effort: none)
        assert.equal((await chat(gateway, 'smart', {
            messages: [{ role: 'user', content: 'read the docker logs and find the error' }]
        })).status, 200);
        assert.equal(provider.lastFor('upstream/ok').body.reasoning_effort, 'none');

        // 2. Prep starts at low effort. A reply without a question continues to final.
        const planCallsBefore = provider.state.requests.length;
        assert.equal((await chat(gateway, 'smart', {
            messages: [{ role: 'user', content: 'build an architecture plan for this module' }]
        })).status, 200);
        const planCalls = provider.state.requests.slice(planCallsBefore).filter(request => request.body.model === 'upstream/ok'
            && !String(request.body.messages?.[0]?.content || '').includes('medoed-intent'));
        assert.equal(planCalls[0].body.reasoning_effort, 'low');
        assert.equal(planCalls.some(call => call.body.reasoning_effort === 'high'), true);

        // 3. A code task starts on prep. Prose without a question is the packet for final.
        const codeCallsBefore = provider.state.requests.length;
        assert.equal((await chat(gateway, 'smart', {
            messages: [{ role: 'user', content: 'refactor the handler in server.mjs' }]
        })).status, 200);
        const codeCalls = provider.state.requests.slice(codeCallsBefore).filter(request => request.body.model === 'upstream/ok'
            && !String(request.body.messages?.[0]?.content || '').includes('medoed-intent'));
        assert.equal(codeCalls[0].body.reasoning_effort, 'low');
        assert.equal(codeCalls.some(call => call.body.reasoning_effort === 'high'), true);

        // 4. Post-edit starts on scout, then the prose goes to prep and final. Scout does not end the turn.
        const postEditBefore = provider.state.requests.length;
        assert.equal((await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'refactor the handler' },
                { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'edit_file', arguments: '{}' } }] },
                { role: 'tool', tool_call_id: 'c1', content: 'File edited' }
            ]
        })).status, 200);
        const postEditCalls = provider.state.requests.slice(postEditBefore).filter(request => request.body.model === 'upstream/ok');
        assert.equal(postEditCalls[0].body.reasoning_effort, 'none');
        assert.equal(postEditCalls.some(call => call.body.reasoning_effort === 'high'), true);

        // 5. User custom model selection within allowedModels works; unknown model falls back to default
        assert.equal((await chat(gateway, 'smart:final', {
            smart_models: { final: 'mid-planner' },
            messages: [{ role: 'user', content: 'apply change' }]
        })).status, 200);
        const chosen = [...provider.state.requests].reverse().find(request => request.body.reasoning_effort === 'low');
        assert.equal(chosen.body.reasoning_effort, 'low');
        assert.equal(Object.hasOwn(chosen.body, 'smart_models'), false);

        // 6. Developer role is normalized to leading system messages and tool description defaults to string
        assert.equal((await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'read the logs' },
                { role: 'developer', content: 'system rule' }
            ],
            tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }]
        })).status, 200);
        const lastSent = provider.lastFor('upstream/ok').body;
        assert.deepEqual(lastSent.messages.map(m => m.role), ['system', 'user']);
        assert.equal(lastSent.tools[0].function.description, 'read_file');

        const bigResult = 'Z'.repeat(9000);
        assert.equal((await chat(gateway, 'smart:final', {
            messages: [
                { role: 'user', content: 'read the file' },
                { role: 'assistant', content: null, tool_calls: [
                    { id: 'r1', type: 'function', function: { name: 'getFileContent', arguments: '{}' } },
                    { id: 'r2', type: 'function', function: { name: 'searchSymbols', arguments: '{}' } }
                ] },
                { role: 'tool', tool_call_id: 'r1', content: bigResult },
                { role: 'tool', tool_call_id: 'r2', content: bigResult }
            ]
        })).status, 200);
        const cappedBody = [...provider.state.requests].reverse().find(request => request.body.messages?.some(message => message.tool_call_id === 'r1')).body;
        const fileResult = cappedBody.messages.find(message => message.tool_call_id === 'r1');
        const symbolResult = cappedBody.messages.find(message => message.tool_call_id === 'r2');
        assert.equal(fileResult.content, bigResult);
        assert.equal(symbolResult.content, bigResult);

        // 7. Usage & cost footer in streaming and non-streaming responses, plus stripping from history
        const withBilling = await admin(gateway, 'PUT', '/admin/config', {
            providers: baseRegistry().providers,
            models: [
                { id: 'cheap-scout', provider: 'fake', upstream: 'upstream/ok', reasoningEffort: 'none', costIn: 200, costOut: 300, costCache: 50, costCurrency: 'RUB' },
                { id: 'mid-planner', provider: 'fake', upstream: 'upstream/ok', reasoningEffort: 'low', costIn: 0.3, costOut: 0.3, costCache: 0.3, costCurrency: 'RUB' },
                { id: 'strong-coder', provider: 'fake', upstream: 'upstream/ok', reasoningEffort: 'high', costIn: 0.3, costOut: 0.5, costCache: 0.075, costCurrency: 'RUB' }
            ],
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            },
            billing: { usdToRubRate: 100, showUsageFooter: true }
        });
        assert.equal(withBilling.status, 200);

        const nonStreamResp = await chat(gateway, 'smart:scout', {
            messages: [{ role: 'user', content: 'read logs' }]
        });
        assert.equal(nonStreamResp.status, 200);
        assert.equal(nonStreamResp.headers.get('x-medoed-model'), 'cheap-scout');
        assert.equal(nonStreamResp.headers.get('x-medoed-role'), 'scout');
        const nonStreamJson = await nonStreamResp.json();
        assert.match(nonStreamJson.choices[0].message.content, /real reply\n\n---\n\*scout · cheap-scout · in 3 · out 2 · \$0\.012\*\n\n$/);

        const streamResp = await chat(gateway, 'smart:scout', {
            stream: true,
            messages: [
                { role: 'user', content: 'read logs' },
                { role: 'assistant', content: nonStreamJson.choices[0].message.content },
                { role: 'user', content: 'read more logs' }
            ]
        });
        assert.equal(streamResp.status, 200);
        const events = await readSse(streamResp);
        assert.equal(events.at(-1), '[DONE]');
        const streamedText = events.slice(0, -1).map(e => JSON.parse(e).choices?.[0]?.delta?.content ?? '').join('');
        const streamedReasoning = events.slice(0, -1).map(e => JSON.parse(e).choices?.[0]?.delta?.reasoning ?? '').join('');
        assert.equal(streamedText, 'real reply');
        assert.match(streamedReasoning, /^\n\n---\n\*scout · cheap-scout · in 3 · out 2 · \$0\.012\*\n\n$/);

        // Verify the footer was stripped from the assistant message before reaching the provider
        const forwardedMsgs = provider.lastFor('upstream/ok').body.messages;
        const assistantMsg = forwardedMsgs.find(m => m.role === 'assistant');
        assert.equal(assistantMsg.content, 'real reply');
        assert.deepEqual(provider.lastFor('upstream/ok').body.stream_options, { include_usage: true });

        // 8. Classifier in smart mode: small_talk & general docs_qa strip tools/heavy prompt;
        //    coding tasks with edit tools run in read-only plan gate until user says "go"
        const withCls = await admin(gateway, 'PUT', '/admin/config', {
            providers: baseRegistry().providers,
            models: baseRegistry().models,
            classifier: {
                provider: 'fake',
                upstream: 'cls://f/router',
                taskDescription: 'Classify IDE prompt',
                labels: {
                    small_talk: 'cheap-scout',
                    docs_qa: 'cheap-scout',
                    write_code: 'strong-coder'
                },
                minConfidence: 0.5
            },
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(withCls.status, 200);

        const ideTools = [
            { type: 'function', function: { name: 'getFileContent', description: 'read file', parameters: { type: 'object' } } },
            { type: 'function', function: { name: 'writeFileContent', description: 'write file', parameters: { type: 'object' } } },
            { type: 'function', function: { name: 'replaceContentInFile', description: 'edit file', parameters: { type: 'object' } } }
        ];
        const heavySystem = { role: 'system', content: 'HUGE IDE PROMPT '.repeat(200) };

        // 8a. "тутт?" -> small_talk -> scout, tools removed, system prompt replaced with tiny one
        const smalltalkResp = await chat(gateway, 'smart', {
            messages: [heavySystem, { role: 'user', content: 'тутт?' }],
            tools: ideTools
        });
        assert.equal(smalltalkResp.status, 200);
        assert.equal(smalltalkResp.headers.get('x-medoed-role'), 'scout');
        const smalltalkSent = provider.lastFor('upstream/ok').body;
        assert.equal(Object.hasOwn(smalltalkSent, 'tools'), false, 'smalltalk must strip tools');
        assert.ok(smalltalkSent.messages[0].content.length < 200, 'smalltalk must replace heavy system prompt');

        // 8a2. "задача + что понял?" -> recap -> scout confirm, edit tools stay off
        const recapResp = await chat(gateway, 'smart', {
            messages: [heavySystem, { role: 'user', content: 'исправь кнопку Скачать Excel, добавь все артикулы. что понял?' }],
            tools: ideTools
        });
        assert.equal(recapResp.status, 200);
        assert.equal(recapResp.headers.get('x-medoed-role'), 'scout');

        // 8b. "2+2 это сколько" / "что такое docker" -> general docs_qa -> scout without tools
        const mathResp = await chat(gateway, 'smart', {
            messages: [heavySystem, { role: 'user', content: '2+2 это сколько' }],
            tools: ideTools
        });
        assert.equal(mathResp.status, 200);
        assert.equal(mathResp.headers.get('x-medoed-role'), 'scout');
        assert.equal(Object.hasOwn(provider.lastFor('upstream/ok').body, 'tools'), false);
        const mathCls = provider.state.requests.filter(request => request.url.endsWith('fewShotTextClassification')).at(-1);
        assert.equal(mathCls.body.text, '2+2 это сколько');

        // 8b2. A follow-up is classified together with the previous user message.
        const followUp = await chat(gateway, 'smart', {
            messages: [
                heavySystem,
                { role: 'user', content: 'где печатаются этикетки' },
                { role: 'assistant', content: 'нет доступа к коду' },
                { role: 'user', content: 'в нашем проекте конечно' }
            ],
            tools: ideTools
        });
        assert.equal(followUp.status, 200);
        const followCls = provider.state.requests.filter(request => request.url.endsWith('fewShotTextClassification')).at(-1);
        assert.equal(followCls.body.text, 'где печатаются этикетки\nнет доступа к коду\nв нашем проекте конечно');

        // 8c. A write_code request starts on prep. Prose without a question goes to final.
        const beforePlan1 = provider.state.requests.length;
        const planTurn1 = await chat(gateway, 'smart', {
            messages: [heavySystem, { role: 'user', content: 'добавь кнопку в статус бар' }],
            tools: ideTools
        });
        assert.equal(planTurn1.status, 200);
        assert.equal(planTurn1.headers.get('x-medoed-role'), 'final');
        const planSent1 = provider.state.requests.slice(beforePlan1).find(request => request.body.model === 'upstream/ok' && notIntent(request) && Array.isArray(request.body.tools));
        assert.deepEqual(planSent1.body.tools.map(t => t.function.name), ['getFileContent']);

        // 8d. User refines the plan. Prep still has no edit tools; the reply continues to final.
        const planAssistantMsg = {
            role: 'assistant',
            content: 'План:\n1. Обновить статус-бар\n<!-- medoed:plan -->\nНапиши **go** для запуска Final.'
        };
        const beforePlan2 = provider.state.requests.length;
        const planTurn2 = await chat(gateway, 'smart', {
            messages: [
                heavySystem,
                { role: 'user', content: 'добавь кнопку в статус бар' },
                planAssistantMsg,
                { role: 'user', content: 'еще добавь иконку и тултип' }
            ],
            tools: ideTools
        });
        assert.equal(planTurn2.status, 200);
        assert.equal(planTurn2.headers.get('x-medoed-role'), 'final');
        const planSent2 = provider.state.requests.slice(beforePlan2).find(request => request.body.model === 'upstream/ok' && notIntent(request) && Array.isArray(request.body.tools));
        assert.deepEqual(planSent2.body.tools.map(t => t.function.name), ['getFileContent']);

        // 8e. "go" without a packet starts on prep. Its prose is handed to final.
        const beforeCode = provider.state.requests.length;
        const codeTurn = await chat(gateway, 'smart', {
            messages: [
                heavySystem,
                { role: 'user', content: 'добавь кнопку в статус бар' },
                planAssistantMsg,
                { role: 'user', content: 'еще добавь иконку и тултип' },
                planAssistantMsg,
                { role: 'user', content: 'go' }
            ],
            tools: ideTools
        });
        assert.equal(codeTurn.status, 200);
        assert.equal(codeTurn.headers.get('x-medoed-role'), 'final');
        const codeSent = provider.state.requests.slice(beforeCode).find(request => request.body.model === 'upstream/ok' && notIntent(request) && Array.isArray(request.body.tools));
        assert.deepEqual(codeSent.body.tools.map(t => t.function.name), ['getFileContent']);

        // 9. Corrupt SSE stream error: transparent retry recovers on transient failure,
        //    and persistent failure sanitizes the raw reasoning dump into a clean message
        const withFlaky = await admin(gateway, 'PUT', '/admin/config', {
            providers: baseRegistry().providers,
            models: [
                ...baseRegistry().models,
                { id: 'flaky-model', displayName: 'Medoed Default', provider: 'fake', upstream: 'upstream/flaky-stream' },
                { id: 'corrupt-model', provider: 'fake', upstream: 'upstream/corrupt-stream' }
            ]
        });
        assert.equal(withFlaky.status, 200);
        const listedModels = await (await fetch(`${gateway.url}/v1/models`)).json();
        const flakyListed = listedModels.data.find(item => item.id === 'flaky-model');
        assert.equal(flakyListed?.displayName, 'Medoed Default');
        assert.equal(flakyListed?.active, true);
        assert.equal(listedModels.picker?.smart, true);
        assert.equal(listedModels.picker?.['smart:scout'], false);
        assert.equal(listedModels.picker?.auto, false);
        const corruptListed = listedModels.data.find(item => item.id === 'corrupt-model');
        assert.equal(corruptListed?.displayName, undefined);

        const recoveredResp = await chat(gateway, 'flaky-model', { stream: true });
        assert.equal(recoveredResp.status, 200);
        const recoveredEvents = await readSse(recoveredResp);
        const recoveredText = recoveredEvents
            .filter(e => e !== '[DONE]')
            .map(e => JSON.parse(e).choices?.[0]?.delta?.content ?? '')
            .join('');
        assert.equal(recoveredText, 'recovered reply');

        const corruptResp = await chat(gateway, 'corrupt-model', { stream: true });
        assert.equal(corruptResp.status, 200);
        const corruptEvents = await readSse(corruptResp);
        const errPayload = JSON.parse(corruptEvents[0]);
        assert.equal(errPayload.error.code, 'provider_stream_error');
        assert.match(errPayload.error.message, /Ошибка соединения с моделью/);
        assert.doesNotMatch(errPayload.error.message, /leaked reasoning|unexpected tokens/);

        // 10. Per-provider outbound HTTP proxy (with Basic Proxy-Authorization)
        const proxyCalls = [];
        const proxyServer = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', chunk => chunks.push(chunk));
            req.on('end', () => {
                proxyCalls.push({
                    method: req.method,
                    url: req.url,
                    proxyAuth: req.headers['proxy-authorization'],
                    auth: req.headers.authorization
                });
                const forwardUrl = new URL(req.url);
                const forwardReq = http.request({
                    host: forwardUrl.hostname,
                    port: Number(forwardUrl.port) || 80,
                    method: req.method,
                    path: `${forwardUrl.pathname}${forwardUrl.search}`,
                    headers: { ...req.headers, host: forwardUrl.host }
                }, forwardRes => {
                    res.writeHead(forwardRes.statusCode ?? 502, forwardRes.headers);
                    forwardRes.pipe(res);
                });
                forwardReq.write(Buffer.concat(chunks));
                forwardReq.end();
            });
        });
        await new Promise(resolve => proxyServer.listen(0, '127.0.0.1', resolve));
        try {
            const proxyPort = proxyServer.address().port;
            const badProxySave = await admin(gateway, 'PUT', '/admin/config', {
                providers: {
                    fake: {
                        baseUrl: `http://127.0.0.1:${provider.port}/v1`,
                        keyEnv: 'FAKE_PROVIDER_API_KEY',
                        proxy: 'socks5://127.0.0.1:1080'
                    }
                },
                models: []
            });
            assert.equal(badProxySave.status, 400);
            assert.match((await badProxySave.json()).error.message, /providers\.fake\.proxy/);

            const proxySave = await admin(gateway, 'PUT', '/admin/config', {
                providers: {
                    fake: {
                        baseUrl: `http://127.0.0.1:${provider.port}/v1`,
                        keyEnv: 'FAKE_PROVIDER_API_KEY',
                        proxy: `http://bot:test-proxy-pass@127.0.0.1:${proxyPort}`
                    }
                },
                models: [{ id: 'proxied-model', provider: 'fake', upstream: 'upstream/ok' }]
            });
            assert.equal(proxySave.status, 200);
            const savedView = await proxySave.json();
            assert.equal(savedView.config.providers.fake.proxy, `http://bot:test-proxy-pass@127.0.0.1:${proxyPort}`);

            const proxiedResp = await chat(gateway, 'proxied-model');
            assert.equal(proxiedResp.status, 200);
            assert.equal(proxyCalls.length, 1);
            assert.equal(
                proxyCalls[0].proxyAuth,
                `Basic ${Buffer.from('bot:test-proxy-pass').toString('base64')}`
            );
            assert.equal(proxyCalls[0].auth, `Bearer ${PROVIDER_KEY}`);
        } finally {
            proxyServer.closeAllConnections();
            proxyServer.close();
        }
    });

    test('prep packet is handed to final without the chat history', async () => {
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            providers: baseRegistry().providers,
            models: [
                { id: 'cheap-scout', provider: 'fake', upstream: 'upstream/ok', reasoningEffort: 'none' },
                { id: 'mid-planner', provider: 'fake', upstream: 'upstream/packet', reasoningEffort: 'low' },
                { id: 'strong-coder', provider: 'fake', upstream: 'upstream/final-shot', reasoningEffort: 'high' }
            ],
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            },
            classifier: {
                provider: 'fake',
                upstream: 'cls://f/router',
                taskDescription: 'Classify IDE prompt',
                labels: { write_code: 'strong-coder', summarize: 'cheap-scout', lookup: 'cheap-scout' },
                minConfidence: 0.5
            }
        });
        assert.equal(saved.status, 200);
        const huge = 'HUGE '.repeat(400);
        const tools = [
            { type: 'function', function: { name: 'getFileContent', description: 'read file', parameters: { type: 'object' } } },
            { type: 'function', function: { name: 'writeFileContent', description: 'write file', parameters: { type: 'object' } } }
        ];
        const handed = await chat(gateway, 'smart', {
            messages: [
                { role: 'system', content: huge },
                { role: 'user', content: 'Исправь функцию total: только status=paid.\nfunction total(rows) { return rows.reduce((sum, row) => sum + row.price * row.count, 0); }' }
            ],
            tools
        });
        assert.equal(handed.status, 200);
        assert.equal(handed.headers.get('x-medoed-role'), 'final');
        const handedJson = await handed.json();
        assert.match(handedJson.choices[0].message.content, /final answer/);
        assert.match(handedJson.choices[0].message.content, /medoed:handoff-body/);
        const finalCall = provider.lastFor('upstream/final-shot');
        assert.equal(finalCall.body.messages.length, 2);
        assert.match(finalCall.body.messages[1].content, /fix accrual in main.py/);
        assert.equal(JSON.stringify(finalCall.body.messages).includes('HUGE'), false);
        assert.deepEqual(finalCall.body.tools.map(tool => tool.function.name), ['getFileContent', 'writeFileContent']);

        const streamed = await chat(gateway, 'smart', {
            stream: true,
            messages: [
                { role: 'system', content: huge },
                { role: 'user', content: 'Исправь функцию total: только status=paid.\nfunction total(rows) { return rows.reduce((sum, row) => sum + row.price * row.count, 0); }' }
            ],
            tools
        });
        assert.equal(streamed.status, 200);
        assert.equal(streamed.headers.get('x-medoed-role'), 'final');
        const streamedText = (await readSse(streamed))
            .filter(event => event !== '[DONE]')
            .map(event => JSON.parse(event).choices?.[0]?.delta?.content ?? '')
            .join('');
        assert.match(streamedText, /final answer/);
        assert.match(streamedText, /medoed:handoff-body/);
        assert.equal(JSON.stringify(provider.lastFor('upstream/final-shot').body.messages).includes('HUGE'), false);

        const beforeGo = provider.state.requests.length;
        const goTurn = await chat(gateway, 'smart', {
            messages: [
                { role: 'system', content: huge },
                { role: 'user', content: 'исправь расчёт' },
                { role: 'assistant', content: 'План:\n1. Поправить расчёт\n<!-- medoed:plan -->' },
                { role: 'user', content: 'go' }
            ],
            tools
        });
        assert.equal(goTurn.status, 200);
        assert.equal(goTurn.headers.get('x-medoed-role'), 'final');
        const goCall = provider.state.requests.slice(beforeGo).find(request => request.body.model === 'upstream/packet');
        assert.equal(goCall.body.model, 'upstream/packet');
        assert.match(JSON.stringify(goCall.body.messages), /Поправить расчёт/);
        assert.equal(JSON.stringify(goCall.body.messages).includes('HUGE'), false);
        assert.deepEqual(goCall.body.tools.map(tool => tool.function.name), ['getFileContent']);

        const beforeStale = provider.state.requests.length;
        const stale = await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'исправь отступы в main.py' },
                { role: 'assistant', content: '<!-- medoed:handoff-body -->\nправка main.py indent\n<!-- /medoed:handoff-body -->\nЧто сделали: поправили отступ.' },
                { role: 'assistant', content: 'Выбираю вариант 3: показывать 10 последних осиротевших черновиков без удаления остальных. Если черновики не сохраняются, вариант 2.' },
                { role: 'user', content: 'да, выполняй' }
            ],
            tools
        });
        assert.equal(stale.status, 200);
        assert.equal(stale.headers.get('x-medoed-role'), 'final');
        const stalePrep = provider.state.requests.slice(beforeStale).find(request => request.body.model === 'upstream/packet');
        const staleText = JSON.stringify(stalePrep.body.messages);
        assert.match(staleText, /10 последних осиротевших черновиков/);
        assert.match(staleText, /Ответ №2/);
        assert.equal(staleText.includes('правка main.py indent'), false);
        const staleFinal = provider.state.requests.slice(beforeStale).find(request => request.body.model === 'upstream/final-shot');
        assert.match(JSON.stringify(staleFinal.body.messages), /Ответ №2/);

        const follow = await chat(gateway, 'smart', {
            messages: [
                { role: 'system', content: huge },
                { role: 'user', content: 'Исправь функцию total: только status=paid.\nfunction total(rows) { return rows.reduce((sum, row) => sum + row.price * row.count, 0); }' },
                { role: 'assistant', content: handedJson.choices[0].message.content, tool_calls: [
                    { id: 'r1', type: 'function', function: { name: 'getFileContent', arguments: '{}' } }
                ] },
                { role: 'tool', tool_call_id: 'r1', content: 'file body UNIQUE' }
            ],
            tools
        });
        assert.equal(follow.status, 200);
        assert.equal(follow.headers.get('x-medoed-role'), 'final');
        const followCall = provider.lastFor('upstream/final-shot');
        const followText = JSON.stringify(followCall.body.messages);
        assert.match(followText, /file body UNIQUE/);
        assert.match(followText, /fix accrual in main.py/);
        assert.equal(followText.includes('HUGE'), false);

        const beforeAction = provider.state.requests.length;
        const vague = await chat(gateway, 'smart', {
            messages: [
                { role: 'system', content: huge },
                { role: 'assistant', content: 'Начисления падают на строке вне периода.' },
                { role: 'user', content: 'поправь начисления' }
            ],
            tools
        });
        assert.equal(vague.status, 200);
        assert.equal(vague.headers.get('x-medoed-role'), 'final');
        const actionCall = provider.state.requests.slice(beforeAction).find(request => request.body.model === 'upstream/packet');
        const actionText = JSON.stringify(actionCall.body.messages);
        assert.match(actionText, /Начисления падают/);
        assert.equal(actionText.includes('HUGE'), false);

        const beforeFix = provider.state.requests.length;
        const fixAfterDiagnosis = await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'почему падает загрузка' },
                { role: 'assistant', content: 'TypeError в orders.py: строка заказа вне периода роняет всю загрузку.' },
                { role: 'user', content: 'поправь' }
            ],
            tools
        });
        assert.equal(fixAfterDiagnosis.status, 200);
        assert.equal(fixAfterDiagnosis.headers.get('x-medoed-role'), 'final');
        const prepCall = provider.state.requests.slice(beforeFix).find(request => request.body.model === 'upstream/packet');
        assert.match(JSON.stringify(prepCall.body.messages), /orders\.py/);
        assert.deepEqual(prepCall.body.tools.map(tool => tool.function.name), ['getFileContent']);

        const beforeSymbol = provider.state.requests.length;
        const fixAfterSymbol = await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'почему падает загрузка' },
                { role: 'assistant', content: 'В `_yandex_run_feed_job` строки вне периода поднимают HTTPException и роняют всю загрузку.' },
                { role: 'user', content: 'поправь' }
            ],
            tools
        });
        assert.equal(fixAfterSymbol.status, 200);
        assert.equal(fixAfterSymbol.headers.get('x-medoed-role'), 'final');
        const symbolCall = provider.state.requests.slice(beforeSymbol).find(request => request.body.model === 'upstream/packet');
        assert.match(JSON.stringify(symbolCall.body.messages), /_yandex_run_feed_job/);

        const beforeYes = provider.state.requests.length;
        const accepted = await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'поправь начисления' },
                { role: 'assistant', content: 'Понял так: учитывать только оплаченные строки.\nВерно?\n<!-- medoed:confirm -->' },
                { role: 'user', content: 'верно' }
            ],
            tools
        });
        assert.equal(accepted.status, 200);
        const yesCall = provider.state.requests.slice(beforeYes).find(request => request.body.model === 'upstream/packet');
        assert.equal(yesCall.body.model, 'upstream/packet');
        assert.match(JSON.stringify(yesCall.body.messages), /оплаченные строки/);
        assert.deepEqual(yesCall.body.tools.map(tool => tool.function.name), ['getFileContent']);

        const shorter = await chat(gateway, 'smart', {
            messages: [
                { role: 'system', content: huge },
                { role: 'user', content: 'исправь ленту заказов' },
                { role: 'assistant', content: 'Предлагаю ленту из отчёта «Заказы» без live-API. UNIQUE-PLAN' },
                { role: 'user', content: 'короче напиши, что предлагаешь' }
            ],
            tools
        });
        assert.equal(shorter.status, 200);
        assert.equal(shorter.headers.get('x-medoed-role'), 'scout');
        const shortSent = provider.lastFor('upstream/ok').body;
        assert.equal(Object.hasOwn(shortSent, 'tools'), false);
        const shortText = JSON.stringify(shortSent.messages);
        assert.match(shortText, /UNIQUE-PLAN/);
        assert.equal(shortText.includes('HUGE'), false);

        const beforeSimpler = provider.state.requests.filter(request => request.url.endsWith('fewShotTextClassification')).length;
        const simpler = await chat(gateway, 'smart', {
            messages: [
                { role: 'system', content: huge },
                { role: 'assistant', content: 'План:\n1. Лента из отчёта\n<!-- medoed:plan -->' },
                { role: 'user', content: 'напиши проще, что предлагаешь' }
            ],
            tools
        });
        assert.equal(simpler.status, 200);
        assert.equal(simpler.headers.get('x-medoed-role'), 'scout');
        const simplerCalls = provider.state.requests.filter(request => request.url.endsWith('fewShotTextClassification'));
        assert.equal(simplerCalls.length, beforeSimpler + 1);
        assert.match(simplerCalls.at(-1).body.text, /проще/);
        const simplerSent = provider.lastFor('upstream/ok').body;
        assert.equal(Object.hasOwn(simplerSent, 'tools'), false);
        assert.equal(JSON.stringify(simplerSent.messages).includes('HUGE'), false);

        const lookup = await chat(gateway, 'smart', {
            messages: [
                { role: 'system', content: huge },
                { role: 'assistant', content: 'План:\n1. Лента из отчёта\n<!-- medoed:plan -->\nOZON-NOTE' },
                { role: 'user', content: 'а в озоне так же сделано? https://owmp.ru/modules/marketplaces/ozon/orders-feed' }
            ],
            tools
        });
        assert.equal(lookup.status, 200);
        assert.equal(lookup.headers.get('x-medoed-role'), 'scout');
        const lookupSent = provider.lastFor('upstream/ok').body;
        const lookupText = JSON.stringify(lookupSent.messages);
        assert.match(lookupText, /OZON-NOTE/);
        assert.match(lookupText, /orders-feed/);
        assert.equal(lookupText.includes('HUGE'), false);
        assert.deepEqual(lookupSent.tools.map(tool => tool.function.name), ['getFileContent']);

        const lookupFollow = await chat(gateway, 'smart', {
            messages: [
                { role: 'system', content: huge },
                { role: 'assistant', content: 'План:\n1. Лента\n<!-- medoed:plan -->' },
                { role: 'user', content: 'а в озоне так же сделано? https://owmp.ru/modules/marketplaces/ozon/orders-feed' },
                { role: 'assistant', content: null, tool_calls: [
                    { id: 's1', type: 'function', function: { name: 'runShellCommand', arguments: '{}' } }
                ] },
                { role: 'tool', tool_call_id: 's1', content: 'ozon page UNIQUE' }
            ],
            tools
        });
        assert.equal(lookupFollow.status, 200);
        assert.equal(lookupFollow.headers.get('x-medoed-role'), 'scout');
        const followLookup = JSON.stringify(provider.lastFor('upstream/ok').body.messages);
        assert.match(followLookup, /ozon page UNIQUE/);
        assert.equal(followLookup.includes('HUGE'), false);

        const beforeFile = provider.state.requests.length;
        const fileRead = await chat(gateway, 'smart', {
            messages: [
                { role: 'system', content: huge },
                { role: 'user', content: 'исправь расчёт начислений' },
                { role: 'assistant', content: null, tool_calls: [
                    { id: 'f1', type: 'function', function: { name: 'getFileContent', arguments: '{}' } }
                ] },
                { role: 'tool', tool_call_id: 'f1', content: 'function total(rows) { return 1 }' }
            ],
            tools
        });
        assert.equal(fileRead.status, 200);
        assert.equal(fileRead.headers.get('x-medoed-role'), 'final');
        const fileSent = provider.state.requests.slice(beforeFile).find(request => request.body.model === 'upstream/ok' && notIntent(request));
        const fileText = JSON.stringify(fileSent.body.messages);
        assert.match(fileText, /function total/);
        assert.equal(fileText.includes('HUGE'), false);
        assert.deepEqual(fileSent.body.tools.map(tool => tool.function.name), ['getFileContent']);

        const shellOnFix = await chat(gateway, 'smart', {
            messages: [
                { role: 'system', content: huge },
                { role: 'user', content: 'исправь расчёт начислений' },
                { role: 'assistant', content: null, tool_calls: [
                    { id: 's1', type: 'function', function: { name: 'runShellCommand', arguments: '{}' } }
                ] },
                { role: 'tool', tool_call_id: 's1', content: 'patched via shell' }
            ],
            tools: [
                ...tools,
                { type: 'function', function: { name: 'runShellCommand', description: 'shell', parameters: { type: 'object' } } }
            ]
        });
        assert.equal(shellOnFix.status, 200);
        assert.equal(shellOnFix.headers.get('x-medoed-role'), 'final');
        const shellSent = [...provider.state.requests].reverse().find(request => JSON.stringify(request.body.messages).includes('patched via shell')).body;
        const shellText = JSON.stringify(shellSent.messages);
        assert.match(shellText, /patched via shell/);
        assert.equal(shellText.includes('HUGE'), false);
        assert.deepEqual(shellSent.tools.map(tool => tool.function.name), ['getFileContent']);

        const beforeTask = provider.state.requests.length;
        const taskRun = await chat(gateway, 'smart', {
            messages: [
                { role: 'system', content: huge },
                { role: 'user', content: 'исправь расчёт начислений' },
                { role: 'assistant', content: null, tool_calls: [
                    { id: 'b1', type: 'function', function: { name: 'runTask', arguments: '{"taskName":"build"}' } }
                ] },
                { role: 'tool', tool_call_id: 'b1', content: 'build failed: page.tsx(12)' }
            ],
            tools: [
                ...tools,
                { type: 'function', function: { name: 'runTask', description: 'run a workspace task', parameters: { type: 'object' } } }
            ]
        });
        assert.equal(taskRun.status, 200);
        assert.equal(taskRun.headers.get('x-medoed-role'), 'final');
        const taskSent = [...provider.state.requests].reverse().find(request => JSON.stringify(request.body.messages).includes('build failed: page.tsx')).body;
        const taskText = JSON.stringify(taskSent.messages);
        assert.match(taskText, /build failed: page.tsx/);
        assert.equal(taskText.includes('HUGE'), false);
        assert.deepEqual(taskSent.tools.map(tool => tool.function.name), ['getFileContent', 'runTask']);
        assert.equal(provider.state.requests.slice(beforeTask).some(request => request.body.model === 'upstream/packet'), true);

        const briefSaved = await admin(gateway, 'PUT', '/admin/config', {
            providers: baseRegistry().providers,
            models: [
                { id: 'cheap-scout', provider: 'fake', upstream: 'upstream/scout-brief', reasoningEffort: 'none' },
                { id: 'mid-planner', provider: 'fake', upstream: 'upstream/packet', reasoningEffort: 'low' },
                { id: 'strong-coder', provider: 'fake', upstream: 'upstream/final-shot', reasoningEffort: 'high' }
            ],
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            },
            classifier: {
                provider: 'fake',
                upstream: 'cls://f/router',
                taskDescription: 'Classify IDE prompt',
                labels: { write_code: 'strong-coder', summarize: 'cheap-scout', lookup: 'cheap-scout' },
                minConfidence: 0.5
            }
        });
        assert.equal(briefSaved.status, 200);
        const beforeBrief = provider.state.requests.length;
        const brief = await chat(gateway, 'smart', {
            messages: [
                { role: 'system', content: huge },
                { role: 'user', content: 'исправь расчёт начислений' },
                { role: 'assistant', content: null, tool_calls: [
                    { id: 'f2', type: 'function', function: { name: 'getFileContent', arguments: '{}' } }
                ] },
                { role: 'tool', tool_call_id: 'f2', content: 'function total(rows) { return 1 }' }
            ],
            tools
        });
        assert.equal(brief.status, 200);
        assert.equal(brief.headers.get('x-medoed-role'), 'final');
        const briefCalls = provider.state.requests.slice(beforeBrief);
        const scoutCall = briefCalls.find(request => request.body.model === 'upstream/scout-brief');
        const prepFromScout = briefCalls.find(request => request.body.model === 'upstream/packet');
        const finalFromScout = briefCalls.find(request => request.body.model === 'upstream/final-shot');
        assert.equal(JSON.stringify(scoutCall.body.messages).includes('HUGE'), false);
        assert.match(JSON.stringify(prepFromScout.body.messages), /scout found total/);
        assert.equal(JSON.stringify(prepFromScout.body.messages).includes('HUGE'), false);
        assert.equal(JSON.stringify(prepFromScout.body.messages).includes('function total'), false);
        assert.match(JSON.stringify(finalFromScout.body.messages), /fix accrual in main.py/);
        assert.equal(JSON.stringify(finalFromScout.body.messages).includes('HUGE'), false);

        const mixedSaved = await admin(gateway, 'PUT', '/admin/config', {
            providers: baseRegistry().providers,
            models: [
                { id: 'cheap-scout', provider: 'fake', upstream: 'upstream/scout-mixed', reasoningEffort: 'none' },
                { id: 'mid-planner', provider: 'fake', upstream: 'upstream/packet', reasoningEffort: 'low' },
                { id: 'strong-coder', provider: 'fake', upstream: 'upstream/final-shot', reasoningEffort: 'high' }
            ],
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            },
            classifier: {
                provider: 'fake',
                upstream: 'cls://f/router',
                taskDescription: 'Classify IDE prompt',
                labels: { write_code: 'strong-coder', summarize: 'cheap-scout', lookup: 'cheap-scout' },
                minConfidence: 0.5
            }
        });
        assert.equal(mixedSaved.status, 200);
        const beforeMixed = provider.state.requests.length;
        const mixed = await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'исправь расчёт начислений' },
                { role: 'assistant', content: null, tool_calls: [
                    { id: 'f3', type: 'function', function: { name: 'getFileContent', arguments: '{}' } }
                ] },
                { role: 'tool', tool_call_id: 'f3', content: 'function total(rows) { return 1 }' }
            ],
            tools
        });
        assert.equal(mixed.status, 200);
        assert.equal(mixed.headers.get('x-medoed-role'), 'final');
        const mixedPrep = provider.state.requests.slice(beforeMixed).find(request => request.body.model === 'upstream/packet');
        assert.match(JSON.stringify(mixedPrep.body.messages), /check failed, fix the header/);

        const askSaved = await admin(gateway, 'PUT', '/admin/config', {
            providers: baseRegistry().providers,
            models: [
                { id: 'cheap-scout', provider: 'fake', upstream: 'upstream/ok', reasoningEffort: 'none' },
                { id: 'mid-planner', provider: 'fake', upstream: 'upstream/prep-ask', reasoningEffort: 'low' },
                { id: 'strong-coder', provider: 'fake', upstream: 'upstream/final-shot', reasoningEffort: 'high' }
            ],
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(askSaved.status, 200);
        const asked = await chat(gateway, 'smart', {
            messages: [{ role: 'user', content: 'исправь выгрузку в main.py' }],
            tools
        });
        assert.equal(asked.status, 200);
        assert.equal(asked.headers.get('x-medoed-role'), 'prep');
        assert.match((await asked.json()).choices[0].message.content, /Сверить колонки/);

        const toolSaved = await admin(gateway, 'PUT', '/admin/config', {
            providers: baseRegistry().providers,
            models: [
                { id: 'cheap-scout', provider: 'fake', upstream: 'upstream/ok', reasoningEffort: 'none' },
                { id: 'mid-planner', provider: 'fake', upstream: 'upstream/prep-tool', reasoningEffort: 'low' },
                { id: 'strong-coder', provider: 'fake', upstream: 'upstream/final-shot', reasoningEffort: 'high' }
            ],
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(toolSaved.status, 200);
        const toolAsk = await chat(gateway, 'smart', {
            messages: [{ role: 'system', content: huge }, { role: 'user', content: 'исправь выгрузку в main.py' }],
            tools
        });
        assert.equal(toolAsk.status, 200);
        assert.equal(toolAsk.headers.get('x-medoed-role'), 'prep');
        const toolAskJson = await toolAsk.json();
        assert.match(toolAskJson.choices[0].message.content, /medoed:prep/);
        const beforeResume = provider.state.requests.length;
        const resumed = await chat(gateway, 'smart', {
            messages: [
                { role: 'system', content: huge },
                { role: 'user', content: 'исправь выгрузку в main.py' },
                toolAskJson.choices[0].message,
                { role: 'tool', tool_call_id: 'p9', content: 'xlsx columns UNIQUE' }
            ],
            tools
        });
        assert.equal(resumed.status, 200);
        assert.equal(resumed.headers.get('x-medoed-role'), 'final');
        const resumeCalls = provider.state.requests.slice(beforeResume);
        const resumeDone = resumeCalls.filter(request => request.body.model === 'upstream/ok' && notIntent(request));
        assert.equal(resumeDone.length, 1);
        assert.match(JSON.stringify(resumeDone[0].body.messages), /Что сделали/);
        const resumePrep = resumeCalls.find(request => request.body.model === 'upstream/prep-tool');
        const resumeText = JSON.stringify(resumePrep.body.messages);
        assert.match(resumeText, /xlsx columns UNIQUE/);
        assert.equal(resumeText.includes('HUGE'), false);
        assert.match(JSON.stringify(provider.lastFor('upstream/final-shot').body.messages), /колонки сверены/);

        const beforeWalk = provider.state.requests.length;
        const walked = await chat(gateway, 'smart', {
            messages: [
                { role: 'system', content: huge },
                { role: 'assistant', content: 'Правки: 3 в main.py и 1 в page.tsx. Выгрузка и шаблон не трогаем.' },
                { role: 'assistant', content: 'Какие правки нужно сделать?' },
                { role: 'user', content: 'выполни правки' },
                {
                    role: 'assistant',
                    content: '<!-- medoed:prep -->\nЗадача: выполни правки',
                    tool_calls: [{ id: 'p7', type: 'function', function: { name: 'getFileContent', arguments: '{}' } }]
                },
                { role: 'tool', tool_call_id: 'p7', content: 'rejected_skus quantity UNIQUE' }
            ],
            tools
        });
        assert.equal(walked.status, 200);
        const walkPrep = provider.state.requests.slice(beforeWalk).find(request => request.body.model === 'upstream/prep-tool');
        const walkText = JSON.stringify(walkPrep.body.messages);
        assert.match(walkText, /3 в main.py и 1 в page.tsx/);
        assert.match(walkText, /rejected_skus quantity UNIQUE/);
        assert.equal(walkText.includes('Какие правки нужно сделать'), false);
        assert.equal(walkText.includes('HUGE'), false);

        const phraseSaved = await admin(gateway, 'PUT', '/admin/config', {
            providers: baseRegistry().providers,
            models: [
                { id: 'cheap-scout', provider: 'fake', upstream: 'upstream/ok', reasoningEffort: 'none' },
                { id: 'mid-planner', provider: 'fake', upstream: 'upstream/prep-hold', reasoningEffort: 'low' },
                { id: 'strong-coder', provider: 'fake', upstream: 'upstream/final-shot', reasoningEffort: 'high' }
            ],
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(phraseSaved.status, 200);
        const phrase = 'ну внеси уже эти четыре, хватит спрашивать';
        const carried = await chat(gateway, 'smart', {
            messages: [
                { role: 'assistant', content: '<!-- medoed:handoff-body -->\n4 правки в main.py и page.tsx\n<!-- /medoed:handoff-body -->' },
                { role: 'user', content: phrase }
            ],
            tools
        });
        assert.equal(carried.status, 200);
        const carriedText = (await carried.json()).choices[0].message.content;
        assert.match(carriedText, /Задача: real reply/);
        const carriedRewrite = provider.lastFor('upstream/ok').body.messages.map(message => message.content).join('\n');
        assert.match(carriedRewrite, /ну внеси уже эти четыре/);
        assert.match(carriedRewrite, /4 правки в main.py/);

        const blankSaved = await admin(gateway, 'PUT', '/admin/config', {
            providers: baseRegistry().providers,
            models: [
                { id: 'cheap-scout', provider: 'fake', upstream: 'upstream/scout-blank-tools', reasoningEffort: 'none' },
                { id: 'mid-planner', provider: 'fake', upstream: 'upstream/prep-ask', reasoningEffort: 'low' },
                { id: 'strong-coder', provider: 'fake', upstream: 'upstream/final-shot', reasoningEffort: 'high' }
            ],
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(blankSaved.status, 200);
        const blank = await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'исправь отступы в main.py' },
                { role: 'assistant', content: null, tool_calls: [
                    { id: 'b1', type: 'function', function: { name: 'getFileContent', arguments: '{}' } }
                ] },
                { role: 'tool', tool_call_id: 'b1', content: 'def f():\n pass' }
            ],
            tools
        });
        assert.equal(blank.status, 200);
        assert.equal(blank.headers.get('x-medoed-role'), 'prep');
        assert.match(JSON.stringify(provider.lastFor('upstream/prep-ask').body.messages), /отступ сломан/);

        const fullSaved = await admin(gateway, 'PUT', '/admin/config', {
            providers: baseRegistry().providers,
            models: [
                { id: 'cheap-scout', provider: 'fake', upstream: 'upstream/ok', reasoningEffort: 'none' },
                { id: 'mid-planner', provider: 'fake', upstream: 'upstream/prep-hold', reasoningEffort: 'low' },
                { id: 'strong-coder', provider: 'fake', upstream: 'upstream/final-shot', reasoningEffort: 'high' }
            ],
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(fullSaved.status, 200);
        const fullTask = `исправь выгрузку в main.py ${'товар '.repeat(120)}ХВОСТЗАДАЧИ`;
        const full = await chat(gateway, 'smart', {
            messages: [{ role: 'user', content: fullTask }],
            tools
        });
        assert.equal(full.status, 200);
        const fullText = (await full.json()).choices[0].message.content;
        assert.match(fullText, /ХВОСТЗАДАЧИ/);

        const longPacket = `${'шаг '.repeat(2700)}ХВОСТПАКЕТА`;
        const shrunk = await chat(gateway, 'smart', {
            messages: [
                { role: 'assistant', content: `<!-- medoed:handoff-body -->\n${longPacket}\n<!-- /medoed:handoff-body -->` },
                { role: 'user', content: 'исправь выгрузку в main.py' }
            ],
            tools
        });
        assert.equal(shrunk.status, 200);
        const shrunkText = (await shrunk.json()).choices[0].message.content;
        assert.match(shrunkText, /Задача: real reply/);
        assert.equal(shrunkText.includes('ХВОСТПАКЕТА'), false);
        assert.ok(provider.state.requests.some(request => JSON.stringify(request.body?.messages || '').includes('ХВОСТПАКЕТА')));

        const longAnswer = `${'правка '.repeat(2200)}ХВОСТОТВЕТА`;
        const beforeAnswer = provider.state.requests.length;
        const answered = await chat(gateway, 'smart', {
            messages: [
                { role: 'assistant', content: longAnswer },
                { role: 'user', content: 'да, выполняй' }
            ],
            tools
        });
        assert.equal(answered.status, 200);
        const answerCalls = provider.state.requests.slice(beforeAnswer);
        const answerScout = answerCalls.find(request => request.body.model === 'upstream/ok' && JSON.stringify(request.body.messages).includes('ХВОСТОТВЕТА'));
        const answerPrep = answerCalls.find(request => request.body.model === 'upstream/prep-hold');
        assert.match(JSON.stringify(answerScout.body.messages), /ХВОСТОТВЕТА/);
        const answerPrepText = JSON.stringify(answerPrep.body.messages);
        assert.match(answerPrepText, /Ответ №1/);
        assert.match(answerPrepText, /real reply/);
        assert.equal(answerPrepText.includes('ХВОСТОТВЕТА'), false);

        const longFile = `${'строка\n'.repeat(2000)}ХВОСТФАЙЛА`;
        const beforeRead = provider.state.requests.length;
        const readFile = await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'прочитай main.py' },
                { role: 'assistant', content: null, tool_calls: [
                    { id: 'r9', type: 'function', function: { name: 'getFileContent', arguments: '{}' } }
                ] },
                { role: 'tool', tool_call_id: 'r9', content: longFile }
            ],
            tools
        });
        assert.equal(readFile.status, 200);
        const readScout = provider.state.requests.slice(beforeRead).find(request => request.body.model === 'upstream/ok' && notIntent(request));
        assert.match(JSON.stringify(readScout.body.messages), /ХВОСТФАЙЛА/);

        const longRecap = `${'абзац '.repeat(2000)}ХВОСТПЕРЕСКАЗА`;
        const longAsk = `короче ${'уточнение '.repeat(400)}ХВОСТФРАЗЫ`;
        const beforeRecap = provider.state.requests.length;
        const recap = await chat(gateway, 'smart', {
            messages: [
                { role: 'assistant', content: longRecap },
                { role: 'user', content: longAsk }
            ]
        });
        assert.equal(recap.status, 200);
        assert.equal(recap.headers.get('x-medoed-role'), 'scout');
        const recapText = JSON.stringify(provider.state.requests.slice(beforeRecap).find(request => request.body.model === 'upstream/ok' && notIntent(request)).body.messages);
        assert.match(recapText, /ХВОСТПЕРЕСКАЗА/);
        assert.match(recapText, /ХВОСТФРАЗЫ/);
    });

    test('a prep note is one comment and does not wrap the previous note', async () => {
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            models: [
                { id: 'cheap-scout', provider: 'fake', upstream: 'upstream/ok', reasoningEffort: 'none' },
                { id: 'mid-planner', provider: 'fake', upstream: 'upstream/prep-reread', reasoningEffort: 'low' },
                { id: 'strong-coder', provider: 'fake', upstream: 'upstream/final-shot', reasoningEffort: 'high' }
            ],
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(saved.status, 200);
        const again = await chat(gateway, 'smart', {
            messages: [
                { role: 'assistant', content: 'Понял так: xlsx по 1 шт из черновика.' },
                { role: 'user', content: 'да, верно' },
                { role: 'assistant', content: 'Проверю excelUrl и noUnusedLocals. Старый ответ не должен стать задачей этого хода.' },
                {
                    role: 'assistant',
                    content: '<!-- medoed:prep\nЗадача: Понял так: xlsx по 1 шт из черновика.\n-->',
                    tool_calls: [{ id: 'pr0', type: 'function', function: { name: 'getFileContent', arguments: '{}' } }]
                },
                { role: 'tool', tool_call_id: 'pr0', content: 'draft rows' }
            ],
            tools: [{ type: 'function', function: { name: 'getFileContent', parameters: { type: 'object' } } }]
        });
        assert.equal(again.status, 200);
        const note = (await again.json()).choices[0].message.content;
        assert.match(note, /<!-- medoed:prep\n/);
        assert.equal(note.replace(/<!--[\s\S]*?-->/g, '').includes('Задача:'), false);
        assert.equal((note.match(/Задача:/g) || []).length, 1);
        assert.match(note, /Задача: Понял так: xlsx по 1 шт из черновика/);
        assert.equal(note.includes('excelUrl'), false);
        assert.equal(note.includes('Пакет:'), false);
    });

    test('the turn shows its mode: analysis stays with scout, preparation stops at prep, edits reach final', async () => {
        const analyze = await chat(gateway, 'smart', {
            messages: [{ role: 'user', content: 'НАМЕРЕНИЕАНАЛИЗ как устроен роутер' }]
        });
        assert.equal(analyze.status, 200);
        assert.equal(analyze.headers.get('x-medoed-role'), 'scout');
        assert.match((await analyze.json()).choices[0].message.content, /^\*\*Режим: Анализ\*\*/);

        const prepare = await chat(gateway, 'smart', {
            messages: [{ role: 'user', content: 'НАМЕРЕНИЕПОДГОТОВКА подготовь правку кнопки' }]
        });
        assert.equal(prepare.status, 200);
        assert.equal(prepare.headers.get('x-medoed-role'), 'prep');
        const prepareText = (await prepare.json()).choices[0].message.content;
        assert.match(prepareText, /^\*\*Режим: Подготовка\*\*/);
        assert.equal(prepareText.includes('handoff-body'), false);
    });

    test('a short yes-line does not replace the stored task', async () => {
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(saved.status, 200);
        const full = 'Сделай кнопку и xlsx: артикулы из черновика, у всех 1 шт., отдельный режим на бэке. РЕЖИМПРОВЕРКИ';
        const before = provider.state.requests.length;
        const answer = await chat(gateway, 'smart', {
            messages: [
                { role: 'assistant', content: `<!-- medoed:prep\nЗадача: ${full}\n-->` },
                {
                    role: 'assistant',
                    content: 'Понял — коротко.\nВерно?\n<!-- medoed:confirm -->\n<!-- medoed:prep\nЗадача: Понял — коротко.\n-->'
                },
                { role: 'user', content: 'да' }
            ]
        });
        assert.equal(answer.status, 200);
        const text = (await answer.json()).choices[0].message.content;
        assert.match(text, /РЕЖИМПРОВЕРКИ/);
        assert.equal(text.includes('Задача: Понял — коротко'), false);
        const prep = provider.state.requests.slice(before).find(request => {
            const blob = JSON.stringify(request.body.messages);
            return blob.includes('Реплика:\\nда') && !blob.includes('medoed-intent');
        });
        assert.match(JSON.stringify(prep.body.messages), /Задача:\\nСделай кнопку/);
        assert.match(JSON.stringify(prep.body.messages), /РЕЖИМПРОВЕРКИ/);
        const closing = provider.state.requests.slice(before).find(request => JSON.stringify(request.body.messages).includes('Напиши закрытие'));
        const closingText = JSON.stringify(closing.body.messages);
        assert.match(closingText, /РЕЖИМПРОВЕРКИ/);
        assert.equal(closingText.includes('Задача: да'), false);
    });

    test('the latest read stays whole and tools stop after four reads', async () => {
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(saved.status, 200);
        const call = id => ({ id, type: 'function', function: { name: 'getFileContent', arguments: '{"file":"main.py","offset":10}' } });
        const stamp = id => ({
            role: 'assistant',
            content: '<!-- medoed:prep\nЗадача: кнопка xlsx\n-->',
            tool_calls: [call(id)]
        });
        const before = provider.state.requests.length;
        const answer = await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'поправь кнопку' },
                stamp('a1'),
                { role: 'tool', tool_call_id: 'a1', content: 'ПЕРВЫЙФАЙЛ' },
                stamp('a2'),
                { role: 'tool', tool_call_id: 'a2', content: 'второй' },
                stamp('a3'),
                { role: 'tool', tool_call_id: 'a3', content: 'третий' },
                stamp('a4'),
                { role: 'tool', tool_call_id: 'a4', content: 'ПОВТОРФАЙЛА' }
            ],
            tools: [{ type: 'function', function: { name: 'getFileContent', parameters: { type: 'object' } } }]
        });
        assert.equal(answer.status, 200);
        const prep = provider.state.requests.slice(before).find(request => JSON.stringify(request.body.messages).includes('Чтений достаточно'));
        const text = JSON.stringify(prep.body.messages);
        assert.equal(prep.body.tools, undefined);
        assert.match(text, /ПОВТОРФАЙЛА/);
        assert.match(text, /ПЕРВЫЙФАЙЛ/);
        assert.match(text, /не спрашивай человека, в каком файле функция/);
    });

    test('a missing path goes to the scout and comes back to prep', async () => {
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(saved.status, 200);
        const before = provider.state.requests.length;
        const answer = await chat(gateway, 'smart', {
            messages: [{ role: 'user', content: 'поправь кнопку НУЖЕНПУТЬ' }]
        });
        assert.equal(answer.status, 200);
        const calls = provider.state.requests.slice(before);
        const scout = calls.find(request => JSON.stringify(request.body.messages).includes('Найди один факт для prep'));
        const prepAgain = calls.find(request => JSON.stringify(request.body.messages).includes('Дополнение скаута:\\n'));
        assert.match(JSON.stringify(scout.body.messages), /Найди функцию в main.py/);
        assert.match(JSON.stringify(prepAgain.body.messages), /ЦИТАТАПУТИ/);
        const visible = (await answer.json()).choices[0].message.content;
        assert.equal(visible.includes('medoed:prep-add'), false);
        assert.equal(visible.includes('medoed:scout-task'), false);
    });

    test('a scout lookup result returns to the scout, not to final', async () => {
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(saved.status, 200);
        const before = provider.state.requests.length;
        const answer = await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'поправь кнопку' },
                {
                    role: 'assistant',
                    content: '<!-- medoed:scout-task --> Найди функцию',
                    tool_calls: [{ id: 't1', type: 'function', function: { name: 'getFileContent', arguments: '{}' } }]
                },
                { role: 'tool', tool_call_id: 't1', content: 'def _prepare ЦИТАТАПУТИ' }
            ],
            tools: [{ type: 'function', function: { name: 'getFileContent', parameters: { type: 'object' } } }]
        });
        assert.equal(answer.status, 200);
        const scout = provider.state.requests.slice(before).find(request => JSON.stringify(request.body.messages).includes('Найди один факт для prep'));
        assert.match(JSON.stringify(scout.body.messages), /ЦИТАТАПУТИ/);
        const visible = (await answer.json()).choices[0].message.content;
        assert.equal(visible.includes('medoed:prep-add'), false);
    });

    test('the scout gets read tools back after prep used its four reads', async () => {
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(saved.status, 200);
        const call = id => ({ id, type: 'function', function: { name: 'getFileContent', arguments: '{"file":"main.py"}' } });
        const stamp = id => ({
            role: 'assistant',
            content: '<!-- medoed:prep\nЗадача: кнопка xlsx\n-->',
            tool_calls: [call(id)]
        });
        const before = provider.state.requests.length;
        const answer = await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'поправь кнопку СКАУТЧИТАЙ' },
                stamp('a1'),
                { role: 'tool', tool_call_id: 'a1', content: 'один' },
                stamp('a2'),
                { role: 'tool', tool_call_id: 'a2', content: 'два' },
                stamp('a3'),
                { role: 'tool', tool_call_id: 'a3', content: 'три' },
                stamp('a4'),
                { role: 'tool', tool_call_id: 'a4', content: 'четыре' }
            ],
            tools: [
                { type: 'function', function: { name: 'getFileContent', parameters: { type: 'object' } } },
                { type: 'function', function: { name: 'writeFile', parameters: { type: 'object' } } }
            ]
        });
        assert.equal(answer.status, 200);
        const calls = provider.state.requests.slice(before);
        const prep = calls.find(request => JSON.stringify(request.body.messages).includes('Чтений достаточно'));
        const scout = calls.find(request => JSON.stringify(request.body.messages).includes('Найди один факт для prep'));
        assert.equal(prep.body.tools, undefined);
        const names = (scout.body.tools || []).map(tool => tool.function.name);
        assert.equal(names.includes('getFileContent'), true);
        assert.equal(names.includes('writeFile'), false);
    });

    test('a text tool call does not replace the closed packet', async () => {
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(saved.status, 200);
        const before = provider.state.requests.length;
        const answer = await chat(gateway, 'smart', {
            messages: [
                {
                    role: 'assistant',
                    content: '<!-- medoed:handoff-body -->\nЗАКРЫТЫЙПАКЕТ\n<!-- /medoed:handoff-body -->'
                },
                { role: 'user', content: 'поправь кнопку' },
                {
                    role: 'assistant',
                    content: '<!-- medoed:scout-task --> ТЕКСТВЫЗОВ',
                    tool_calls: [{ id: 't1', type: 'function', function: { name: 'getFileContent', arguments: '{}' } }]
                },
                { role: 'tool', tool_call_id: 't1', content: 'пусто' }
            ],
            tools: [{ type: 'function', function: { name: 'getFileContent', parameters: { type: 'object' } } }]
        });
        assert.equal(answer.status, 200);
        const final = provider.state.requests.slice(before).find(request => JSON.stringify(request.body.messages).includes('Ты final'));
        const text = JSON.stringify(final.body.messages);
        assert.match(text, /ЗАКРЫТЫЙПАКЕТ/);
        assert.equal(text.includes('read_file'), false);
    });

    test('a search sentence is a lookup, not a final packet', async () => {
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(saved.status, 200);
        const before = provider.state.requests.length;
        const answer = await chat(gateway, 'smart', {
            messages: [{ role: 'user', content: 'поправь кнопку НАЙДУФУНКЦИЮ' }]
        });
        assert.equal(answer.status, 200);
        const calls = provider.state.requests.slice(before);
        const labeled = calls.find(request => String(request.body.messages?.[0]?.content || '').includes('medoed-prep-end'));
        const scout = calls.find(request => JSON.stringify(request.body.messages).includes('Найди один факт для prep'));
        assert.match(JSON.stringify(labeled.body.messages), /найду функции/);
        assert.match(JSON.stringify(scout.body.messages), /найду функции/);
        const final = calls.find(request => JSON.stringify(request.body.messages).includes('Ты final'));
        assert.equal(String(final.body.messages.find(message => message.role === 'user').content).includes('найду функции поиском'), false);
    });

    test('a prep ending labeled ask returns to the user', async () => {
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(saved.status, 200);
        const before = provider.state.requests.length;
        const answer = await chat(gateway, 'smart', {
            messages: [{ role: 'user', content: 'поправь кнопку СПРОСИЧЕЛОВЕКА' }]
        });
        assert.equal(answer.status, 200);
        assert.equal(answer.headers.get('x-medoed-role'), 'prep');
        const visible = (await answer.json()).choices[0].message.content;
        assert.match(visible, /СПРОСИЧЕЛОВЕКА/);
        const calls = provider.state.requests.slice(before);
        assert.equal(calls.some(request => JSON.stringify(request.body.messages).includes('Ты final')), false);
    });

    test('a todo list returns to final and a file write stays with final', async () => {
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(saved.status, 200);
        const beforeTodo = provider.state.requests.length;
        const todo = await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'поправь кнопку' },
                {
                    role: 'assistant',
                    content: '<!-- medoed:handoff-body -->\nЗАКРЫТЫЙПАКЕТ\n<!-- /medoed:handoff-body -->',
                    tool_calls: [{ id: 't1', type: 'function', function: { name: 'todoWrite', arguments: '{}' } }]
                },
                { role: 'tool', tool_call_id: 't1', content: '{"ok":true}' }
            ],
            tools: [
                { type: 'function', function: { name: 'todoWrite', parameters: { type: 'object' } } },
                { type: 'function', function: { name: 'writeFile', parameters: { type: 'object' } } }
            ]
        });
        assert.equal(todo.status, 200);
        assert.equal(todo.headers.get('x-medoed-role'), 'final');
        const todoCalls = provider.state.requests.slice(beforeTodo);
        assert.equal(todoCalls.some(request => JSON.stringify(request.body.messages).includes('Список дел final')), false);
        assert.equal(todoCalls.some(request => JSON.stringify(request.body.messages).includes('ПРОВЕРКА ПОСЛЕ ПРАВКИ')), false);
        const final = todoCalls.find(request => JSON.stringify(request.body.messages).includes('Ты final'));
        const finalText = JSON.stringify(final.body.messages);
        assert.match(finalText, /ЗАКРЫТЫЙПАКЕТ/);
        assert.equal(final.body.messages.length < 8, true);
        assert.equal((final.body.tools || []).map(tool => tool.function.name).includes('writeFile'), true);

        const beforeWrite = provider.state.requests.length;
        const edited = await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'поправь кнопку' },
                {
                    role: 'assistant',
                    content: 'поправил',
                    tool_calls: [{ id: 't2', type: 'function', function: { name: 'writeFile', arguments: '{}' } }]
                },
                { role: 'tool', tool_call_id: 't2', content: 'записано' }
            ],
            tools: [{ type: 'function', function: { name: 'writeFile', parameters: { type: 'object' } } }]
        });
        assert.equal(edited.status, 200);
        assert.equal(edited.headers.get('x-medoed-role'), 'final');
        const check = provider.state.requests.slice(beforeWrite).find(request => JSON.stringify(request.body.messages).includes('ПРОВЕРКА ПОСЛЕ ПРАВКИ'));
        assert.equal(Boolean(check), false);
    });

    test('a todo list without a packet returns to final with a short thread', async () => {
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(saved.status, 200);
        const before = provider.state.requests.length;
        const answer = await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'поправь кнопку' },
                {
                    role: 'assistant',
                    content: '',
                    tool_calls: [{ id: 't1', type: 'function', function: { name: 'todoWrite', arguments: '{}' } }]
                },
                { role: 'tool', tool_call_id: 't1', content: 'СПИСОКДЕЛ' }
            ],
            tools: [{ type: 'function', function: { name: 'todoWrite', parameters: { type: 'object' } } }]
        });
        assert.equal(answer.status, 200);
        assert.equal(answer.headers.get('x-medoed-role'), 'final');
        const calls = provider.state.requests.slice(before);
        assert.equal(calls.some(request => JSON.stringify(request.body.messages).includes('Список дел final')), false);
        const final = calls.find(request => JSON.stringify(request.body.messages).includes('Ты final'));
        const text = JSON.stringify(final.body.messages);
        assert.match(text, /СПИСОКДЕЛ/);
        assert.equal(final.body.messages.length < 8, true);
    });

    test('scout and prep keep the todo list and prep keeps its own list', async () => {
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(saved.status, 200);
        const before = provider.state.requests.length;
        await chat(gateway, 'smart', {
            messages: [{ role: 'user', content: 'поправь кнопку' }],
            tools: [
                { type: 'function', function: { name: 'todoWrite', parameters: { type: 'object' } } },
                { type: 'function', function: { name: 'writeFile', parameters: { type: 'object' } } },
                { type: 'function', function: { name: 'getFileContent', parameters: { type: 'object' } } }
            ]
        });
        const prep = provider.state.requests.slice(before).find(request => JSON.stringify(request.body.messages).includes('[SMART PIPELINE — ПРАВКА]'));
        const names = (prep.body.tools || []).map(tool => tool.function.name);
        assert.equal(names.includes('todoWrite'), true);
        assert.equal(names.includes('getFileContent'), true);
        assert.equal(names.includes('writeFile'), false);

        const beforeList = provider.state.requests.length;
        await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'поправь кнопку' },
                {
                    role: 'assistant',
                    content: '<!-- medoed:prep\nЗадача: кнопка\n-->',
                    tool_calls: [{ id: 't1', type: 'function', function: { name: 'todoWrite', arguments: '{}' } }]
                },
                { role: 'tool', tool_call_id: 't1', content: '{"success":true}' }
            ],
            tools: [
                { type: 'function', function: { name: 'todoWrite', parameters: { type: 'object' } } },
                { type: 'function', function: { name: 'writeFile', parameters: { type: 'object' } } }
            ]
        });
        const calls = provider.state.requests.slice(beforeList);
        const resume = calls.find(request => JSON.stringify(request.body.messages).includes('РЕЗУЛЬТАТ ЧТЕНИЯ ДЛЯ PREP'));
        const resumeNames = (resume.body.tools || []).map(tool => tool.function.name);
        assert.equal(resumeNames.includes('todoWrite'), true);
        assert.equal(resumeNames.includes('writeFile'), false);
        assert.equal(calls.some(request => JSON.stringify(request.body.messages).includes('Список дел final')), false);
    });

    test('a sentence without a packet marker does not replace the saved packet', async () => {
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(saved.status, 200);
        const before = provider.state.requests.length;
        const answer = await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'поправь кнопку' },
                {
                    role: 'assistant',
                    content: '<!-- medoed:handoff-body -->\nЗАКРЫТЫЙПАКЕТ\n<!-- /medoed:handoff-body -->'
                },
                {
                    role: 'assistant',
                    content: '<!-- medoed:todo -->',
                    tool_calls: [{ id: 't1', type: 'function', function: { name: 'getFileContent', arguments: '{}' } }]
                },
                { role: 'tool', tool_call_id: 't1', content: 'НЕПАКЕТ' }
            ],
            tools: [
                { type: 'function', function: { name: 'todoWrite', parameters: { type: 'object' } } },
                { type: 'function', function: { name: 'getFileContent', parameters: { type: 'object' } } }
            ]
        });
        assert.equal(answer.status, 200);
        assert.equal(answer.headers.get('x-medoed-role'), 'final');
        const calls = provider.state.requests.slice(before);
        const final = calls.find(request => JSON.stringify(request.body.messages).includes('Ты final'));
        const finalText = JSON.stringify(final.body.messages);
        assert.match(finalText, /ЗАКРЫТЫЙПАКЕТ/);
        assert.equal(finalText.includes('Не хватает фактов'), false);
        assert.equal(calls.some(request => JSON.stringify(request.body.messages).includes('Маркера пакета нет')), true);
    });

    test('a todo list does not turn reading back on after four reads', async () => {
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(saved.status, 200);
        const call = id => ({ id, type: 'function', function: { name: 'getFileContent', arguments: '{}' } });
        const before = provider.state.requests.length;
        const answer = await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'поправь кнопку' },
                { role: 'assistant', content: '<!-- medoed:handoff-body -->\nЗАКРЫТЫЙПАКЕТ\n<!-- /medoed:handoff-body -->' },
                { role: 'assistant', tool_calls: [call('a1')] },
                { role: 'tool', tool_call_id: 'a1', content: 'один' },
                { role: 'assistant', tool_calls: [call('a2')] },
                { role: 'tool', tool_call_id: 'a2', content: 'два' },
                { role: 'assistant', tool_calls: [call('a3')] },
                { role: 'tool', tool_call_id: 'a3', content: 'три' },
                { role: 'assistant', tool_calls: [call('a4')] },
                { role: 'tool', tool_call_id: 'a4', content: 'четыре' },
                {
                    role: 'assistant',
                    content: '',
                    tool_calls: [{ id: 't1', type: 'function', function: { name: 'todoWrite', arguments: '{}' } }]
                },
                { role: 'tool', tool_call_id: 't1', content: '{"success":true}' }
            ],
            tools: [
                { type: 'function', function: { name: 'getFileContent', parameters: { type: 'object' } } },
                { type: 'function', function: { name: 'writeFile', parameters: { type: 'object' } } },
                { type: 'function', function: { name: 'todoWrite', parameters: { type: 'object' } } }
            ]
        });
        assert.equal(answer.status, 200);
        assert.equal(answer.headers.get('x-medoed-role'), 'final');
        const final = provider.state.requests.slice(before).find(request => JSON.stringify(request.body.messages).includes('Ты final'));
        const names = (final.body.tools || []).map(tool => tool.function.name);
        assert.match(JSON.stringify(final.body.messages), /ЗАКРЫТЫЙПАКЕТ/);
        assert.match(JSON.stringify(final.body.messages), /Больше не читай/);
        assert.equal(names.includes('writeFile'), true);
        assert.equal(names.includes('getFileContent'), false);
    });

    test('a read after the packet returns to final', async () => {
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(saved.status, 200);
        const before = provider.state.requests.length;
        const answer = await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'поправь кнопку' },
                { role: 'assistant', content: '<!-- medoed:handoff-body -->\nЗАКРЫТЫЙПАКЕТ\n<!-- /medoed:handoff-body -->' },
                {
                    role: 'assistant',
                    content: '',
                    tool_calls: [{ id: 'r1', type: 'function', function: { name: 'getFileContent', arguments: '{}' } }]
                },
                { role: 'tool', tool_call_id: 'r1', content: 'ТЕЛОФАЙЛА' }
            ],
            tools: [
                { type: 'function', function: { name: 'getFileContent', parameters: { type: 'object' } } },
                { type: 'function', function: { name: 'writeFile', parameters: { type: 'object' } } }
            ]
        });
        assert.equal(answer.status, 200);
        assert.equal(answer.headers.get('x-medoed-role'), 'final');
        const calls = provider.state.requests.slice(before);
        const final = calls.find(request => JSON.stringify(request.body.messages).includes('Ты final'));
        const text = JSON.stringify(final.body.messages);
        assert.match(text, /ЗАКРЫТЫЙПАКЕТ/);
        assert.match(text, /ТЕЛОФАЙЛА/);
        assert.equal(calls.some(request => JSON.stringify(request.body.messages).includes('Список дел final')), false);
    });

    test('a shell result after the packet returns to final', async () => {
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(saved.status, 200);
        const call = (id, name) => ({ id, type: 'function', function: { name, arguments: '{}' } });
        const rounds = [];
        for (let i = 1; i <= 6; i++) {
            rounds.push({ role: 'assistant', tool_calls: [call(`r${i}`, 'getFileContent')] });
            rounds.push({ role: 'tool', tool_call_id: `r${i}`, content: i === 1 ? 'СТАРЫЙКРУГ' : `чтение${i}` });
        }
        const before = provider.state.requests.length;
        const answer = await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'поправь кнопку' },
                { role: 'assistant', content: '<!-- medoed:handoff-body -->\nЗАКРЫТЫЙПАКЕТ\n<!-- /medoed:handoff-body -->' },
                ...rounds,
                { role: 'assistant', content: '', tool_calls: [call('s1', 'shellExecute')] },
                { role: 'tool', tool_call_id: 's1', content: 'ОШИБКАОБОЛОЧКИ' }
            ],
            tools: [
                { type: 'function', function: { name: 'getFileContent', parameters: { type: 'object' } } },
                { type: 'function', function: { name: 'shellExecute', parameters: { type: 'object' } } },
                { type: 'function', function: { name: 'writeFile', parameters: { type: 'object' } } }
            ]
        });
        assert.equal(answer.status, 200);
        assert.equal(answer.headers.get('x-medoed-role'), 'final');
        const calls = provider.state.requests.slice(before).filter(notIntent);
        const final = calls.find(request => JSON.stringify(request.body.messages).includes('Ты final'));
        const text = JSON.stringify(final.body.messages);
        const names = (final.body.tools || []).map(tool => tool.function.name);
        assert.match(text, /ЗАКРЫТЫЙПАКЕТ/);
        assert.match(text, /ОШИБКАОБОЛОЧКИ/);
        assert.equal(text.includes('СТАРЫЙКРУГ'), false);
        assert.equal(text.includes('СЖАТЫЙ ПАКЕТ'), false);
        assert.equal(names.includes('writeFile'), true);
        assert.equal(names.includes('getFileContent'), false);
    });

    test('after a todo round final still sees the earlier read', async () => {
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(saved.status, 200);
        const call = (id, name) => ({ id, type: 'function', function: { name, arguments: '{}' } });
        const before = provider.state.requests.length;
        const answer = await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'поправь кнопку' },
                { role: 'assistant', content: '<!-- medoed:handoff-body -->\nЗАКРЫТЫЙПАКЕТ\n<!-- /medoed:handoff-body -->' },
                { role: 'assistant', content: '', tool_calls: [call('r1', 'getFileContent')] },
                { role: 'tool', tool_call_id: 'r1', content: 'ПРОЧИТАННЫЕПРАВИЛА' },
                { role: 'assistant', content: '', tool_calls: [call('t1', 'todoWrite')] },
                { role: 'tool', tool_call_id: 't1', content: 'ПЛАНЗАПИСАН' }
            ],
            tools: [
                { type: 'function', function: { name: 'getFileContent', parameters: { type: 'object' } } },
                { type: 'function', function: { name: 'todoWrite', parameters: { type: 'object' } } },
                { type: 'function', function: { name: 'writeFile', parameters: { type: 'object' } } }
            ]
        });
        assert.equal(answer.status, 200);
        const calls = provider.state.requests.slice(before).filter(notIntent);
        const final = calls.find(request => JSON.stringify(request.body.messages).includes('Ты final'));
        const text = JSON.stringify(final.body.messages);
        assert.match(text, /ПРОЧИТАННЫЕПРАВИЛА/);
        assert.match(text, /ПЛАНЗАПИСАН/);
    });

    test('non-read steps after the packet do not evict earlier file reads in final', async () => {
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(saved.status, 200);
        const call = (id, name, args = '{}') => ({ id, type: 'function', function: { name, arguments: args } });
        const before = provider.state.requests.length;
        const answer = await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'поправь кнопку' },
                { role: 'assistant', content: '<!-- medoed:handoff-body -->\nЗАКРЫТЫЙПАКЕТ\n<!-- /medoed:handoff-body -->' },
                { role: 'assistant', content: '', tool_calls: [call('r1', 'getFileContent', '{"path":"main.py"}')] },
                { role: 'tool', tool_call_id: 'r1', content: 'КОДГЕНЕРАЦИИEXCEL' },
                { role: 'assistant', content: '', tool_calls: [call('t1', 'todoWrite', '{"step":1}')] },
                { role: 'tool', tool_call_id: 't1', content: 'ПЛАН1' },
                { role: 'assistant', content: '', tool_calls: [call('s1', 'searchInWorkspace', '{"q":"excel"}')] },
                { role: 'tool', tool_call_id: 's1', content: 'ПОИСК1' },
                { role: 'assistant', content: '', tool_calls: [call('w1', 'writeFileReplacements', '{"path":"page.tsx"}')] },
                { role: 'tool', tool_call_id: 'w1', content: 'Successfully applied' },
                { role: 'assistant', content: '', tool_calls: [call('sh1', 'shellExecute', '{"cmd":"sed"}')] },
                { role: 'tool', tool_call_id: 'sh1', content: 'ПРОВЕРКАSED' }
            ],
            tools: [
                { type: 'function', function: { name: 'getFileContent', parameters: { type: 'object' } } },
                { type: 'function', function: { name: 'todoWrite', parameters: { type: 'object' } } },
                { type: 'function', function: { name: 'searchInWorkspace', parameters: { type: 'object' } } },
                { type: 'function', function: { name: 'writeFileReplacements', parameters: { type: 'object' } } },
                { type: 'function', function: { name: 'shellExecute', parameters: { type: 'object' } } }
            ]
        });
        assert.equal(answer.status, 200);
        const calls = provider.state.requests.slice(before).filter(notIntent);
        const final = calls.find(request => JSON.stringify(request.body.messages).includes('Ты final'));
        const text = JSON.stringify(final.body.messages);
        assert.match(text, /КОДГЕНЕРАЦИИEXCEL/);
        assert.match(text, /ПРОВЕРКАSED/);
    });

    test('the intent call sees the stored task, the last answer and the line', async () => {
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(saved.status, 200);
        const before = provider.state.requests.length;
        const answer = await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'поправь кнопку' },
                { role: 'assistant', content: '<!-- medoed:prep\nЗадача: КНОПКАРЯДОМ\n-->\nСделал черновик' },
                { role: 'user', content: 'в файле один артикул' }
            ]
        });
        assert.equal(answer.status, 200);
        const intent = provider.state.requests.slice(before).find(request => String(request.body.messages?.[0]?.content || '').includes('medoed-intent'));
        const text = String(intent.body.messages.find(message => message.role === 'user')?.content || '');
        assert.match(text, /КНОПКАРЯДОМ/);
        assert.match(text, /Сделал черновик/);
        assert.match(text, /в файле один артикул/);
        assert.equal(text.includes('поправь кнопку'), false);
    });

    test('a failed write after the packet stays with final', async () => {
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(saved.status, 200);
        const before = provider.state.requests.length;
        const answer = await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'поправь кнопку' },
                { role: 'assistant', content: '<!-- medoed:handoff-body -->\nЗАКРЫТЫЙПАКЕТ\n<!-- /medoed:handoff-body -->' },
                {
                    role: 'assistant',
                    content: '',
                    tool_calls: [{ id: 'w1', type: 'function', function: { name: 'writeFileContent', arguments: '{"path":"/tmp/medoed_fby_edit.py"}' } }]
                },
                { role: 'tool', tool_call_id: 'w1', content: '{"error":"Access to \'/tmp/medoed_fby_edit.py\' is not allowed."}' }
            ],
            tools: [
                { type: 'function', function: { name: 'writeFileContent', parameters: { type: 'object' } } },
                { type: 'function', function: { name: 'writeFile', parameters: { type: 'object' } } }
            ]
        });
        assert.equal(answer.status, 200);
        assert.equal(answer.headers.get('x-medoed-role'), 'final');
        const calls = provider.state.requests.slice(before).filter(notIntent);
        const final = calls.find(request => JSON.stringify(request.body.messages).includes('Ты final'));
        const text = JSON.stringify(final.body.messages);
        assert.match(text, /ЗАКРЫТЫЙПАКЕТ/);
        assert.match(text, /not allowed/);
        assert.equal(calls.some(request => JSON.stringify(request.body.messages).includes('ПРОВЕРКА ПОСЛЕ ПРАВКИ')), false);
    });

    test('an unknown tool stops the turn and does not call a model', async () => {
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(saved.status, 200);
        const before = provider.state.requests.length;
        const answer = await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'поправь кнопку' },
                {
                    role: 'assistant',
                    content: '',
                    tool_calls: [{ id: 't1', type: 'function', function: { name: 'mysteryTool', arguments: '{}' } }]
                },
                { role: 'tool', tool_call_id: 't1', content: 'НЕИЗВЕСТНЫЙ' }
            ],
            tools: [{ type: 'function', function: { name: 'mysteryTool', parameters: { type: 'object' } } }]
        });
        assert.equal(answer.status, 200);
        assert.equal(answer.headers.get('x-medoed-role'), 'gateway');
        const visible = (await answer.json()).choices[0].message.content;
        assert.match(visible, /Шлюз не знает/);
        assert.match(visible, /mysteryTool/);
        const calls = provider.state.requests.slice(before);
        assert.equal(calls.some(request => JSON.stringify(request.body).includes('НЕИЗВЕСТНЫЙ')), false);
    });

    test('the scout keeps its lookup and stops after four reads', async () => {
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(saved.status, 200);
        const call = id => ({ id, type: 'function', function: { name: 'getFileContent', arguments: '{}' } });
        const stamp = id => ({
            role: 'assistant',
            content: '<!-- medoed:scout-task\nИСКОМАЯСТРОКА\n-->',
            tool_calls: [call(id)]
        });
        const before = provider.state.requests.length;
        const answer = await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'поправь кнопку' },
                stamp('a1'),
                { role: 'tool', tool_call_id: 'a1', content: 'один' },
                stamp('a2'),
                { role: 'tool', tool_call_id: 'a2', content: 'два' },
                stamp('a3'),
                { role: 'tool', tool_call_id: 'a3', content: 'три' },
                stamp('a4'),
                { role: 'tool', tool_call_id: 'a4', content: 'четыре' }
            ],
            tools: [{ type: 'function', function: { name: 'getFileContent', parameters: { type: 'object' } } }]
        });
        assert.equal(answer.status, 200);
        const scout = provider.state.requests.slice(before).find(request => JSON.stringify(request.body.messages).includes('Найди один факт для prep'));
        const text = JSON.stringify(scout.body.messages);
        assert.match(text, /ИСКОМАЯСТРОКА/);
        assert.match(text, /Чтений достаточно/);
        assert.equal(scout.body.tools, undefined);
    });

    test('search and shell do not spend the file-read limit', async () => {
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(saved.status, 200);
        const rounds = [];
        for (let i = 1; i <= 4; i++) {
            rounds.push({ role: 'assistant', content: '', tool_calls: [{ id: `s${i}`, type: 'function', function: { name: 'searchInWorkspace', arguments: `{"q":"${i}"}` } }] });
            rounds.push({ role: 'tool', tool_call_id: `s${i}`, content: `поиск${i}` });
            rounds.push({ role: 'assistant', content: '', tool_calls: [{ id: `h${i}`, type: 'function', function: { name: 'shellExecute', arguments: `{"command":"ls ${i}"}` } }] });
            rounds.push({ role: 'tool', tool_call_id: `h${i}`, content: `шел${i}` });
        }
        const before = provider.state.requests.length;
        const answer = await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'поправь кнопку' },
                { role: 'assistant', content: '<!-- medoed:handoff-body -->\nЗАКРЫТЫЙПАКЕТ\n<!-- /medoed:handoff-body -->' },
                ...rounds
            ],
            tools: [
                { type: 'function', function: { name: 'getFileContent', parameters: { type: 'object' } } },
                { type: 'function', function: { name: 'searchInWorkspace', parameters: { type: 'object' } } },
                { type: 'function', function: { name: 'shellExecute', parameters: { type: 'object' } } },
                { type: 'function', function: { name: 'writeFile', parameters: { type: 'object' } } }
            ]
        });
        assert.equal(answer.status, 200);
        assert.equal(answer.headers.get('x-medoed-role'), 'final');
        const final = provider.state.requests.slice(before).find(request => JSON.stringify(request.body.messages).includes('Ты final'));
        const names = (final.body.tools || []).map(tool => tool.function.name);
        assert.equal(names.includes('getFileContent'), true);
        assert.equal(names.includes('writeFile'), true);
        assert.equal(names.includes('searchInWorkspace'), false);
        assert.equal(names.includes('shellExecute'), false);
        assert.equal(JSON.stringify(final.body.messages).includes('Больше не читай'), false);
    });

    test('final stops reading after four reads and keeps the write tool', async () => {
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(saved.status, 200);
        const call = id => ({ id, type: 'function', function: { name: 'getFileContent', arguments: '{}' } });
        const stamp = (id, content) => ({ role: 'assistant', content, tool_calls: [call(id)] });
        const before = provider.state.requests.length;
        const answer = await chat(gateway, 'smart', {
            messages: [
                { role: 'user', content: 'поправь кнопку' },
                stamp('a1', '<!-- medoed:handoff-body -->\nЗАКРЫТЫЙПАКЕТ\n<!-- /medoed:handoff-body -->'),
                { role: 'tool', tool_call_id: 'a1', content: 'один' },
                stamp('a2', 'ещё'),
                { role: 'tool', tool_call_id: 'a2', content: 'два' },
                stamp('a3', 'ещё'),
                { role: 'tool', tool_call_id: 'a3', content: 'три' },
                stamp('a4', '<!-- medoed:handoff-body -->\nЗАКРЫТЫЙПАКЕТ\n<!-- /medoed:handoff-body -->'),
                { role: 'tool', tool_call_id: 'a4', content: 'четыре' }
            ],
            tools: [
                { type: 'function', function: { name: 'getFileContent', parameters: { type: 'object' } } },
                { type: 'function', function: { name: 'writeFile', parameters: { type: 'object' } } }
            ]
        });
        assert.equal(answer.status, 200);
        const final = provider.state.requests.slice(before).find(request => JSON.stringify(request.body.messages).includes('Ты final'));
        const names = (final.body.tools || []).map(tool => tool.function.name);
        assert.equal(names.includes('writeFile'), true);
        assert.equal(names.includes('getFileContent'), false);
        assert.match(JSON.stringify(final.body.messages), /Больше не читай/);
    });

    test('a confirm reply ends with the yes question', async () => {
        const saved = await admin(gateway, 'PUT', '/admin/config', {
            ...baseRegistry(),
            smartPipeline: {
                enabled: true,
                allowedModels: ['cheap-scout', 'mid-planner', 'strong-coder'],
                defaults: { scout: 'cheap-scout', prep: 'mid-planner', final: 'strong-coder' }
            }
        });
        assert.equal(saved.status, 200);
        const prior = [
            { role: 'assistant', content: 'Понял так: файл по 1 шт.\n<!-- medoed:confirm -->' },
            { role: 'user', content: 'тут' }
        ];
        const quiet = await chat(gateway, 'smart', { messages: prior });
        assert.equal(quiet.status, 200);
        assert.equal(quiet.headers.get('x-medoed-role'), 'scout');
        const text = (await quiet.json()).choices[0].message.content;
        assert.match(text, /real reply\nВерно\?\n<!-- medoed:confirm -->\n<!-- medoed:prep\nЗадача: real reply\n-->$/);

        const streamed = await chat(gateway, 'smart', { messages: prior, stream: true });
        assert.equal(streamed.status, 200);
        const events = await readSse(streamed);
        const visible = events
            .filter(event => event !== '[DONE]')
            .map(event => JSON.parse(event)?.choices?.[0]?.delta?.content ?? '')
            .join('');
        assert.match(visible, /real reply\nВерно\?\n<!-- medoed:confirm -->\n<!-- medoed:prep\nЗадача: real reply\n-->$/);
    });
});

describe('anthropic cache marker', () => {
    const messages = [{ role: 'user', content: 'hi' }];
    const openrouter = { baseUrl: 'https://openrouter.ai/api/v1' };

    test('only an Anthropic model on OpenRouter gets cache_control', () => {
        const haiku = upstreamPayload({ upstream: 'anthropic/claude-haiku-5.5', provider: openrouter }, { messages });
        assert.deepEqual(haiku.cache_control, { type: 'ephemeral' });
        const sonnet = upstreamPayload({ upstream: 'anthropic/claude-sonnet-5.5', provider: openrouter }, { messages });
        assert.deepEqual(sonnet.cache_control, { type: 'ephemeral' });
        for (const upstream of ['openai/gpt-6.1-terra', 'deepseek/deepseek-v4']) {
            const payload = upstreamPayload({ upstream, provider: openrouter }, { messages });
            assert.equal(Object.hasOwn(payload, 'cache_control'), false);
        }
        const otherHost = upstreamPayload(
            { upstream: 'anthropic/claude-haiku-5.5', provider: { baseUrl: 'https://api.example/v1' } },
            { messages }
        );
        assert.equal(Object.hasOwn(otherHost, 'cache_control'), false);
        const kept = upstreamPayload(
            { upstream: 'anthropic/claude-haiku-5.5', provider: openrouter },
            { messages, cache_control: { type: 'ephemeral', ttl: '1h' } }
        );
        assert.deepEqual(kept.cache_control, { type: 'ephemeral', ttl: '1h' });
    });
});



describe('history closed with a user turn', () => {
    const route = { id: 'r', upstream: 'anthropic/claude-haiku-5.5', provider: { baseUrl: 'https://openrouter.ai/api/v1' } };
    const call = id => ({ id, type: 'function', function: { name: 'searchInWorkspace', arguments: '{}' } });
    const broken = id => ({ role: 'assistant', content: 'Сначала найду', tool_calls: [call(id)] });

    test('unanswered calls do not leave the assistant turn last', () => {
        const payload = upstreamPayload(route, {
            messages: [{ role: 'user', content: 'q' }, broken('a')],
            tools: [{ type: 'function', function: { name: 'searchInWorkspace' } }]
        });
        const last = payload.messages.at(-1);
        assert.equal(last.role, 'user');
        assert.match(last.content, /searchInWorkspace/);
        assert.ok(payload.tools);
    });

    test('a second broken turn withholds tools', () => {
        const payload = upstreamPayload(route, {
            messages: [{ role: 'user', content: 'q' }, broken('a'), broken('b')],
            tools: [{ type: 'function', function: { name: 'searchInWorkspace' } }]
        });
        assert.equal(payload.messages.at(-1).role, 'user');
        assert.equal(Object.hasOwn(payload, 'tools'), false);
        assert.equal(Object.hasOwn(payload, 'toolsDisabled'), false);
    });

    test('a normal history is untouched', () => {
        const messages = [{ role: 'user', content: 'q' }, broken('a'), { role: 'tool', tool_call_id: 'a', content: 'ok' }];
        assert.equal(upstreamPayload(route, { messages }).messages.length, 3);
    });
});
