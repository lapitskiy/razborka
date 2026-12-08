import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { draftPage, getDrafts } from './drafts.mjs';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

test('validates page numbers within API limits', () => {
  for (const value of [undefined, '', '0', '-1', '1.5', '100001', '1&other=2', ['2']]) {
    assert.equal(draftPage(value), 1);
  }
  assert.equal(draftPage('2'), 2);
  assert.equal(draftPage('100000'), 100000);
});

test('requests the selected page with the administrator session', async () => {
  const data = { items: [{ id: 1 }], has_more: true };
  globalThis.fetch = async (url, options) => {
    assert.match(url, /\/api\/admin\/drafts\?page=2$/);
    assert.equal(options.headers.cookie, 'session=test-session');
    assert.equal(options.cache, 'no-store');
    assert.ok(options.signal instanceof AbortSignal);
    return { ok: true, json: async () => data };
  };
  assert.deepEqual(await getDrafts('test-session', 2), data);
});

test('returns an error state for missing session, HTTP errors, malformed data and network failures', async () => {
  globalThis.fetch = async () => { throw new Error('network'); };
  assert.equal(await getDrafts(undefined, 1), null);
  assert.equal(await getDrafts('session', 1), null);
  globalThis.fetch = async () => ({ ok: false });
  assert.equal(await getDrafts('session', 1), null);
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ items: null }) });
  assert.equal(await getDrafts('session', 1), null);
});
