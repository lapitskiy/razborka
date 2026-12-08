// SPDX-License-Identifier: UNLICENSED
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createYooKassa, quotePayment } from '../yookassa.mjs';
import { validateConfig } from '../config.mjs';
import { startGateway } from './helpers.mjs';

function fixture() {
    const orders = new Map();
    const provider = new Map();
    let credit = 0;
    let fail = false;
    let rate = 85;
    const config = { provider: 'yookassa', shopId: 'shop', enabled: true,
        receipt: { vatCode: 1, paymentSubject: 'service', paymentMode: 'full_prepayment' } };
    const store = {
        async hasUnfinishedPaymentsFromAnotherShop(shopId) {
            return [...orders.values()].some(x => ['creating', 'pending', 'review'].includes(x.status) && x.shop_id !== shopId);
        },
        async createPayment(order) {
            const previous = orders.get(order.id);
            if (previous) return previous;
            const existing = [...orders.values()].find(x => x.user_id === order.userId && ['creating', 'pending', 'review'].includes(x.status));
            if (existing) return existing;
            const row = { id: order.id, user_id: order.userId, amount_usd: order.amountUsd, amount_rub: order.amountRub,
                usd_rate: order.rate, shop_id: order.shopId, return_url: order.returnUrl, receipt: order.receipt,
                status: 'creating', created_at: new Date(), provider_id: null };
            orders.set(row.id, row); return row;
        },
        async getPayment(id) { return orders.get(id); },
        async paymentHistory(userId) { return [...orders.values()].filter(order => order.user_id === userId).slice(0, 50); },
        async getPaymentByProvider(id) { return [...orders.values()].find(x => x.provider_id === id); },
        async activePayment(id) { return [...orders.values()].find(x => x.user_id === id && ['creating', 'pending', 'review'].includes(x.status)); },
        async duePayments() { return [...orders.values()].filter(x => ['creating', 'pending'].includes(x.status)); },
        async touchPayment() {},
        async attachPayment(id, providerId, url) { const row = orders.get(id); row.provider_id = providerId; row.confirmation_url = url; row.status = 'pending'; return row; },
        async updatePayment(id, status) { const row = orders.get(id); if (['creating', 'pending'].includes(row.status)) { row.status = status; if (status === 'succeeded') credit++; } return row; }
    };
    const fetchImpl = async (url, opts) => {
        if (fail) throw new Error('network');
        assert.equal(opts.headers.authorization, 'Basic ' + Buffer.from(`${config.shopId}:secret`).toString('base64'));
        if (opts.method === 'POST') {
            const body = JSON.parse(opts.body); const key = opts.headers['Idempotence-Key'];
            if (!provider.has(key)) provider.set(key, { id: key, status: 'pending', paid: false, amount: body.amount,
                metadata: body.metadata, receipt: body.receipt, confirmation: { confirmation_url: 'https://yookassa.ru/checkout' } });
            return { ok: true, json: async () => provider.get(key) };
        }
        return { ok: true, json: async () => provider.get(url.split('/').pop()) };
    };
    const payments = createYooKassa({ store, settings: () => config, secretKey: 'secret', publicUrl: 'https://example.com', rate: () => rate, fetchImpl });
    return { payments: { ...payments, create: (user, usd, rub, id = randomUUID(), email = 'alice@example.test') => payments.create(user, usd, rub, id, email) }, config, orders, provider, get credit() { return credit; }, set fail(x) { fail = x; }, set rate(x) { rate = x; } };
}

test('history is user-scoped, read-only and exposes only pending confirmation links', async () => {
    const f = fixture();
    const alice = await f.payments.create('alice', '10', '850.00');
    const bob = await f.payments.create('bob', '5', '425.00');
    f.orders.get(alice.id).status = 'review';
    f.config.enabled = false;
    const history = await f.payments.history('alice');
    assert.equal(history.length, 1);
    assert.equal(history[0].id, alice.id);
    assert.equal(history[0].status, 'review');
    assert.equal(history[0].confirmationUrl, null);
    assert.deepEqual(Object.keys(history[0]).sort(), ['amountRub', 'amountUsd', 'confirmationUrl', 'createdAt', 'id', 'status']);
    assert.equal((await f.payments.history('bob'))[0].id, bob.id);
    assert.equal((await f.payments.history('bob'))[0].confirmationUrl, 'https://yookassa.ru/checkout');
    assert.deepEqual(await f.payments.history('nobody'), []);
    await assert.rejects(f.payments.history('../alice'), /Invalid user/);
    assert.equal(f.provider.size, 2);
});

test('configuration defaults to disabled and validates shop credentials safely', () => {
    const emptyReceipt = { vatCode: null, paymentSubject: '', paymentMode: '' };
    assert.deepEqual(validateConfig({}).billing.payments, { provider: 'yookassa', enabled: false, shopId: '', receipt: emptyReceipt });
    const config = validateConfig({ billing: { usdToRubRate: 91, payments: { provider: 'yookassa', enabled: true, shopId: 'shop-123' } } });
    assert.equal(config.billing.usdToRubRate, 91);
    assert.deepEqual(config.billing.payments, { provider: 'yookassa', enabled: true, shopId: 'shop-123', receipt: emptyReceipt });
    for (const receipt of [{ vatCode: 0 }, { vatCode: '1' }, { vatCode: 13 }, { paymentSubject: 'invalid' }, { paymentMode: 'invalid' }]) {
        assert.throws(() => validateConfig({ billing: { payments: { receipt } } }));
    }
    for (const payments of [{ enabled: true }, { enabled: 'false' }, { provider: 'other' }, { shopId: 'bad:id' }, { shopId: 'bad id' }, { shopId: '\u0000' }]) {
        assert.throws(() => validateConfig({ billing: { payments } }));
    }
});

test('receipt settings and email are required before an order is created', async () => {
    const f = fixture();
    for (const email of ['', 'invalid', 'a\n@b.test', 'x@a..test', 'x'.repeat(255) + '@a.test']) {
        await assert.rejects(f.payments.create('alice', '10', '850.00', randomUUID(), email), /valid email/);
    }
    f.config.receipt.vatCode = null;
    await assert.rejects(f.payments.create('alice', '10', '850.00'), /Receipt settings/);
    assert.equal(f.orders.size, 0);
    assert.equal(f.provider.size, 0);
});

test('the order freezes receipt details and retry uses the identical payload', async () => {
    const f = fixture();
    f.fail = true;
    const id = randomUUID();
    await assert.rejects(f.payments.create('alice', '10', '850.00', id, 'customer@example.test'));
    const saved = structuredClone(f.orders.get(id).receipt);
    assert.deepEqual(saved, { customer: { email: 'customer@example.test' }, items: [{ description: 'Medoed AI balance top-up',
        quantity: '1.00', amount: { value: '850.00', currency: 'RUB' }, vat_code: 1, payment_subject: 'service', payment_mode: 'full_prepayment' }] });
    f.config.receipt.vatCode = 11;
    f.config.receipt.paymentMode = 'full_payment';
    f.fail = false;
    await f.payments.create('alice', '10', '850.00', id, 'changed@example.test');
    assert.deepEqual(f.provider.get(id).receipt, saved);
    assert.ok(!JSON.stringify(await f.payments.history('alice')).includes('customer@example.test'));
    assert.ok(!JSON.stringify(await f.payments.status('alice', id)).includes('customer@example.test'));
});

test('legacy creating orders without receipt are not retried with a changed request', async () => {
    const f = fixture();
    f.fail = true;
    const id = randomUUID();
    await assert.rejects(f.payments.create('alice', '10', '850.00', id));
    f.orders.get(id).receipt = null;
    f.fail = false;
    await f.payments.reconcile();
    assert.equal(f.orders.get(id).status, 'review');
    assert.equal(f.provider.size, 0);
});

test('quote uses exact decimal rounding and rejects invalid input', () => {
    assert.deepEqual(quotePayment('1.01', 85.12345678), { amountUsd: '1.01', amountRub: '85.97', rate: '85.12345678' });
    for (const value of ['0.99', '501', '-1', '10.001', '1e2', 'NaN']) assert.throws(() => quotePayment(value, 85));
});

test('duplicate creation, verified success, repeated notifications and foreign user', async () => {
    const f = fixture();
    const first = await f.payments.create('alice', '10', '850.00');
    const second = await f.payments.create('alice', '20', '1700.00');
    assert.equal(first.id, second.id); assert.equal(f.provider.size, 1);
    assert.equal(await f.payments.status('bob', first.id), null);
    const remote = f.provider.get(first.id); remote.status = 'succeeded'; remote.paid = true;
    await Promise.all([f.payments.notification(first.id), f.payments.notification(first.id), f.payments.status('alice', first.id)]);
    assert.equal(f.credit, 1);
    assert.equal((await f.payments.status('alice', first.id)).status, 'succeeded');
});

test('concurrent creation for one user uses one provider payment', async () => {
    const f = fixture();
    const results = await Promise.all(Array.from({ length: 10 }, () => f.payments.create('alice', '10', '850.00')));
    assert.equal(new Set(results.map(x => x.id)).size, 1);
    assert.equal(f.provider.size, 1);
});

test('lost create response is retried using the same idempotence key and fixed quote', async () => {
    const f = fixture(); f.fail = true;
    await assert.rejects(f.payments.create('alice', '10', '850.00'));
    f.fail = false; f.rate = 100;
    await f.payments.reconcile();
    const order = [...f.orders.values()][0];
    assert.equal(order.amount_rub, '850.00'); assert.equal(f.provider.size, 1);
    assert.equal((await f.payments.status('alice', order.id)).status, 'pending');
});

test('mismatched amount goes to review and canceled or unpaid payments do not credit', async () => {
    const f = fixture();
    const a = await f.payments.create('alice', '10', '850.00');
    const remote = f.provider.get(a.id); remote.status = 'succeeded'; remote.paid = true; remote.amount.value = '1.00';
    assert.equal((await f.payments.status('alice', a.id)).status, 'review');
    const b = await f.payments.create('bob', '10', '850.00');
    const second = f.provider.get(b.id); second.status = 'canceled';
    assert.equal((await f.payments.status('bob', b.id)).status, 'canceled');
    assert.equal(f.credit, 0);
});

test('retrying the same create request after it has completed cannot create a second payment', async () => {
    const f = fixture();
    const id = randomUUID();
    const order = await f.payments.create('alice', '10', '850.00', id);
    const remote = f.provider.get(id); remote.status = 'succeeded'; remote.paid = true;
    await f.payments.notification(id);
    const retry = await f.payments.create('alice', '10', '850.00', id);
    assert.equal(retry.id, order.id);
    assert.equal(retry.status, 'succeeded');
    assert.equal(f.provider.size, 1);
    assert.equal(f.credit, 1);
    await assert.rejects(f.payments.create('bob', '10', '850.00', id), /Invalid payment key/);
});

test('settings apply dynamically and disabling new payments keeps reconciliation active', async () => {
    const f = fixture();
    f.config.enabled = false;
    assert.throws(() => f.payments.quote('10'), /temporarily unavailable/);
    await assert.rejects(f.payments.create('alice', '10', '850.00'), /temporarily unavailable/);
    f.config.enabled = true;
    assert.equal(f.payments.quote('10').amountRub, '850.00');
    const first = await f.payments.create('alice', '10', '850.00');
    f.config.enabled = false;
    await assert.rejects(f.payments.create('bob', '10', '850.00'), /temporarily unavailable/);
    assert.equal((await f.payments.status('alice', first.id)).status, 'pending');
    f.provider.get(first.id).status = 'succeeded'; f.provider.get(first.id).paid = true;
    await f.payments.reconcile();
    assert.equal(f.credit, 1);
    await f.payments.notification(first.id);
    assert.equal(f.credit, 1);
    f.config.shopId = 'new-shop';
    assert.equal((await f.payments.status('alice', first.id)).status, 'succeeded');
});

test('legacy unknown shop orders are not sent to the provider or credited', async () => {
    const f = fixture();
    const first = await f.payments.create('alice', '10', '850.00');
    f.orders.get(first.id).shop_id = null;
    f.provider.get(first.id).status = 'succeeded'; f.provider.get(first.id).paid = true;
    await assert.rejects(f.payments.status('alice', first.id), /manual review/);
    await assert.rejects(f.payments.create('bob', '10', '850.00'), /manual review/);
    await f.payments.reconcile();
    assert.equal(f.credit, 0);
});

test('admin config preserves payments when an older admin saves unrelated settings', async () => {
    const key = 'admin-key-0123456789abcdef0123456789';
    const secret = 'not-a-real-secret-for-payment-tests';
    const gateway = await startGateway({ GATEWAY_ADMIN_KEY: key, BILLING_STORE: 'memory', YOOKASSA_SECRET_KEY: secret,
        MEDOED_PUBLIC_URL: 'https://payments.example.test/subpath' });
    const request = (method, body) => fetch(gateway.url + '/admin/config', { method,
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}) });
    try {
        let response = await request('GET');
        const initial = await response.json();
        assert.equal(initial.paymentSecretSet, true);
        assert.equal(initial.paymentPublicUrl, 'https://payments.example.test');
        assert.ok(!JSON.stringify(initial).includes(secret));
        const config = structuredClone(initial.config);
        config.billing.payments.enabled = false;
        config.billing.payments.receipt = { vatCode: 1, paymentSubject: 'service', paymentMode: 'full_prepayment' };
        response = await request('PUT', config);
        assert.equal(response.status, 200);
        delete config.billing.payments;
        config.billing.usdToRubRate = 93;
        response = await request('PUT', config);
        assert.equal(response.status, 200);
        const updated = await response.json();
        assert.equal(updated.config.billing.usdToRubRate, 93);
        assert.deepEqual(updated.config.billing.payments, { ...initial.config.billing.payments,
            receipt: { vatCode: 1, paymentSubject: 'service', paymentMode: 'full_prepayment' } });
        assert.ok(!JSON.stringify(updated).includes(secret));
        config.billing.payments = { provider: 'yookassa', enabled: false, shopId: '' };
        response = await request('PUT', config);
        assert.equal(response.status, 200);
        assert.deepEqual((await response.json()).config.billing.payments.receipt,
            { vatCode: 1, paymentSubject: 'service', paymentMode: 'full_prepayment' });
        config.billing.payments = { provider: 'yookassa', enabled: true, shopId: 'another-shop' };
        response = await request('PUT', config);
        assert.equal(response.status, 400);
    } finally { await gateway.stop(); }
});

test('expired uncertain creation needs review and rate changes require a new quote', async () => {
    const f = fixture();
    await assert.rejects(f.payments.create('alice', '10', '849.00'), /exchange rate changed/);
    f.fail = true; await assert.rejects(f.payments.create('alice', '10', '850.00'));
    [...f.orders.values()][0].created_at = new Date(Date.now() - 25 * 3600_000);
    f.fail = false; await f.payments.reconcile();
    assert.equal([...f.orders.values()][0].status, 'review'); assert.equal(f.provider.size, 0);
});
