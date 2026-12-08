// SPDX-License-Identifier: UNLICENSED
import test from 'node:test';
import assert from 'node:assert/strict';
import { maskSecrets, maskToolResults } from '../secret-mask.mjs';

test('masks header, bearer, url param and json fields', () => {
    assert.equal(maskSecrets('curl -H "Api-Key: abcdef123456" x'), 'curl -H "Api-Key: ***" x');
    assert.equal(maskSecrets('Authorization: Bearer abcdefghijklmnop'), 'Authorization: Bearer ***');
    assert.equal(maskSecrets('https://h/p?token=abc123456&a=1'), 'https://h/p?token=***&a=1');
    assert.equal(maskSecrets('{"api_key":"abcdef123456"}'), '{"api_key":"***"}');
});

test('keeps ordinary text and short values', () => {
    const text = 'git log abc1234 token count 5';
    assert.equal(maskSecrets(text), text);
    assert.equal(maskSecrets('password: no'), 'password: no');
});

test('is idempotent', () => {
    const once = maskSecrets('api_key=abcdef123456');
    assert.equal(maskSecrets(once), once);
});

test('maskToolResults touches only tool messages and keeps array when nothing changes', () => {
    const clean = [{ role: 'tool', content: 'ok' }, { role: 'user', content: 'api_key=abcdef123456' }];
    assert.equal(maskToolResults(clean), clean);
    const out = maskToolResults([{ role: 'tool', content: 'api_key=abcdef123456' }, { role: 'user', content: 'api_key=abcdef123456' }]);
    assert.equal(out[0].content, 'api_key=***');
    assert.equal(out[1].content, 'api_key=abcdef123456');
});
