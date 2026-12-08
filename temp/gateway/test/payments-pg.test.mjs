// SPDX-License-Identifier: UNLICENSED
/**
 * Payment orders against real PostgreSQL: the SQL that the ledger store adds for
 * YooKassa. Skipped unless TEST_BILLING_PG_HOST points at a throwaway database.
 */
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createYooKassa } from '../yookassa.mjs';
import { createStore } from '../ledger-pg.mjs';

const options = () => ({
    host: process.env.TEST_BILLING_PG_HOST,
    port: Number(process.env.TEST_BILLING_PG_PORT ?? 5432),
    user: process.env.TEST_BILLING_PG_USER ?? 'medoed',
    database: process.env.TEST_BILLING_PG_DATABASE ?? 'medoed_billing_test',
    password: process.env.TEST_BILLING_PG_PASSWORD ?? ''
});

const isPaymentError = error => /Invalid payment key|manual review|unavailable/.test(String(error?.message));

if (!process.env.TEST_BILLING_PG_HOST) {
    test('payment orders: postgres (skipped without TEST_BILLING_PG_HOST)', { skip: true }, () => undefined);
} else {
    const { createPgStore } = await import('../ledger-pg.mjs');
    const store = await createPgStore(options());
    const user = () => `pay-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    after(() => store.close());

    const order = (userId, extra = {}) => ({
        id: randomUUID(), userId, amountUsd: '10.00', amountRub: '850.00', rate: '85.00000000',
        shopId: 'shop-a', returnUrl: 'https://example.test/finance?payment=x', ...extra
    });

    /** The shop rules look at every unfinished order, so a test starts from a clean queue. */
    const clearUnfinished = async () => {
        for (const row of await store.duePayments()) {
            await store.updatePayment(row.id, 'canceled');
        }
        const { rows } = await store.pool.query(`SELECT id FROM payment_orders WHERE status = 'review'`);
        for (const row of rows) {
            await store.pool.query(`UPDATE payment_orders SET status = 'canceled' WHERE id = $1`, [row.id]);
        }
    };

    describe('payment_orders in PostgreSQL', () => {
        test('history returns only the owner’s latest 50 orders, without private fields', async () => {
            const owner = user();
            const other = user();
            const first = await store.createPayment(order(owner));
            await store.updatePayment(first.id, 'canceled');
            const second = await store.createPayment(order(owner));
            await store.createPayment(order(other));
            const rows = await store.paymentHistory(owner);
            assert.equal(rows.length, 2);
            assert.deepEqual(new Set(rows.map(row => row.id)), new Set([first.id, second.id]));
            assert.deepEqual(Object.keys(rows[0]).sort(), ['amount_rub', 'amount_usd', 'confirmation_url', 'created_at', 'id', 'status']);
            await store.pool.query(`INSERT INTO payment_orders (id, user_id, amount_usd, amount_rub, usd_rate, return_url, shop_id, status)
                SELECT 'history-' || $2 || '-' || n, $1, 1, 85, 85, 'https://example.test', 'shop-a', 'canceled'
                FROM generate_series(1, 55) n`, [owner, randomUUID()]);
            assert.equal((await store.paymentHistory(owner)).length, 50);
        });
        test('an order keeps its shop and is returned again for the same key', async () => {
            const owner = user();
            const input = order(owner);
            const created = await store.createPayment(input);
            assert.equal(created.shop_id, 'shop-a');
            assert.equal(created.status, 'creating');
            assert.equal((await store.createPayment(input)).id, created.id);
            await assert.rejects(store.createPayment(order(user(), { id: input.id })), isPaymentError);
        });

        test('one active order per user even under parallel creation', async () => {
            const owner = user();
            const created = await Promise.all([store.createPayment(order(owner)), store.createPayment(order(owner)), store.createPayment(order(owner))]);
            assert.equal(new Set(created.map(row => row.id)).size, 1);
        });

        test('a finished order no longer blocks the next one', async () => {
            const owner = user();
            const first = await store.createPayment(order(owner));
            await store.updatePayment(first.id, 'canceled');
            const second = await store.createPayment(order(owner));
            assert.notEqual(second.id, first.id);
        });

        test('the shop may change only while every unfinished order belongs to the new shop', async () => {
            await clearUnfinished();
            assert.equal(await store.canSetPaymentShop('shop-a', 'shop-a'), true);
            assert.equal(await store.canSetPaymentShop('shop-a', 'shop-b'), true);
            const created = await store.createPayment(order(user()));
            assert.equal(await store.canSetPaymentShop('shop-a', 'shop-a'), true);
            assert.equal(await store.canSetPaymentShop('shop-a', 'shop-b'), false);
            await store.updatePayment(created.id, 'canceled');
            assert.equal(await store.canSetPaymentShop('shop-a', 'shop-b'), true);
            assert.equal(await store.canSetPaymentShop('shop-a', ''), true);
        });

        test('assigning the first shop is refused while an order has no shop', async () => {
            await clearUnfinished();
            assert.equal(await store.canSetPaymentShop('', 'shop-b'), true);
            const legacy = await store.createPayment(order(user(), { shopId: null }));
            assert.equal(await store.hasUnfinishedPaymentsFromAnotherShop('shop-a'), true);
            assert.equal(await store.canSetPaymentShop('', 'shop-a'), false);
            await store.updatePayment(legacy.id, 'canceled');
            assert.equal(await store.canSetPaymentShop('', 'shop-a'), true);
        });

        test('settlement credits once, writes one ledger entry and keeps the balance in step', async () => {
            const owner = user();
            const created = await store.createPayment(order(owner));
            await store.attachPayment(created.id, `yk-${created.id}`, 'https://yoomoney.test/checkout');
            const paid = await store.updatePayment(created.id, 'succeeded');
            assert.equal(paid.status, 'succeeded');
            const again = await store.updatePayment(created.id, 'succeeded');
            assert.equal(again.status, 'succeeded');
            const summary = await store.summary(owner);
            assert.equal(summary.balance, '10.00000000');
            const entries = await store.history({ userId: owner });
            assert.equal(entries.length, 1);
            assert.equal(entries[0].actor, 'yookassa');
        });

        test('a canceled order does not touch the balance', async () => {
            const owner = user();
            const created = await store.createPayment(order(owner));
            await store.updatePayment(created.id, 'canceled');
            assert.equal((await store.summary(owner)).balance, '0.00000000');
            assert.equal((await store.history({ userId: owner })).length, 0);
        });

        test('unfinished orders become due for reconciliation and record when they were checked', async () => {
            const owner = user();
            const created = await store.createPayment(order(owner));
            assert.equal(created.checked_at, null);
            assert.ok((await store.duePayments()).some(row => row.id === created.id));
            await store.touchPayment(created.id);
            assert.notEqual((await store.getPayment(created.id)).checked_at, null);
            await store.updatePayment(created.id, 'canceled');
            assert.ok(!(await store.duePayments()).some(row => row.id === created.id));
        });

        test('concurrent settlement of one order credits it once', async () => {
            const owner = user();
            const created = await store.createPayment(order(owner));
            await store.attachPayment(created.id, `yk-${created.id}`, 'https://yoomoney.test/checkout');
            await Promise.all(Array.from({ length: 6 }, () => store.updatePayment(created.id, 'succeeded')));
            assert.equal((await store.summary(owner)).balance, '10.00000000');
            assert.equal((await store.history({ userId: owner })).length, 1);
        });
    });

    describe('payment service over PostgreSQL', () => {
        const provider = new Map();
        const remote = url => ({ ok: true, json: async () => provider.get(decodeURIComponent(url.split('/').pop())) });
        const fetchImpl = async (url, options) => {
            if (options.method === 'POST') {
                const body = JSON.parse(options.body);
                const key = options.headers['Idempotence-Key'];
                provider.set(key, { id: key, status: 'pending', paid: false, amount: body.amount, metadata: body.metadata,
                    confirmation: { confirmation_url: 'https://yoomoney.test/checkout' } });
                return { ok: true, json: async () => provider.get(key) };
            }
            return remote(url);
        };
        const settings = { provider: 'yookassa', shopId: 'shop-a', enabled: true,
            receipt: { vatCode: 1, paymentSubject: 'service', paymentMode: 'full_prepayment' } };
        const payments = createYooKassa({ store, settings: () => settings, secretKey: 'secret', publicUrl: 'https://example.test',
            rate: () => 85, fetchImpl });

        test('a created order is recorded with the shop before the confirmation URL is returned', async () => {
            const owner = user();
            const created = await payments.create(owner, '10', '850.00', randomUUID(), 'receipt@example.test');
            assert.equal(created.status, 'pending');
            assert.equal(created.confirmationUrl, 'https://yoomoney.test/checkout');
            const stored = await store.getPayment(created.id);
            assert.equal(stored.shop_id, 'shop-a');
            assert.equal(stored.amount_rub, '850.00');
            assert.equal(stored.receipt.customer.email, 'receipt@example.test');
            assert.equal(stored.receipt.items[0].amount.value, '850.00');
            assert.equal(stored.receipt.items[0].vat_code, 1);
        });

        test('a lost response retries the persisted receipt unchanged after settings change', async () => {
            const owner = user();
            const id = randomUUID();
            const requests = [];
            let fail = true;
            const retryPayments = createYooKassa({ store, settings: () => settings, secretKey: 'secret',
                publicUrl: 'https://example.test', rate: () => 85, fetchImpl: async (url, options) => {
                    if (options.method === 'POST') {
                        requests.push({ id: options.headers['Idempotence-Key'], body: JSON.parse(options.body) });
                        if (fail) throw new Error('Lost response');
                    }
                    return fetchImpl(url, options);
                } });
            try {
                await assert.rejects(retryPayments.create(owner, '10', '850.00', id, 'receipt@example.test'), /Lost response/);
                const stored = await store.getPayment(id);
                assert.equal(stored.status, 'creating');
                assert.equal(stored.receipt.customer.email, 'receipt@example.test');
                settings.receipt = { vatCode: 11, paymentSubject: 'payment', paymentMode: 'full_payment' };
                fail = false;
                const created = await retryPayments.create(owner, '10', '850.00', id, 'different@example.test');
                assert.equal(created.status, 'pending');
                assert.deepEqual(requests[1], requests[0]);
                assert.equal(requests[1].body.receipt.items[0].vat_code, 1);
                assert.equal(requests[1].body.receipt.customer.email, 'receipt@example.test');
                assert.ok(!JSON.stringify(await retryPayments.history(owner)).includes('receipt@example.test'));
                await store.updatePayment(id, 'canceled');
            } finally {
                settings.receipt = { vatCode: 1, paymentSubject: 'service', paymentMode: 'full_prepayment' };
            }
        });

        test('a verified payment is credited exactly once through the service and its webhook', async () => {
            const owner = user();
            const created = await payments.create(owner, '10', '850.00', randomUUID(), 'receipt@example.test');
            const payment = provider.get(created.id);
            payment.status = 'succeeded';
            payment.paid = true;
            await Promise.all([payments.notification(created.id, created.id), payments.notification(created.id, created.id),
                payments.status(owner, created.id)]);
            assert.equal((await store.summary(owner)).balance, '10.00000000');
            assert.equal((await store.history({ userId: owner })).length, 1);
            assert.equal((await payments.status(owner, created.id)).status, 'succeeded');
        });

        test('a payment whose amount does not match the order is left for review', async () => {
            const owner = user();
            const created = await payments.create(owner, '10', '850.00', randomUUID(), 'receipt@example.test');
            const payment = provider.get(created.id);
            payment.status = 'succeeded';
            payment.paid = true;
            payment.amount = { value: '1.00', currency: 'RUB' };
            assert.equal((await payments.status(owner, created.id)).status, 'review');
            assert.equal((await store.summary(owner)).balance, '0.00000000');
        });

        test('reconciliation credits an order that was paid without any notification', async () => {
            const owner = user();
            const created = await payments.create(owner, '20', '1700.00', randomUUID(), 'receipt@example.test');
            const payment = provider.get(created.id);
            payment.status = 'succeeded';
            payment.paid = true;
            settings.enabled = false;
            try {
                await payments.reconcile();
                assert.equal((await store.summary(owner)).balance, '20.00000000');
            } finally {
                settings.enabled = true;
            }
        });
    });
}
