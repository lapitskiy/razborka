// SPDX-License-Identifier: UNLICENSED
import assert from 'node:assert/strict';
import test from 'node:test';
import { compressHistory, resolveContextMode } from '../context-compress.mjs';

function chat(steps, size = 5000) {
    const messages = [{ role: 'user', content: 'вопрос' }];
    for (let i = 0; i < steps; i++) {
        messages.push({ role: 'assistant', content: '', tool_calls: [{ id: `c${i}`, function: { name: 'x', arguments: '{}' } }] });
        messages.push({ role: 'tool', tool_call_id: `c${i}`, content: `${i}:` + 'a'.repeat(size) });
    }
    return messages;
}

test('full mode and short chats are untouched', () => {
    const messages = chat(30);
    assert.equal(compressHistory(messages, 'full'), messages);
    const short = chat(10);
    assert.equal(compressHistory(short, 'balanced'), short);
});

test('balanced cuts old long results, keeps recent and short ones', () => {
    const messages = chat(30);
    messages[2].content = 'short';
    const out = compressHistory(messages, 'balanced');
    assert.equal(out[2].content, 'short');
    assert.ok(out[4].content.length < 1000 && out[4].content.includes('обрезано'));
    assert.equal(out[out.length - 1].content.length, messages[messages.length - 1].content.length);
    assert.equal(messages[4].content.length > 4000, true);
});

test('prefix stays identical between consecutive steps inside a batch', () => {
    const a = compressHistory(chat(26), 'balanced');
    const b = compressHistory(chat(27), 'balanced');
    for (let i = 0; i < a.length; i++) {
        assert.deepEqual(b[i], a[i]);
    }
});

function chatWithBigArgs(steps) {
    const messages = [{ role: 'user', content: 'вопрос' }];
    for (let i = 0; i < steps; i++) {
        const args = JSON.stringify({ path: `f${i}.ts`, content: 'b'.repeat(3000) });
        messages.push({ role: 'assistant', content: '', tool_calls: [{ id: `c${i}`, function: { name: 'write', arguments: args } }] });
        messages.push({ role: 'tool', tool_call_id: `c${i}`, content: 'ok' });
    }
    return messages;
}

test('eco shrinks old tool call arguments but keeps valid JSON and path', () => {
    const messages = chatWithBigArgs(30);
    const out = compressHistory(messages, 'eco');
    const old = JSON.parse(out[1].tool_calls[0].function.arguments);
    assert.equal(old.path, 'f0.ts');
    assert.ok(old.content.includes('обрезано 3000'));
    assert.equal(out[1].tool_calls[0].id, 'c0');
    assert.equal(out[out.length - 2].tool_calls[0].function.arguments, messages[messages.length - 2].tool_calls[0].function.arguments);
    assert.ok(messages[1].tool_calls[0].function.arguments.length > 3000);
});

test('balanced and full do not touch tool call arguments', () => {
    const messages = chatWithBigArgs(30);
    assert.equal(compressHistory(messages, 'balanced'), messages);
    assert.equal(compressHistory(messages, 'full'), messages);
});

test('eco argument shrinking keeps prefix identical inside a batch', () => {
    const a = compressHistory(chatWithBigArgs(26), 'eco');
    const b = compressHistory(chatWithBigArgs(27), 'eco');
    for (let i = 0; i < a.length; i++) {
        assert.deepEqual(b[i], a[i]);
    }
});

test('mode resolution falls back to balanced', () => {
    assert.equal(resolveContextMode('ECO'), 'eco');
    assert.equal(resolveContextMode('full'), 'full');
    assert.equal(resolveContextMode('nonsense'), 'balanced');
});
