// SPDX-License-Identifier: UNLICENSED
/**
 * Prepaid balance of a user and the usage ledger.
 *
 * Money rules (see PRODUCT.md): amounts are exact decimals (8 places, never
 * floats in storage), the server computes every number, and a call that reached
 * the provider is charged whatever its outcome (completed, failed, cancelled,
 * disconnected), because the provider bills it either way.
 *
 * Two stores implement the same contract: `ledger-pg.mjs` (PostgreSQL, the
 * source of truth) and `createMemoryStore()` below (tests only).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { computeUsageCost } from './upstream.mjs';

/** Output budget assumed for a reservation when the client sets no `max_tokens`. */
export const DEFAULT_MAX_OUTPUT_TOKENS = 4096;
/** A reservation that was never released (crash) stops counting after this long. */
export const RESERVATION_TTL_MS = 10 * 60 * 1000;

const SCALE = 100_000_000n;

export const ATTEMPT_STATUSES = ['completed', 'failed', 'cancelled', 'disconnected'];

/** Decimal string with 8 places -> BigInt units. */
export function toUnits(value) {
    const text = typeof value === 'string' ? value.trim() : String(value);
    if (/^-?\d+(\.\d+)?$/.test(text)) {
        const negative = text.startsWith('-');
        const [whole, frac = ''] = text.replace('-', '').split('.');
        const units = BigInt(whole) * SCALE + BigInt((frac + '00000000').slice(0, 8));
        return negative ? -units : units;
    }
    const number = Number(value);
    if (!Number.isFinite(number)) {
        throw new TypeError('not a finite amount');
    }
    return BigInt(Math.round(number * 1e8));
}

/** BigInt units -> decimal string with 8 places. */
export function fromUnits(units) {
    const negative = units < 0n;
    const abs = negative ? -units : units;
    const text = `${abs / SCALE}.${(abs % SCALE).toString().padStart(8, '0')}`;
    return negative ? `-${text}` : text;
}

/** Decimal string with 8 places for a JS number (cost computed by the gateway). */
export function usdString(value) {
    return fromUnits(toUnits(Number.isFinite(value) && value > 0 ? value : 0));
}

/** Signature the Medoed backend adds so the gateway can trust `x-medoed-user`. */
export function signUser(key, userId) {
    return createHmac('sha256', key).update(`medoed-user:${userId}`).digest('hex');
}

export function verifyUser(key, userId, signature) {
    if (!key || !userId || !signature) {
        return false;
    }
    const expected = Buffer.from(signUser(key, userId));
    const actual = Buffer.from(String(signature));
    return expected.length === actual.length && timingSafeEqual(expected, actual);
}

const estimateTokens = text => Math.max(1, Math.ceil(String(text ?? '').length / 4));

/** Worst-case price (USD) of one call, held on the account while the call runs. */
export function estimateReserveUsd(route, body, billingConfig) {
    const prompt = estimateTokens(JSON.stringify({ messages: body.messages ?? [], tools: body.tools ?? [] }));
    const requested = Number(body.max_tokens ?? body.max_completion_tokens);
    const output = Number.isFinite(requested) && requested > 0 ? requested : DEFAULT_MAX_OUTPUT_TOKENS;
    return computeUsageCost(route, { prompt_tokens: prompt, completion_tokens: output }, billingConfig).usd;
}

function textOf(message) {
    const content = message?.content;
    if (typeof content === 'string') {
        return content;
    }
    return Array.isArray(content) ? content.map(part => (typeof part?.text === 'string' ? part.text : '')).join('\n') : '';
}

/** `user` field the IDE sends: `medoed:<chat session id>:<request id>`. Anything else is not ours. */
const CHAT_TURN_TAG = /^medoed:[A-Za-z0-9._:-]{3,200}$/;
export const isChatTurnTag = value => typeof value === 'string' && CHAT_TURN_TAG.test(value);

/**
 * One chat answer = a run of model rounds (tool calls in between) that all share
 * the same last user message. The id is derived from that message, so every round
 * and every retry of the answer lands in the same turn without any client help.
 */
const MAX_TOOL_NAME = 80;

/** Character length of a tool result. Only the text is measured; the text itself is not kept. */
function contentChars(content) {
    if (typeof content === 'string') {
        return content.length;
    }
    if (!Array.isArray(content)) {
        return 0;
    }
    return content.reduce((sum, part) => sum + (typeof part?.text === 'string' ? part.text.length : 0), 0);
}

function toolName(raw) {
    const name = typeof raw === 'string' ? raw.replace(/[\u0000-\u001f]/g, '').trim() : '';
    return (name || 'unknown').slice(0, MAX_TOOL_NAME);
}

/**
 * Tools already answered inside one chat request.
 *
 * Each row is the snapshot of that request, not a delta: the last attempt of a turn holds the
 * whole exchange. Summing rows across attempts would count the same read many times.
 * Pending tool calls without a result are skipped; the next request carries the result.
 */
export function toolSnapshot(messages) {
    const pending = [];
    const byName = new Map();
    for (const message of Array.isArray(messages) ? messages : []) {
        if (message?.role === 'assistant' && Array.isArray(message.tool_calls)) {
            for (const call of message.tool_calls) {
                pending.push({ id: typeof call?.id === 'string' ? call.id : '', name: toolName(call?.function?.name) });
            }
        } else if (message?.role === 'tool') {
            const id = typeof message.tool_call_id === 'string' ? message.tool_call_id : '';
            const index = id ? pending.findIndex(item => item.id === id) : 0;
            const matched = index >= 0 ? pending.splice(index, 1)[0] : undefined;
            const name = matched?.name ?? 'unknown';
            const row = byName.get(name) ?? { name, calls: 0, resultChars: 0 };
            row.calls += 1;
            row.resultChars += contentChars(message.content);
            byName.set(name, row);
        }
    }
    return [...byName.values()];
}

export function deriveTurnId(userId, messages, chatTurn) {
    // The IDE names the exchange itself (session id + request id): two chats that open with the same
    // text then stay apart. Without it the id falls back to the text of the last user message.
    if (isChatTurnTag(chatTurn)) {
        return createHmac('sha256', 'medoed-turn')
            .update(`${userId}\0chat\0${chatTurn}`)
            .digest('hex')
            .slice(0, 32);
    }
    const users = (Array.isArray(messages) ? messages : []).filter(message => message?.role === 'user');
    return createHmac('sha256', 'medoed-turn')
        .update(`${userId}\0${users.length}\0${textOf(users.at(-1))}`)
        .digest('hex')
        .slice(0, 32);
}

/** Facade the HTTP layer talks to. */
export function createBilling({ store, minBalanceUsd = 0 }) {
    const minUnits = toUnits(minBalanceUsd);
    return {
        store,
        minBalanceUsd: fromUnits(minUnits),
        reserve: (userId, amountUsd) => store.reserve({
            userId,
            amountUnits: toUnits(usdString(amountUsd)),
            minUnits,
            ttlMs: RESERVATION_TTL_MS
        }),
        release: reservationId => store.release(reservationId),
        reserveFree: args => store.reserveFree(args),
        settle: record => store.settle(record),
        topUp: args => store.topUp({ ...args, amountUnits: toUnits(args.amountUsd) }),
        async summary(userId) {
            return decorate(await store.summary(userId), minUnits);
        },
        async listAccounts() {
            return (await store.listAccounts()).map(account => decorate(account, minUnits));
        },
        history: args => store.history(args),
        close: () => store.close?.()
    };
}

function decorate(summary, minUnits) {
    const available = toUnits(summary.balance) - toUnits(summary.reserved);
    return {
        ...summary,
        available: fromUnits(available),
        blocked: summary.status !== 'active' || available <= minUnits
    };
}

/** In-memory store with the same contract as the PostgreSQL one; used by tests. */
export function createMemoryStore(now = () => Date.now()) {
    const accounts = new Map();
    const attempts = new Map();
    const reservations = new Map();
    const freeWindows = new Map();
    const ledger = [];
    let counter = 0;

    const account = userId => {
        if (!accounts.has(userId)) {
            accounts.set(userId, { userId, balance: 0n, status: 'active', createdAt: new Date(now()).toISOString() });
        }
        return accounts.get(userId);
    };
    const reservedOf = userId => {
        let sum = 0n;
        for (const [id, item] of reservations) {
            if (item.expiresAt < now()) {
                reservations.delete(id);
            } else if (item.userId === userId) {
                sum += item.amount;
            }
        }
        return sum;
    };
    const view = (acc, withTurns = false) => {
        const mine = [...attempts.values()].filter(a => a.userId === acc.userId);
        const byModel = new Map();
        for (const a of mine) {
            const row = byModel.get(a.model) ?? { model: a.model, attempts: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0n };
            row.attempts += 1;
            row.promptTokens += a.promptTokens;
            row.completionTokens += a.completionTokens;
            row.cachedTokens += a.cachedTokens;
            row.cost += a.cost;
            byModel.set(a.model, row);
        }
        return {
            userId: acc.userId,
            status: acc.status,
            balance: fromUnits(acc.balance),
            reserved: fromUnits(reservedOf(acc.userId)),
            spent: fromUnits(mine.reduce((s, a) => s + a.cost, 0n)),
            byModel: [...byModel.values()].map(row => ({ ...row, cost: fromUnits(row.cost) })).sort((a, b) => Number(b.cost) - Number(a.cost)),
            recent: ledger.filter(e => e.userId === acc.userId).slice(-20).reverse()
                .map(e => ({ kind: e.kind, amount: fromUnits(e.amount), balanceAfter: fromUnits(e.balanceAfter), note: e.note, at: e.at })),
            ...(withTurns ? { turns: turnsView(mine) } : {})
        };
    };
    const turnsView = mine => {
        const byTurn = new Map();
        for (const a of mine) {
            byTurn.set(a.turnId, [...(byTurn.get(a.turnId) ?? []), a]);
        }
        return [...byTurn.entries()].map(([turnId, list]) => ({
            turnId,
            at: list.reduce((m, a) => (a.at > m ? a.at : m), ''),
            attempts: list.length,
            promptTokens: list.reduce((s, a) => s + a.promptTokens, 0),
            completionTokens: list.reduce((s, a) => s + a.completionTokens, 0),
            cachedTokens: list.reduce((s, a) => s + a.cachedTokens, 0),
            cost: fromUnits(list.reduce((s, a) => s + a.cost, 0n)),
            calls: list.map(a => ({ at: a.at, model: a.model, role: a.role ?? '', status: a.status, promptTokens: a.promptTokens,
                completionTokens: a.completionTokens, cost: fromUnits(a.cost) }))
        })).sort((x, y) => (x.at < y.at ? 1 : -1)).slice(0, 30);
    };

    return {
        async reserve({ userId, amountUnits, minUnits, ttlMs }) {
            const acc = account(userId);
            const available = acc.balance - reservedOf(userId);
            if (acc.status !== 'active' || available <= minUnits) {
                return { ok: false, reason: acc.status !== 'active' ? 'suspended' : 'insufficient', balance: fromUnits(acc.balance), available: fromUnits(available) };
            }
            const id = `r${++counter}`;
            reservations.set(id, { userId, amount: amountUnits, expiresAt: now() + ttlMs });
            return { ok: true, reservationId: id };
        },
        async release(reservationId) {
            reservations.delete(reservationId);
        },
        async reserveFree({ userId, model, tokenLimit, resetHours, leaseMs }) {
            const acc = account(userId);
            if (acc.status !== 'active') {
                return { ok: false, reason: 'suspended' };
            }
            const key = JSON.stringify([userId, model]);
            let window = freeWindows.get(key);
            if (window?.leaseId && window.leaseExpiresAt <= now()) {
                window.used = Math.max(window.used, tokenLimit);
                window.leaseId = null;
            }
            if (window?.leaseId) {
                return { ok: false, reason: 'busy', retryAfter: Math.max(1, Math.ceil((window.leaseExpiresAt - now()) / 1000)) };
            }
            if (!window || now() >= window.startedAt + resetHours * 3600000) {
                window = { startedAt: now(), used: 0 };
                freeWindows.set(key, window);
            }
            if (window.used >= tokenLimit) {
                return { ok: false, reason: 'limit', retryAfter: Math.max(1, Math.ceil((window.startedAt + resetHours * 3600000 - now()) / 1000)) };
            }
            window.leaseId = `f${++counter}`;
            window.leaseExpiresAt = now() + leaseMs;
            return { ok: true, reservationId: window.leaseId, remaining: tokenLimit - window.used,
                retryAfter: Math.max(1, Math.ceil((window.startedAt + resetHours * 3600000 - now()) / 1000)) };
        },
        async settle(record) {
            const acc = account(record.userId);
            if (!attempts.has(record.attemptId)) {
                const cost = toUnits(record.costUsd);
                attempts.set(record.attemptId, {
                    userId: record.userId,
                    turnId: record.turnId,
                    model: record.model,
                    role: record.role ?? '',
                    at: new Date(now()).toISOString(),
                    status: record.status,
                    costSource: record.costSource,
                    promptTokens: record.promptTokens,
                    completionTokens: record.completionTokens,
                    cachedTokens: record.cachedTokens,
                    cost
                });
                acc.balance -= cost;
                if (cost > 0n) {
                    ledger.push({ id: ledger.length + 1, userId: record.userId, kind: 'usage', amount: -cost, balanceAfter: acc.balance, note: record.model, at: new Date(now()).toISOString() });
                }
            }
            if (record.reservationId) {
                reservations.delete(record.reservationId);
            }
            if (record.freeReservationId) {
                const window = freeWindows.get(JSON.stringify([record.userId, record.model]));
                if (window?.leaseId === record.freeReservationId) {
                    window.used += Math.max(0, record.promptTokens - record.cachedTokens) + record.completionTokens;
                    window.leaseId = null;
                }
            }
            },
            async topUp({ userId, amountUnits, note, actor, idemKey }) {
            const acc = account(userId);
            if (idemKey && ledger.some(e => e.idemKey === idemKey)) {
                return { ...view(acc), duplicate: true };
            }
            acc.balance += amountUnits;
            ledger.push({ id: ledger.length + 1, userId, kind: amountUnits >= 0n ? 'topup' : 'adjustment', amount: amountUnits, balanceAfter: acc.balance, note: note ?? '', actor: actor ?? '', idemKey, at: new Date(now()).toISOString() });
            return view(acc);
        },
        async history({ userId, actor, limit = 50, beforeId } = {}) {
            return ledger.filter(e => (e.kind === 'topup' || e.kind === 'adjustment') && (!userId || e.userId === userId)
                    && (!actor || e.actor === actor) && (!beforeId || e.id < beforeId))
                .reverse().slice(0, Math.min(Math.max(Number(limit) || 50, 1), 200))
                .map(e => ({ id: e.id, userId: e.userId, kind: e.kind, amount: fromUnits(e.amount), balanceAfter: fromUnits(e.balanceAfter), note: e.note, actor: e.actor, at: e.at }));
        },
        async summary(userId) {
            return view(account(userId), true);
        },
        async listAccounts() {
            return [...accounts.values()].map(acc => view(acc));
        },
        turns(userId) {
            const result = new Map();
            for (const a of attempts.values()) {
                if (a.userId === userId) {
                    result.set(a.turnId, (result.get(a.turnId) ?? 0n) + a.cost);
                }
            }
            return result;
        },
        attempts: () => [...attempts.values()]
    };
}
