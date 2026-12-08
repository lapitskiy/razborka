// SPDX-License-Identifier: UNLICENSED
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createConfigStore } from '../config.mjs';
import { createCbrRateUpdater, parseUsdRate } from '../cbr-rate.mjs';
import { startGateway } from './helpers.mjs';

const xml = '<ValCurs><Valute ID="R01239"><CharCode>EUR</CharCode><Nominal>1</Nominal><Value>99,0000</Value></Valute>'
    + '<Valute ID="R01235"><CharCode>USD</CharCode><Nominal>10</Nominal><Value>812,3456</Value></Valute></ValCurs>';
const response = (body = xml, status = 200) => new Response(body, { status });
const storeAt = file => createConfigStore({ file, allowInsecure: true, reservedModelIds: [] });
const filePath = () => path.join(mkdtempSync(path.join(tmpdir(), 'cbr-test-')), 'config.json');

test('parses the USD value and nominal, rejecting missing or invalid rates', () => {
    assert.equal(parseUsdRate(xml), 81.23456);
    for (const bad of ['', xml.replace('USD', 'XXX'), xml.replace('812,3456', '0'), xml.replace('<Nominal>10', '<Nominal>0')]) {
        assert.throws(() => parseUsdRate(bad), /invalid USD rate/);
    }
});

test('fetches and persists the rate without losing concurrent config edits', async () => {
    const file = filePath();
    const store = storeAt(file);
    let release;
    let calls = 0;
    const update = createCbrRateUpdater({ store, synchronized: fn => fn(), now: () => new Date('2026-01-01T00:00:00Z'),
        fetchImpl: async (url, options) => {
            calls++;
            assert.equal(url, 'https://www.cbr.ru/scripts/XML_daily.asp');
            assert.equal(options.redirect, 'error');
            await new Promise(resolve => { release = resolve; });
            return response();
        } });
    const first = update();
    assert.equal(update(), first);
    store.save({ ...store.config, billing: { ...store.config.billing, requestsPerMinute: 17 } });
    release();
    await first;
    assert.equal(calls, 1);
    assert.equal(store.config.billing.usdToRubRate, 81.23456);
    assert.equal(store.config.billing.usdToRubRateUpdatedAt, '2026-01-01T00:00:00.000Z');
    assert.equal(storeAt(file).config.billing.requestsPerMinute, 17);
    assert.equal(JSON.parse(readFileSync(file)).billing.usdToRubRate, 81.23456);
});

test('keeps the last known rate on network, HTTP and invalid response errors', async () => {
    for (const fetchImpl of [async () => { throw new Error('offline'); }, async () => response('', 503), async () => response('bad')]) {
        const store = storeAt(filePath());
        store.save({ ...store.config, billing: { ...store.config.billing, usdToRubRate: 93, usdToRubRateUpdatedAt: '2026-01-01T00:00:00Z' } });
        const errors = [];
        await createCbrRateUpdater({ store, synchronized: fn => fn(), fetchImpl, log: error => errors.push(error) })();
        assert.equal(store.config.billing.usdToRubRate, 93);
        assert.equal(store.config.billing.usdToRubRateUpdatedAt, '2026-01-01T00:00:00Z');
        assert.match(errors[0], /CBR exchange rate update failed/);
    }
});

test('stale admin forms cannot overwrite an updated rate; manual changes clear its timestamp', async () => {
    const file = filePath();
    const store = storeAt(file);
    const timestamp = '2026-01-01T00:00:00.000Z';
    store.save({ ...store.config, billing: { ...store.config.billing, usdToRubRate: 91, usdToRubRateUpdatedAt: timestamp } });
    const key = 'admin-test-key-123456789';
    const gateway = await startGateway({ GATEWAY_ADMIN_KEY: key, GATEWAY_CONFIG_FILE: file });
    const request = (method, body) => fetch(gateway.url + '/admin/config', { method,
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    try {
        const original = (await (await request('GET')).json()).config;
        const stale = { ...original, billing: { ...original.billing, usdToRubRate: 85, usdToRubRateUpdatedAt: null, requestsPerMinute: 99 } };
        assert.equal((await request('PUT', stale)).status, 200);
        let saved = (await (await request('GET')).json()).config;
        assert.equal(saved.billing.usdToRubRate, 91);
        assert.equal(saved.billing.usdToRubRateUpdatedAt, timestamp);
        assert.equal(saved.billing.requestsPerMinute, 99);
        saved.billing.usdToRubRate = 95;
        assert.equal((await request('PUT', saved)).status, 200);
        saved = (await (await request('GET')).json()).config;
        assert.equal(saved.billing.usdToRubRate, 95);
        assert.equal(saved.billing.usdToRubRateUpdatedAt, null);
    } finally { gateway.stop(); }
});
