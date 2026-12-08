// SPDX-License-Identifier: UNLICENSED
import assert from 'node:assert/strict';
import test from 'node:test';
import { shortLimitOf, shortenAsk, shortenToLimit, splitProtected } from '../short-answer.mjs';

const SHORT_SYSTEM = 'Base prompt.\n\nYour final answer must be no more than 600 characters, including spaces. Preserve important limitations.';

test('the limit is read from the Short system prompt and is zero without it', () => {
    assert.equal(shortLimitOf({ messages: [{ role: 'system', content: SHORT_SYSTEM }, { role: 'user', content: 'hi' }] }), 600);
    assert.equal(shortLimitOf({ messages: [{ role: 'system', content: 'Base only.' }, { role: 'user', content: 'hi' }] }), 0);
});

test('structured output requests are never shortened', () => {
    assert.equal(shortLimitOf({ response_format: { type: 'json_object' }, messages: [{ role: 'system', content: SHORT_SYSTEM }] }), 0);
});

test('the shortening prompt asks for one plain line without markdown', () => {
    const ask = shortenAsk(600);
    assert.match(ask, /одной непрерывной строкой/);
    assert.match(ask, /Строго одна строка/);
    assert.match(ask, /Кавычки-ёлочки/);
    assert.doesNotMatch(ask, /Не используй кавычки/);
    assert.doesNotMatch(ask, /без кавычек/);
    assert.doesNotMatch(ask, /no quotes/);
    assert.match(ask, /Не используй markdown/);
    assert.match(ask, /одной строкой без переносов/);
});

test('the mode label and handoff packet stay out of the rewrite', () => {
    const head = '**Режим: Внесение правок**\n\n<!-- medoed:handoff-body -->\nцель и пути\n<!-- /medoed:handoff-body -->\n';
    const { head: kept, body } = splitProtected(`${head}Длинный ответ.`);
    assert.equal(kept, head);
    assert.equal(body, 'Длинный ответ.');
});

test('an answer within the limit is not sent to the scout', async () => {
    let calls = 0;
    const out = await shortenToLimit('Коротко.', 500, async () => { calls++; return 'x'; });
    assert.equal(out, null);
    assert.equal(calls, 0);
});

test('an over-long answer is replaced by the scout result and keeps the head', async () => {
    const head = '**Режим: Подготовка**\n\n';
    const long = 'слово '.repeat(200);
    const out = await shortenToLimit(`${head}${long}`, 100, async () => 'Кратко: вывод.');
    assert.equal(out, `${head}Кратко: вывод.`);
});

test('when the scout returns nothing shorter, the original answer is kept', async () => {
    const out = await shortenToLimit('слово '.repeat(200), 100, async () => '');
    assert.equal(out, null);
});
