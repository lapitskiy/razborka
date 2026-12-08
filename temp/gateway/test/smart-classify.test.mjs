// SPDX-License-Identifier: UNLICENSED
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { smartClassifierInput } from '../smart-classify.mjs';

test('smart classifier sees the current question and the previous user message', () => {
    const text = smartClassifierInput({
        messages: [
            { role: 'system', content: 'huge prompt' },
            { role: 'user', content: 'где печатаются этикетки' },
            { role: 'assistant', content: 'нет доступа к коду' },
            { role: 'user', content: 'в нашем проекте конечно' }
        ]
    });
    assert.equal(text, 'где печатаются этикетки\nнет доступа к коду\nв нашем проекте конечно');
});

test('a single user message is classified alone', () => {
    assert.equal(
        smartClassifierInput({ messages: [{ role: 'user', content: '2+2 это сколько' }] }),
        '2+2 это сколько'
    );
});

test('the current message is kept when the pair does not fit', () => {
    const current = 'x'.repeat(8000);
    assert.equal(smartClassifierInput({
        messages: [
            { role: 'user', content: 'предыдущий вопрос' },
            { role: 'user', content: current }
        ]
    }), current);
});
