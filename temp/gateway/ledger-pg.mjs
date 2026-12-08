// SPDX-License-Identifier: UNLICENSED
/**
 * PostgreSQL store of the billing ledger (source of truth for money).
 *
 * Amounts are `numeric(20,8)`; the gateway passes decimal strings and the
 * arithmetic happens in SQL, so no float ever touches a balance. Every change of
 * a balance runs in one transaction that first locks the account row.
 */
import pg from 'pg';
import { fromUnits } from './billing.mjs';
import { SUPPORT_SCHEMA, createSupportStore } from './support-pg.mjs';
import { BLOG_SCHEMA, createBlogStore } from './blog.mjs';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
    user_id    text PRIMARY KEY,
    balance    numeric(20,8) NOT NULL DEFAULT 0,
    status     text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS free_usage_windows (
    user_id text NOT NULL REFERENCES accounts(user_id),
    model text NOT NULL,
    started_at timestamptz NOT NULL DEFAULT now(),
    used_tokens bigint NOT NULL DEFAULT 0,
    lease_id text,
    lease_expires_at timestamptz,
    PRIMARY KEY (user_id, model)
);
CREATE TABLE IF NOT EXISTS usage_attempts (
    attempt_id        text PRIMARY KEY,
    turn_id           text NOT NULL,
    user_id           text NOT NULL REFERENCES accounts(user_id),
    model             text NOT NULL,
    provider          text NOT NULL DEFAULT '',
    role              text NOT NULL DEFAULT '',
    status            text NOT NULL CHECK (status IN ('completed','failed','cancelled','disconnected')),
    prompt_tokens     bigint NOT NULL DEFAULT 0,
    completion_tokens bigint NOT NULL DEFAULT 0,
    cached_tokens     bigint NOT NULL DEFAULT 0,
    cost_usd          numeric(20,8) NOT NULL DEFAULT 0,
    cost_source       text NOT NULL CHECK (cost_source IN ('provider','tariff','estimated','none')),
    usd_rate          numeric(20,8) NOT NULL DEFAULT 0,
    created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS usage_attempts_user_model ON usage_attempts (user_id, model);
CREATE INDEX IF NOT EXISTS usage_attempts_turn ON usage_attempts (turn_id);
CREATE TABLE IF NOT EXISTS turn_tool_stats (
    attempt_id   text NOT NULL REFERENCES usage_attempts(attempt_id),
    turn_id      text NOT NULL,
    tool_name    text NOT NULL,
    calls        integer NOT NULL,
    result_chars bigint NOT NULL,
    PRIMARY KEY (attempt_id, tool_name)
);
CREATE INDEX IF NOT EXISTS turn_tool_stats_turn ON turn_tool_stats (turn_id);
CREATE TABLE IF NOT EXISTS chat_turns (
    turn_id           text PRIMARY KEY,
    user_id           text NOT NULL REFERENCES accounts(user_id),
    attempts          integer NOT NULL DEFAULT 0,
    prompt_tokens     bigint NOT NULL DEFAULT 0,
    completion_tokens bigint NOT NULL DEFAULT 0,
    cached_tokens     bigint NOT NULL DEFAULT 0,
    cost_usd          numeric(20,8) NOT NULL DEFAULT 0,
    last_status       text NOT NULL,
    started_at        timestamptz NOT NULL DEFAULT now(),
    last_at           timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ledger_entries (
    id            bigserial PRIMARY KEY,
    user_id       text NOT NULL REFERENCES accounts(user_id),
    kind          text NOT NULL CHECK (kind IN ('topup','usage','adjustment')),
    amount        numeric(20,8) NOT NULL,
    balance_after numeric(20,8) NOT NULL,
    attempt_id    text UNIQUE REFERENCES usage_attempts(attempt_id),
    note          text NOT NULL DEFAULT '',
    actor         text NOT NULL DEFAULT '',
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ledger_entries_user ON ledger_entries (user_id, id DESC);
ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS idem_key text;
CREATE UNIQUE INDEX IF NOT EXISTS ledger_entries_idem ON ledger_entries (idem_key) WHERE idem_key IS NOT NULL;
CREATE OR REPLACE FUNCTION ledger_entries_immutable() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'ledger_entries is append-only: correct a mistake with a compensating entry';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS ledger_entries_no_change ON ledger_entries;
CREATE TRIGGER ledger_entries_no_change BEFORE UPDATE OR DELETE ON ledger_entries
    FOR EACH ROW EXECUTE FUNCTION ledger_entries_immutable();
DROP TRIGGER IF EXISTS ledger_entries_no_truncate ON ledger_entries;
CREATE TRIGGER ledger_entries_no_truncate BEFORE TRUNCATE ON ledger_entries
    FOR EACH STATEMENT EXECUTE FUNCTION ledger_entries_immutable();
CREATE TABLE IF NOT EXISTS reservations (
    id         text PRIMARY KEY,
    user_id    text NOT NULL REFERENCES accounts(user_id),
    amount     numeric(20,8) NOT NULL,
    expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS reservations_user ON reservations (user_id);
CREATE TABLE IF NOT EXISTS payment_orders (
    id text PRIMARY KEY,
    user_id text NOT NULL REFERENCES accounts(user_id),
    amount_usd numeric(20,8) NOT NULL,
    amount_rub numeric(20,2) NOT NULL,
    usd_rate numeric(20,8) NOT NULL,
    return_url text NOT NULL,
    shop_id text,
    provider_id text UNIQUE,
    confirmation_url text,
    status text NOT NULL CHECK (status IN ('creating','pending','succeeded','canceled','review')),
    created_at timestamptz NOT NULL DEFAULT now(),
    checked_at timestamptz
);
ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS shop_id text;
ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS receipt jsonb;
CREATE UNIQUE INDEX IF NOT EXISTS payment_orders_active_user ON payment_orders (user_id)
    WHERE status IN ('creating','pending','review');
CREATE INDEX IF NOT EXISTS payment_orders_reconcile ON payment_orders (checked_at NULLS FIRST)
    WHERE status IN ('creating','pending');
`;

export async function createPgStore(options) {
    const pool = new pg.Pool({ max: 8, connectionTimeoutMillis: 5000, ...options });
    await pool.query('SELECT pg_advisory_lock(727001)');
    try {
        await pool.query(SCHEMA);
        await pool.query(SUPPORT_SCHEMA);
        await pool.query(BLOG_SCHEMA);
    } finally {
        await pool.query('SELECT pg_advisory_unlock(727001)').catch(() => {});
    }
    return createStore(pool);
}

/** Store over an already prepared pool (tests pass their own). */
export function createStore(pool) {
    const tx = async work => {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const result = await work(client);
            await client.query('COMMIT');
            return result;
        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            throw error;
        } finally {
            client.release();
        }
    };
    const lockAccount = async (client, userId) => {
        await client.query('INSERT INTO accounts (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId]);
        const { rows } = await client.query('SELECT balance, status FROM accounts WHERE user_id = $1 FOR UPDATE', [userId]);
        return rows[0];
    };
    const fixed = value => String(value).replace(/^(-?\d+)(?:\.(\d+))?$/, (_m, whole, frac = '') => `${whole}.${(frac + '00000000').slice(0, 8)}`);

    async function summaryOf(client, userId, withTurns = false) {
        const account = (await client.query('SELECT balance, status FROM accounts WHERE user_id = $1', [userId])).rows[0]
            ?? { balance: '0', status: 'active' };
        const reserved = (await client.query(
            'SELECT COALESCE(SUM(amount), 0) AS sum FROM reservations WHERE user_id = $1 AND expires_at > now()', [userId])).rows[0].sum;
        const spent = (await client.query('SELECT COALESCE(SUM(cost_usd), 0) AS sum FROM usage_attempts WHERE user_id = $1', [userId])).rows[0].sum;
        const byModel = (await client.query(
            `SELECT model, count(*)::int AS attempts, sum(prompt_tokens)::bigint AS prompt, sum(completion_tokens)::bigint AS completion,
                    sum(cached_tokens)::bigint AS cached, sum(cost_usd) AS cost
               FROM usage_attempts WHERE user_id = $1 GROUP BY model ORDER BY sum(cost_usd) DESC`, [userId])).rows;
        const recent = (await client.query(
            `SELECT kind, amount, balance_after, note, created_at FROM ledger_entries WHERE user_id = $1 ORDER BY id DESC LIMIT 20`, [userId])).rows;
        const turns = withTurns ? await turnsOf(client, userId) : undefined;
        return {
            userId,
            status: account.status,
            balance: fixed(account.balance),
            reserved: fixed(reserved),
            spent: fixed(spent),
            byModel: byModel.map(row => ({
                model: row.model,
                attempts: row.attempts,
                promptTokens: Number(row.prompt),
                completionTokens: Number(row.completion),
                cachedTokens: Number(row.cached),
                cost: fixed(row.cost)
            })),
            recent: recent.map(row => ({
                kind: row.kind,
                amount: fixed(row.amount),
                balanceAfter: fixed(row.balance_after),
                note: row.note,
                at: row.created_at.toISOString()
            })),
            ...(turns ? { turns } : {})
        };
    }

    /** One row per answer (turn_id): the same sum the chat shows under the reply, with its provider calls inside. */
    async function turnsOf(client, userId) {
        const rows = (await client.query(
            `SELECT turn_id, min(created_at) AS started, max(created_at) AS last, count(*)::int AS attempts,
                    sum(prompt_tokens)::bigint AS prompt, sum(completion_tokens)::bigint AS completion,
                    sum(cached_tokens)::bigint AS cached, sum(cost_usd) AS cost
               FROM usage_attempts WHERE user_id = $1 GROUP BY turn_id ORDER BY max(created_at) DESC LIMIT 30`, [userId])).rows;
        if (rows.length === 0) {
            return [];
        }
        const calls = (await client.query(
            `SELECT turn_id, model, role, status, prompt_tokens, completion_tokens, cost_usd, created_at
               FROM usage_attempts WHERE user_id = $1 AND turn_id = ANY($2) ORDER BY created_at, attempt_id`,
            [userId, rows.map(r => r.turn_id)])).rows;
        return rows.map(row => ({
            turnId: row.turn_id,
            at: row.last.toISOString(),
            attempts: row.attempts,
            promptTokens: Number(row.prompt),
            completionTokens: Number(row.completion),
            cachedTokens: Number(row.cached),
            cost: fixed(row.cost),
            calls: calls.filter(c => c.turn_id === row.turn_id).map(c => ({
                at: c.created_at.toISOString(),
                model: c.model,
                role: c.role,
                status: c.status,
                promptTokens: Number(c.prompt_tokens),
                completionTokens: Number(c.completion_tokens),
                cost: fixed(c.cost_usd)
            }))
        }));
    }

    return {
        pool,
        support: createSupportStore(pool),
        blog: createBlogStore(pool),

        async reserve({ userId, amountUnits, minUnits, ttlMs }) {
            return tx(async client => {
                const account = await lockAccount(client, userId);
                await client.query('DELETE FROM reservations WHERE user_id = $1 AND expires_at <= now()', [userId]);
                const reserved = (await client.query('SELECT COALESCE(SUM(amount), 0) AS sum FROM reservations WHERE user_id = $1', [userId])).rows[0].sum;
                const { rows } = await client.query('SELECT ($1::numeric - $2::numeric) AS available', [account.balance, reserved]);
                const available = rows[0].available;
                const allowed = account.status === 'active'
                    && (await client.query('SELECT $1::numeric > $2::numeric AS ok', [available, fromUnits(minUnits)])).rows[0].ok;
                if (!allowed) {
                    return { ok: false, reason: account.status === 'active' ? 'insufficient' : 'suspended', balance: fixed(account.balance), available: fixed(available) };
                }
                const id = `r_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
                await client.query(
                    `INSERT INTO reservations (id, user_id, amount, expires_at) VALUES ($1, $2, $3, now() + ($4 || ' milliseconds')::interval)`,
                    [id, userId, fromUnits(amountUnits), String(ttlMs)]);
                return { ok: true, reservationId: id };
            });
        },

        async release(reservationId) {
            await pool.query('DELETE FROM reservations WHERE id = $1', [reservationId]);
        },

        async reserveFree({ userId, model, tokenLimit, resetHours, leaseMs }) {
            return tx(async client => {
                const account = await lockAccount(client, userId);
                if (account.status !== 'active') {
                    return { ok: false, reason: 'suspended' };
                }
                await client.query(
                    `INSERT INTO free_usage_windows (user_id, model) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [userId, model]);
                await client.query(
                    `UPDATE free_usage_windows SET used_tokens = GREATEST(used_tokens, $3), lease_id = NULL, lease_expires_at = NULL
                     WHERE user_id = $1 AND model = $2 AND lease_id IS NOT NULL AND lease_expires_at <= now()`,
                    [userId, model, tokenLimit]);
                const current = (await client.query(
                    `SELECT lease_id, GREATEST(1, CEIL(EXTRACT(EPOCH FROM (lease_expires_at - now())))) AS retry_after
                     FROM free_usage_windows WHERE user_id = $1 AND model = $2`, [userId, model])).rows[0];
                if (current.lease_id) {
                    return { ok: false, reason: 'busy', retryAfter: Number(current.retry_after) };
                }
                await client.query(
                    `UPDATE free_usage_windows SET started_at = now(), used_tokens = 0
                     WHERE user_id = $1 AND model = $2 AND started_at + ($3::double precision * interval '1 hour') <= now()`,
                    [userId, model, resetHours]);
                const window = (await client.query(
                    `SELECT used_tokens, GREATEST(1, CEIL(EXTRACT(EPOCH FROM (started_at + ($3::double precision * interval '1 hour') - now())))) AS retry_after
                     FROM free_usage_windows WHERE user_id = $1 AND model = $2`, [userId, model, resetHours])).rows[0];
                if (Number(window.used_tokens) >= tokenLimit) {
                    return { ok: false, reason: 'limit', retryAfter: Number(window.retry_after) };
                }
                const reservationId = `f_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
                await client.query(
                    `UPDATE free_usage_windows SET lease_id = $3, lease_expires_at = now() + ($4::double precision * interval '1 millisecond')
                     WHERE user_id = $1 AND model = $2`, [userId, model, reservationId, leaseMs]);
                return { ok: true, reservationId, remaining: tokenLimit - Number(window.used_tokens), retryAfter: Number(window.retry_after) };
            });
        },

        async settle(record) {
            await tx(async client => {
                await lockAccount(client, record.userId);
                const inserted = await client.query(
                    `INSERT INTO usage_attempts (attempt_id, turn_id, user_id, model, provider, role, status, prompt_tokens, completion_tokens,
                                                 cached_tokens, cost_usd, cost_source, usd_rate)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT (attempt_id) DO NOTHING RETURNING attempt_id`,
                    [record.attemptId, record.turnId, record.userId, record.model, record.provider ?? '', record.role ?? '', record.status,
                        record.promptTokens, record.completionTokens, record.cachedTokens, record.costUsd, record.costSource, record.usdRate ?? 0]);
                if (inserted.rowCount === 1) {
                    const { rows } = await client.query(
                        'UPDATE accounts SET balance = balance - $2::numeric WHERE user_id = $1 RETURNING balance', [record.userId, record.costUsd]);
                    if (Number(record.costUsd) > 0) {
                        await client.query(
                            `INSERT INTO ledger_entries (user_id, kind, amount, balance_after, attempt_id, note)
                             VALUES ($1, 'usage', -$2::numeric, $3, $4, $5)`,
                            [record.userId, record.costUsd, rows[0].balance, record.attemptId, record.model]);
                    }
                    for (const tool of Array.isArray(record.tools) ? record.tools : []) {
                        if (!tool || typeof tool.name !== 'string' || !Number.isInteger(tool.calls) || tool.calls < 1) {
                            continue;
                        }
                        await client.query(
                            `INSERT INTO turn_tool_stats (attempt_id, turn_id, tool_name, calls, result_chars)
                             VALUES ($1,$2,$3,$4,$5) ON CONFLICT (attempt_id, tool_name) DO NOTHING`,
                            [record.attemptId, record.turnId, tool.name.slice(0, 80), tool.calls, Math.max(0, Number(tool.resultChars) || 0)]);
                    }
                    await client.query(
                        `INSERT INTO chat_turns (turn_id, user_id, attempts, prompt_tokens, completion_tokens, cached_tokens, cost_usd, last_status)
                         VALUES ($1,$2,1,$3,$4,$5,$6,$7)
                         ON CONFLICT (turn_id) DO UPDATE SET attempts = chat_turns.attempts + 1,
                            prompt_tokens = chat_turns.prompt_tokens + EXCLUDED.prompt_tokens,
                            completion_tokens = chat_turns.completion_tokens + EXCLUDED.completion_tokens,
                            cached_tokens = chat_turns.cached_tokens + EXCLUDED.cached_tokens,
                            cost_usd = chat_turns.cost_usd + EXCLUDED.cost_usd,
                            last_status = EXCLUDED.last_status, last_at = now()`,
                        [record.turnId, record.userId, record.promptTokens, record.completionTokens, record.cachedTokens, record.costUsd, record.status]);
                }
                if (record.reservationId) {
                    await client.query('DELETE FROM reservations WHERE id = $1', [record.reservationId]);
                }
                if (record.freeReservationId) {
                    await client.query(
                        `UPDATE free_usage_windows SET used_tokens = used_tokens + $4, lease_id = NULL, lease_expires_at = NULL
                         WHERE user_id = $1 AND model = $2 AND lease_id = $3`,
                        [record.userId, record.model, record.freeReservationId,
                            Math.max(0, record.promptTokens - record.cachedTokens) + record.completionTokens]);
                }
            });
        },

        /**
         * A new shop is accepted only when no unfinished order would be left behind:
         * changing a configured shop needs no unfinished orders at all, and the first
         * assignment needs none that belong to no shop or to another one.
         */
        async canSetPaymentShop(currentShopId, nextShopId) {
            if ((currentShopId ?? '') === (nextShopId ?? '')) return true;
            if (currentShopId) {
                const unfinished = await pool.query(`SELECT EXISTS (SELECT 1 FROM payment_orders
                    WHERE status IN ('creating','pending','review')) AS found`);
                return !unfinished.rows[0].found;
            }
            const conflict = await pool.query(`SELECT EXISTS (SELECT 1 FROM payment_orders
                WHERE status IN ('creating','pending','review') AND (shop_id IS NULL OR shop_id IS DISTINCT FROM $1)) AS found`, [nextShopId]);
            return !conflict.rows[0].found;
        },

        async hasUnfinishedPaymentsFromAnotherShop(shopId) {
            const result = await pool.query(`SELECT EXISTS (SELECT 1 FROM payment_orders
                WHERE status IN ('creating','pending','review') AND shop_id IS DISTINCT FROM $1) AS found`, [shopId]);
            return result.rows[0].found;
        },

        async createPayment(order) {
            return tx(async client => {
                await lockAccount(client, order.userId);
                const previous = await client.query('SELECT * FROM payment_orders WHERE id = $1', [order.id]);
                if (previous.rowCount) {
                    if (previous.rows[0].user_id !== order.userId) throw new Error('Invalid payment key.');
                    return previous.rows[0];
                }
                const active = await client.query(
                    `SELECT * FROM payment_orders WHERE user_id = $1 AND status IN ('creating','pending','review')`, [order.userId]);
                if (active.rowCount) return active.rows[0];
                const { rows } = await client.query(
                    `INSERT INTO payment_orders (id, user_id, amount_usd, amount_rub, usd_rate, return_url, shop_id, receipt, status)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'creating') RETURNING *`,
                    [order.id, order.userId, order.amountUsd, order.amountRub, order.rate, order.returnUrl, order.shopId, order.receipt ?? null]);
                return rows[0];
            });
        },

        async getPayment(id) {
            return (await pool.query('SELECT * FROM payment_orders WHERE id = $1', [id])).rows[0];
        },

        async getPaymentByProvider(id) {
            return (await pool.query('SELECT * FROM payment_orders WHERE provider_id = $1', [id])).rows[0];
        },

        async activePayment(userId) {
            return (await pool.query(`SELECT * FROM payment_orders WHERE user_id = $1 AND status IN ('creating','pending','review')`, [userId])).rows[0];
        },

        async paymentHistory(userId) {
            return (await pool.query(`SELECT id, status, amount_usd, amount_rub, created_at, confirmation_url
                FROM payment_orders WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT 50`, [userId])).rows;
        },

        async duePayments() {
            return (await pool.query(`SELECT * FROM payment_orders WHERE status IN ('creating','pending')
                ORDER BY checked_at ASC NULLS FIRST LIMIT 50`)).rows;
        },

        async touchPayment(id) {
            await pool.query('UPDATE payment_orders SET checked_at = now() WHERE id = $1', [id]);
        },

        async attachPayment(id, providerId, confirmationUrl) {
            return (await pool.query(`UPDATE payment_orders SET provider_id = $2, confirmation_url = $3,
                status = CASE WHEN status = 'creating' THEN 'pending' ELSE status END, checked_at = now()
                WHERE id = $1 AND (provider_id IS NULL OR provider_id = $2) RETURNING *`,
                [id, providerId, confirmationUrl])).rows[0];
        },

        async updatePayment(id, status) {
            return tx(async client => {
                const { rows } = await client.query('SELECT * FROM payment_orders WHERE id = $1 FOR UPDATE', [id]);
                const order = rows[0];
                if (!order || !['creating', 'pending'].includes(order.status)) return order;
                if (status === 'succeeded') {
                    await lockAccount(client, order.user_id);
                    const balance = (await client.query(
                        'UPDATE accounts SET balance = balance + $2::numeric WHERE user_id = $1 RETURNING balance',
                        [order.user_id, order.amount_usd])).rows[0].balance;
                    await client.query(`INSERT INTO ledger_entries (user_id, kind, amount, balance_after, note, actor, idem_key)
                        VALUES ($1,'topup',$2,$3,$4,'yookassa',$5)`,
                        [order.user_id, order.amount_usd, balance, `YooKassa payment ${order.provider_id}`, `yookassa:${order.provider_id}`]);
                }
                return (await client.query('UPDATE payment_orders SET status = $2, checked_at = now() WHERE id = $1 RETURNING *', [id, status])).rows[0];
            });
        },

        async topUp({ userId, amountUnits, note, actor, idemKey }) {
            return tx(async client => {
                await lockAccount(client, userId);
                if (idemKey) {
                    const dup = await client.query('SELECT 1 FROM ledger_entries WHERE idem_key = $1', [idemKey]);
                    if (dup.rowCount > 0) {
                        return { ...(await summaryOf(client, userId)), duplicate: true };
                    }
                }
                const amount = fromUnits(amountUnits);
                const { rows } = await client.query(
                    'UPDATE accounts SET balance = balance + $2::numeric WHERE user_id = $1 RETURNING balance', [userId, amount]);
                await client.query(
                    `INSERT INTO ledger_entries (user_id, kind, amount, balance_after, note, actor, idem_key) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
                    [userId, amountUnits >= 0n ? 'topup' : 'adjustment', amount, rows[0].balance, note ?? '', actor ?? '', idemKey || null]);
                return summaryOf(client, userId);
            });
        },

        async summary(userId) {
            const client = await pool.connect();
            try {
                return await summaryOf(client, userId, true);
            } finally {
                client.release();
            }
        },

        async listAccounts() {
            const { rows } = await pool.query('SELECT user_id FROM accounts ORDER BY user_id');
            const client = await pool.connect();
            try {
                const result = [];
                for (const row of rows) {
                    result.push(await summaryOf(client, row.user_id));
                }
                return result;
            } finally {
                client.release();
            }
        },

        /** Administrator operations (top-ups and adjustments), newest first. */
        async history({ userId, actor, limit = 50, beforeId } = {}) {
            const { rows } = await pool.query(
                `SELECT id, user_id, kind, amount, balance_after, note, actor, created_at FROM ledger_entries
                  WHERE kind IN ('topup','adjustment')
                    AND ($1::text IS NULL OR user_id = $1) AND ($2::text IS NULL OR actor = $2)
                    AND ($3::bigint IS NULL OR id < $3)
                  ORDER BY id DESC LIMIT $4`,
                [userId || null, actor || null, beforeId || null, Math.min(Math.max(Number(limit) || 50, 1), 200)]);
            return rows.map(row => ({
                id: Number(row.id),
                userId: row.user_id,
                kind: row.kind,
                amount: fixed(row.amount),
                balanceAfter: fixed(row.balance_after),
                note: row.note,
                actor: row.actor,
                at: row.created_at.toISOString()
            }));
        },

        close: () => pool.end()
    };
}
