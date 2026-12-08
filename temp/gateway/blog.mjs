import { randomUUID } from 'node:crypto';

export const BLOG_SCHEMA = `
CREATE TABLE IF NOT EXISTS blog_posts (
    id uuid PRIMARY KEY,
    title text NOT NULL,
    summary text NOT NULL,
    body text NOT NULL,
    icon text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS blog_posts_created ON blog_posts (created_at DESC, id DESC);
`;

export const BLOG_ICONS = ['news', 'rocket', 'sparkles', 'code', 'tools', 'security', 'idea', 'community'];

export function validatePost(input) {
    const text = (key, max) => {
        const value = input[key];
        if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
            throw new Error(`Invalid ${key}.`);
        }
        return value.trim();
    };
    const title = text('title', 160);
    const summary = text('summary', 500);
    const body = text('body', 12000);
    if (!BLOG_ICONS.includes(input.icon)) throw new Error('Invalid icon.');
    return { title, summary, body, icon: input.icon };
}

const view = row => ({ id: row.id, title: row.title, summary: row.summary, body: row.body,
    icon: row.icon, createdAt: row.created_at.toISOString() });

export function createBlogStore(pool) {
    return {
        async list(page, limit) {
            const offset = (page - 1) * limit;
            const rows = (await pool.query('SELECT * FROM blog_posts ORDER BY created_at DESC, id DESC LIMIT $1 OFFSET $2', [limit + 1, offset])).rows;
            return { posts: rows.slice(0, limit).map(view), page, hasMore: rows.length > limit };
        },
        async save(post, id) {
            const value = validatePost(post);
            if (id) {
                const result = await pool.query('UPDATE blog_posts SET title=$2, summary=$3, body=$4, icon=$5 WHERE id=$1 RETURNING *',
                    [id, value.title, value.summary, value.body, value.icon]);
                if (!result.rows.length) throw new Error('Post not found.');
                return view(result.rows[0]);
            }
            const result = await pool.query('INSERT INTO blog_posts (id, title, summary, body, icon) VALUES ($1,$2,$3,$4,$5) RETURNING *',
                [randomUUID(), value.title, value.summary, value.body, value.icon]);
            return view(result.rows[0]);
        },
        async delete(id) {
            const result = await pool.query('DELETE FROM blog_posts WHERE id=$1', [id]);
            if (!result.rowCount) throw new Error('Post not found.');
        }
    };
}

export function parseGeneratedPost(content) {
    const cleaned = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    return validatePost(JSON.parse(cleaned));
}
