// SPDX-License-Identifier: UNLICENSED
/** The per-account limits over HTTP: 429 with Retry-After, other accounts unaffected, settings from /admin. */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signUser } from '../billing.mjs';
import { startGateway } from './helpers.mjs';

const ADMIN_KEY = 'admin-key-0123456789abcdef0123456789';

describe('rate limiting per account', () => {
    let gateway;
    let directory;
    const api = (method, route, body) => fetch(`${gateway.url}${route}`, {
        method,
        headers: { authorization: `Bearer ${ADMIN_KEY}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    const chat = user => fetch(`${gateway.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-medoed-user': user, 'x-medoed-user-sig': signUser(ADMIN_KEY, user) },
        body: JSON.stringify({ model: 'mock-fast', messages: [{ role: 'user', content: 'hi' }] })
    });

    before(async () => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-limit-'));
        gateway = await startGateway({
            GATEWAY_ADMIN_KEY: ADMIN_KEY,
            GATEWAY_CONFIG_FILE: path.join(directory, 'config.json'),
            BILLING_STORE: 'memory'
        });
        const saved = await api('PUT', '/admin/config', { billing: { usdToRubRate: 90, requestsPerMinute: 2, maxConcurrent: 3 } });
        assert.equal(saved.status, 200);
    });
    after(() => {
        gateway.stop();
        fs.rmSync(directory, { recursive: true, force: true });
    });

    test('the request over the limit gets 429 with Retry-After; another account is unaffected', async () => {
        assert.equal((await chat('limited')).status, 200);
        assert.equal((await chat('limited')).status, 200);
        const refused = await chat('limited');
        assert.equal(refused.status, 429);
        assert.equal((await refused.json()).error.code, 'rate_limit_exceeded');
        const wait = Number(refused.headers.get('retry-after'));
        assert.ok(wait >= 1 && wait <= 60);
        assert.equal((await chat('other')).status, 200);
    });

    test('the saved values are read back; a bad value is refused', async () => {
        const config = await (await api('GET', '/admin/config')).json();
        assert.equal(config.config.billing.requestsPerMinute, 2);
        const bad = await api('PUT', '/admin/config', { billing: { requestsPerMinute: -5 } });
        assert.equal(bad.status, 400);
    });

    test('0 turns the limit off', async () => {
        assert.equal((await api('PUT', '/admin/config', { billing: { requestsPerMinute: 0, maxConcurrent: 0 } })).status, 200);
        for (let i = 0; i < 5; i++) {
            assert.equal((await chat('unlimited')).status, 200);
        }
    });
});
