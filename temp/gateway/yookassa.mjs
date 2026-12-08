// SPDX-License-Identifier: UNLICENSED
import { toUnits } from './billing.mjs';

const USER_RE = /^[A-Za-z0-9._@-]{1,64}$/;
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const SCALE = 100_000_000n;

export function quotePayment(amountUsd, rate) {
    const text = String(amountUsd ?? '');
    if (!/^(?:\d{1,3})(?:\.\d{1,2})?$/.test(text)) throw new Error('Enter an amount from $1 to $500 with at most two decimal places.');
    const usd = toUnits(text);
    if (usd < SCALE || usd > 500n * SCALE) throw new Error('Enter an amount from $1 to $500.');
    const rateText = Number(rate).toFixed(8);
    const units = toUnits(rateText);
    if (units <= 0n || units > 1000000n * SCALE) throw new Error('The payment exchange rate is invalid.');
    const kopecks = (usd * units * 100n + SCALE * SCALE / 2n) / (SCALE * SCALE);
    if (kopecks < 100n || kopecks > 100000000n) throw new Error('The amount in RUB is outside the allowed payment range.');
    return { amountUsd: (usd / SCALE).toString() + '.' + ((usd % SCALE) / 1000000n).toString().padStart(2, '0'),
        amountRub: (kopecks / 100n).toString() + '.' + (kopecks % 100n).toString().padStart(2, '0'), rate: rateText };
}

export function createYooKassa({ store, settings, secretKey, publicUrl, rate, fetchImpl = fetch, apiUrl = 'https://api.yookassa.ru/v3', now = Date.now }) {
    let pending = Promise.resolve();
    const synchronized = async work => {
        const previous = pending;
        let release;
        pending = new Promise(resolve => { release = resolve; });
        await previous;
        try { return await work(); } finally { release(); }
    };
    const configured = () => Boolean(store?.createPayment && settings().provider === 'yookassa' && settings().shopId && secretKey && publicUrl);
    const available = () => { if (!configured()) throw new Error('Payments are temporarily unavailable.'); };
    const canCreate = () => { available(); if (!settings().enabled) throw new Error('Payments are temporarily unavailable.'); };
    const base = publicUrl ? new URL(publicUrl) : null;
    if (base && (base.protocol !== 'https:' || base.username || base.password)) throw new Error('MEDOED_PUBLIC_URL must be an HTTPS URL without credentials.');
    const api = async (method, path, shopId, body, key) => {
        const response = await fetchImpl(`${apiUrl}${path}`, {
            method, redirect: 'error', signal: AbortSignal.timeout(15000),
            headers: { authorization: `Basic ${Buffer.from(`${shopId}:${secretKey}`).toString('base64')}`,
                ...(body ? { 'content-type': 'application/json', 'Idempotence-Key': key } : {}) },
            body: body ? JSON.stringify(body) : undefined
        });
        if (!response.ok) throw new Error('YooKassa is unavailable or rejected the request.');
        return response.json();
    };
    const publicOrder = order => order ? { id: order.id, status: order.status, amountUsd: order.amount_usd,
        amountRub: order.amount_rub, rate: order.usd_rate, confirmationUrl: order.confirmation_url } : null;
    const attach = async order => {
        if (!order.shop_id || order.shop_id !== settings().shopId) throw new Error('Payment requires manual review.');
        if (order.provider_id) return order;
        if (now() - new Date(order.created_at).getTime() > 23 * 60 * 60 * 1000 || !order.receipt) return store.updatePayment(order.id, 'review');
        const payment = await api('POST', '/payments', order.shop_id, {
            amount: { value: order.amount_rub, currency: 'RUB' }, capture: true,
            confirmation: { type: 'redirect', return_url: order.return_url },
            description: `Medoed balance top-up ${order.id}`, metadata: { orderId: order.id }, receipt: order.receipt
        }, order.id);
        if (!ID_RE.test(String(payment.id ?? ''))) throw new Error('YooKassa returned an invalid payment ID.');
        let confirmationUrl = null;
        if (payment.confirmation?.confirmation_url) {
            let url;
            try { url = new URL(payment.confirmation.confirmation_url); } catch { throw new Error('YooKassa returned an invalid confirmation URL.'); }
            if (url.protocol !== 'https:' || url.username || url.password) throw new Error('YooKassa returned an invalid confirmation URL.');
            confirmationUrl = url.href;
        } else if (!['succeeded', 'canceled'].includes(payment.status)) {
            throw new Error('YooKassa returned no confirmation URL.');
        }
        return store.attachPayment(order.id, payment.id, confirmationUrl);
    };
    const verify = async order => {
        if (!order || !['creating', 'pending'].includes(order.status)) return order;
        order = await attach(order);
        if (!order || !['creating', 'pending'].includes(order.status)) return order;
        const payment = await api('GET', `/payments/${encodeURIComponent(order.provider_id)}`, order.shop_id);
        if (payment.id !== order.provider_id || payment.metadata?.orderId !== order.id || payment.amount?.currency !== 'RUB'
            || !/^\d+(?:\.\d{1,2})?$/.test(String(payment.amount?.value ?? ''))
            || toUnits(payment.amount.value) !== toUnits(order.amount_rub)) {
            return store.updatePayment(order.id, 'review');
        }
        if (payment.status === 'succeeded' && payment.paid === true) return store.updatePayment(order.id, 'succeeded');
        if (payment.status === 'canceled') return store.updatePayment(order.id, 'canceled');
        await store.touchPayment(order.id);
        return order;
    };
    return {
        synchronized,
        quote(amountUsd) { canCreate(); return quotePayment(amountUsd, rate()); },
        async history(userId) {
            if (typeof userId !== 'string' || !USER_RE.test(userId)) throw new Error('Invalid user.');
            if (!store?.paymentHistory) throw new Error('Payment history is temporarily unavailable.');
            const orders = await store.paymentHistory(userId);
            return orders.map(order => ({ id: order.id, status: order.status, amountUsd: order.amount_usd,
                amountRub: order.amount_rub, createdAt: order.created_at,
                confirmationUrl: order.status === 'pending' ? order.confirmation_url : null }));
        },
        async create(userId, amountUsd, expectedRub, id, email) {
            available();
            if (!USER_RE.test(String(userId))) throw new Error('Invalid user.');
            if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) throw new Error('Invalid payment key.');
            const order = await synchronized(async () => {
                const previous = await store.getPayment(id);
                if (previous) {
                    if (previous.user_id !== userId) throw new Error('Invalid payment key.');
                    return previous;
                }
                const existing = await store.activePayment(userId);
                if (existing) return existing;
                canCreate();
                if (await store.hasUnfinishedPaymentsFromAnotherShop(settings().shopId)) throw new Error('Payment requires manual review.');
                const receiptSettings = settings().receipt;
                if (!Number.isInteger(receiptSettings?.vatCode) || receiptSettings.vatCode < 1 || receiptSettings.vatCode > 12
                    || !['service', 'payment', 'another'].includes(receiptSettings.paymentSubject)
                    || !['full_payment', 'full_prepayment'].includes(receiptSettings.paymentMode)) {
                    throw new Error('Receipt settings are not configured. Please contact support.');
                }
                const receiptEmail = typeof email === 'string' ? email.trim() : '';
                if (receiptEmail.length > 254 || !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,63}$/.test(receiptEmail)
                    || receiptEmail.includes('..')) throw new Error('Enter a valid email address for the receipt.');
                const quote = quotePayment(amountUsd, rate());
                if (quote.amountRub !== expectedRub) throw new Error('The exchange rate changed. Please review the new amount.');
                const returnUrl = new URL('/finance', base);
                returnUrl.searchParams.set('payment', id);
                const receipt = { customer: { email: receiptEmail }, items: [{ description: 'Medoed AI balance top-up', quantity: '1.00',
                    amount: { value: quote.amountRub, currency: 'RUB' }, vat_code: receiptSettings.vatCode,
                    payment_subject: receiptSettings.paymentSubject, payment_mode: receiptSettings.paymentMode }] };
                return store.createPayment({ id, userId, ...quote, shopId: settings().shopId, returnUrl: returnUrl.href, receipt });
            });
            return publicOrder(await verify(order));
        },
        async status(userId, id) {
            available();
            if (!USER_RE.test(String(userId))) throw new Error('Invalid user.');
            const order = id && ID_RE.test(String(id)) ? await store.getPayment(id) : await store.activePayment(userId);
            if (!order || order.user_id !== userId) return null;
            return publicOrder(await verify(order));
        },
        async notification(providerId, orderId) {
            available();
            if (!ID_RE.test(String(providerId ?? ''))) throw new Error('Invalid payment ID.');
            let order = await store.getPaymentByProvider(providerId);
            if (!order && ID_RE.test(String(orderId ?? ''))) {
                const candidate = await store.getPayment(orderId);
                if (candidate && !candidate.provider_id) order = await attach(candidate);
            }
            if (!order || order.provider_id !== providerId) return;
            await verify(order);
        },
        async reconcile() {
            if (!configured()) return;
            for (const order of await store.duePayments()) {
                try { await store.touchPayment(order.id); await verify(order); }
                catch { /* Retry on the next reconciliation pass. */ }
            }
        }
    };
}
