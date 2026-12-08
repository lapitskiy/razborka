import { randomUUID } from 'node:crypto';

export const SUPPORT_SCHEMA = `
CREATE TABLE IF NOT EXISTS support_threads (
    id uuid PRIMARY KEY,
    user_id text NOT NULL,
    title text NOT NULL,
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    legacy_id text UNIQUE
);
CREATE INDEX IF NOT EXISTS support_threads_updated ON support_threads (updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS support_threads_user_updated ON support_threads (user_id, updated_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS support_messages (
    id bigserial PRIMARY KEY,
    thread_id uuid NOT NULL REFERENCES support_threads(id),
    author_role text NOT NULL CHECK (author_role IN ('user', 'admin')),
    author_login text NOT NULL,
    text text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS support_messages_thread ON support_messages (thread_id, id DESC);
CREATE TABLE IF NOT EXISTS support_rate_limits (
    user_id text PRIMARY KEY,
    created_at timestamptz[] NOT NULL DEFAULT '{}',
    replied_at timestamptz[] NOT NULL DEFAULT '{}',
    reply_tokens double precision NOT NULL DEFAULT 3,
    reply_updated_at timestamptz
);
`;

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

export class SupportRateLimitError extends Error {
    constructor(retryAfterSec) {
        super(`Too many support requests. Please try again in ${retryAfterSec} seconds.`);
        this.retryAfterSec = retryAfterSec;
    }
}

export function createSupportStore(pool) {
    const transaction = async fn => {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const result = await fn(client);
            await client.query('COMMIT');
            return result;
        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            throw error;
        } finally {
            client.release();
        }
    };
    const checkRateLimit = async (client, userId, action) => {
        await client.query('INSERT INTO support_rate_limits (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId]);
        const { rows: [state] } = await client.query('SELECT * FROM support_rate_limits WHERE user_id = $1 FOR UPDATE', [userId]);
        const { rows: [clock] } = await client.query('SELECT clock_timestamp() AS checked_at');
        const now = clock.checked_at.getTime();
        const created = state.created_at.filter(time => time.getTime() > now - DAY_MS);
        const replied = state.replied_at.filter(time => time.getTime() > now - DAY_MS);
        let retryMs = 0;
        let tokens = state.reply_tokens;
        if (action === 'create') {
            if (created.length) retryMs = Math.max(retryMs, created[created.length - 1].getTime() + 5 * MINUTE_MS - now);
            if (created.length >= 5) retryMs = Math.max(retryMs, created[0].getTime() + DAY_MS - now);
        } else {
            const elapsed = state.reply_updated_at ? Math.max(0, now - state.reply_updated_at.getTime()) : 0;
            tokens = Math.min(3, tokens + elapsed / MINUTE_MS);
            if (tokens < 1) retryMs = Math.max(retryMs, Math.ceil((1 - tokens) * MINUTE_MS));
            if (replied.length >= 50) retryMs = Math.max(retryMs, replied[0].getTime() + DAY_MS - now);
        }
        if (retryMs > 0) throw new SupportRateLimitError(Math.ceil(retryMs / 1000));
        if (action === 'create') created.push(clock.checked_at);
        else {
            replied.push(clock.checked_at);
            tokens -= 1;
        }
        await client.query(
            `UPDATE support_rate_limits SET created_at = $2, replied_at = $3, reply_tokens = $4,
                reply_updated_at = CASE WHEN $5::boolean THEN $6 ELSE reply_updated_at END WHERE user_id = $1`,
            [userId, created, replied, tokens, action === 'reply', clock.checked_at]);
    };
    const threadRow = row => ({ id: row.id, userId: row.user_id, title: row.title, status: row.status,
        createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString() });
    const messageRow = row => ({ id: String(row.id), authorRole: row.author_role, authorLogin: row.author_login,
        text: row.text, createdAt: row.created_at.toISOString() });
    const lock = async (client, id, userId) => {
        const { rows } = await client.query(
            'SELECT * FROM support_threads WHERE id = $1 AND ($2::text IS NULL OR user_id = $2) FOR UPDATE', [id, userId]);
        if (!rows.length) throw new Error('Support thread not found.');
        return rows[0];
    };
    return {
        async create(userId, text, legacy) {
            return transaction(async client => {
                if (!legacy) await checkRateLimit(client, userId, 'create');
                const id = randomUUID();
                const title = text.split('\n')[0].trim().slice(0, 120) || 'Report';
                const { rows } = await client.query(
                    `INSERT INTO support_threads (id, user_id, title, created_at, updated_at, legacy_id)
                     VALUES ($1, $2, $3, COALESCE($4::timestamptz, now()), COALESCE($4::timestamptz, now()), $5)
                     ON CONFLICT (legacy_id) DO NOTHING RETURNING *`,
                    [id, userId, title, legacy?.createdAt ?? null, legacy?.id ?? null]);
                if (!rows.length) return null;
                await client.query(
                    `INSERT INTO support_messages (thread_id, author_role, author_login, text, created_at)
                     VALUES ($1, 'user', $2, $3, COALESCE($4::timestamptz, now()))`,
                    [id, userId, text, legacy?.createdAt ?? null]);
                return threadRow(rows[0]);
            });
        },
        async list(userId, offset) {
            const { rows } = await pool.query(
                `SELECT * FROM support_threads WHERE ($1::text IS NULL OR user_id = $1)
                 ORDER BY updated_at DESC, id DESC LIMIT 31 OFFSET $2`, [userId, offset]);
            return { threads: rows.slice(0, 30).map(threadRow), hasMore: rows.length > 30 };
        },
        async get(id, userId, before) {
            const { rows } = await pool.query(
                'SELECT * FROM support_threads WHERE id = $1 AND ($2::text IS NULL OR user_id = $2)', [id, userId]);
            if (!rows.length) throw new Error('Support thread not found.');
            const messages = await pool.query(
                `SELECT * FROM support_messages WHERE thread_id = $1 AND ($2::bigint IS NULL OR id < $2)
                 ORDER BY id DESC LIMIT 101`, [id, before]);
            return { thread: threadRow(rows[0]), messages: messages.rows.slice(0, 100).reverse().map(messageRow),
                hasMore: messages.rows.length > 100 };
        },
        async reply(id, userId, role, actor, text) {
            return transaction(async client => {
                const thread = await lock(client, id, userId);
                if (thread.status === 'closed') throw new Error('Reopen the thread before replying.');
                if (role === 'user') await checkRateLimit(client, actor, 'reply');
                await client.query('INSERT INTO support_messages (thread_id, author_role, author_login, text) VALUES ($1,$2,$3,$4)',
                    [id, role, actor, text]);
                await client.query('UPDATE support_threads SET updated_at = now() WHERE id = $1', [id]);
                return { ok: true };
            });
        },
        async status(id, userId, status) {
            return transaction(async client => {
                await lock(client, id, userId);
                await client.query('UPDATE support_threads SET status = $2, updated_at = now() WHERE id = $1', [id, status]);
                return { ok: true };
            });
        }
    };
}
