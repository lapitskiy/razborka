// SPDX-License-Identifier: UNLICENSED
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { BLOG_ICONS, createBlogStore, parseGeneratedPost, validatePost } from '../blog.mjs';

const valid = { title: ' Release ', summary: 'Short', body: 'Long text', icon: 'rocket' };

describe('blog post validation', () => {
    test('trims text and keeps a known icon', () => {
        assert.deepEqual(validatePost(valid), { title: 'Release', summary: 'Short', body: 'Long text', icon: 'rocket' });
    });

    test('refuses an unknown icon', () => {
        assert.throws(() => validatePost({ ...valid, icon: 'skull' }), /Invalid icon/);
    });

    test('refuses empty, oversized, and NUL-containing fields', () => {
        assert.throws(() => validatePost({ ...valid, title: '   ' }), /Invalid title/);
        assert.throws(() => validatePost({ ...valid, summary: 'x'.repeat(501) }), /Invalid summary/);
        assert.throws(() => validatePost({ ...valid, body: 'a\0b' }), /Invalid body/);
    });

    test('the icon list is fixed', () => {
        assert.deepEqual(BLOG_ICONS, ['news', 'rocket', 'sparkles', 'code', 'tools', 'security', 'idea', 'community']);
    });
});

describe('generated post parsing', () => {
    test('accepts plain JSON and JSON wrapped in a code fence', () => {
        const json = JSON.stringify(valid);
        assert.equal(parseGeneratedPost(json).title, 'Release');
        assert.equal(parseGeneratedPost('```json\n' + json + '\n```').icon, 'rocket');
    });

    test('rejects a model answer that is not a valid post', () => {
        assert.throws(() => parseGeneratedPost('not json'));
        assert.throws(() => parseGeneratedPost(JSON.stringify({ ...valid, icon: 'unknown' })), /Invalid icon/);
    });
});

describe('blog store pagination', () => {
    const rows = Array.from({ length: 5 }, (_, index) => ({
        id: `00000000-0000-4000-8000-00000000000${index}`, title: `t${index}`, summary: 's', body: 'b', icon: 'news',
        created_at: new Date(Date.UTC(2025, 0, 10 - index))
    }));

    test('returns one extra row to report hasMore and maps the rows', async () => {
        const seen = [];
        const pool = { query: async (sql, params) => { seen.push(params); return { rows: rows.slice(params[1], params[1] + params[0]) }; } };
        const store = createBlogStore(pool);
        const first = await store.list(1, 2);
        assert.deepEqual(seen[0], [3, 0]);
        assert.equal(first.hasMore, true);
        assert.equal(first.posts.length, 2);
        assert.equal(first.posts[0].createdAt, '2025-01-10T00:00:00.000Z');
        const last = await store.list(3, 2);
        assert.deepEqual(seen[1], [3, 4]);
        assert.equal(last.hasMore, false);
        assert.equal(last.posts.length, 1);
    });
});
