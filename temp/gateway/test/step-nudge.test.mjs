// SPDX-License-Identifier: UNLICENSED
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyStepLimit, emptyStreak, isConsultation, parseStepLimit, stepsInTurn, withStepNudge } from '../step-nudge.mjs';

function turn(steps) {
    const messages = [{ role: 'user', content: 'вопрос' }];
    for (let i = 0; i < steps; i++) {
        messages.push({ role: 'assistant', content: '', tool_calls: [{ id: `c${i}`, function: { name: 'x', arguments: '{}' } }] });
        messages.push({ role: 'tool', tool_call_id: `c${i}`, content: 'ok' });
    }
    return messages;
}

test('steps are counted only after the last user message', () => {
    const messages = [...turn(5), { role: 'user', content: 'ещё' }, ...turn(0).slice(1)];
    assert.equal(stepsInTurn(messages), 0);
    assert.equal(stepsInTurn(turn(7)), 7);
});

test('no reminder before the soft step', () => {
    const messages = turn(29);
    assert.equal(withStepNudge(messages), messages);
});

test('consultation threshold is lower and ignores the environment wrapper', () => {
    const ask = text => { const m = turn(15); m[0].content = text; return m; };
    assert.equal(isConsultation(ask('можно ли так? код не правь')), true);
    assert.equal(isConsultation(ask('<workai_environment_context>просит код не править</workai_environment_context>сделай фичу')), false);
    assert.match(withStepNudge(ask('код не правь, посмотри')).at(-1).content, /15 шагов/);
    assert.equal(withStepNudge(ask('сделай фичу')).at(-1).content, 'ok');
});

test('step limit strips tools only once the turn reaches it', () => {
    const below = { messages: turn(59), tools: [{}], tool_choice: 'auto' };
    assert.equal(applyStepLimit(below, 60), false);
    assert.ok(below.tools);
    const hit = { messages: turn(60), tools: [{}], tool_choice: 'auto' };
    assert.equal(applyStepLimit(hit, 60), true);
    assert.equal(hit.tools, undefined);
    assert.equal(hit.tool_choice, undefined);
    assert.match(hit.messages.at(-1).content, /лимит шагов исчерпан/);
});

test('step limit 0 or junk header means unlimited, and a new user message resets the count', () => {
    assert.equal(parseStepLimit('0'), 0);
    assert.equal(parseStepLimit('abc'), 0);
    assert.equal(parseStepLimit(undefined), 0);
    assert.equal(parseStepLimit('120'), 120);
    const body = { messages: turn(500), tools: [{}] };
    assert.equal(applyStepLimit(body, 0), false);
    const fresh = { messages: [...turn(500), { role: 'user', content: 'ещё' }], tools: [{}] };
    assert.equal(applyStepLimit(fresh, 60), false);
});

function emptyTurn(good, empty) {
    const messages = turn(good);
    for (let i = 0; i < empty; i++) {
        messages.push({ role: 'assistant', content: '', tool_calls: [{ id: `e${i}`, function: { name: 'x', arguments: '{}' } }] });
        messages.push({ role: 'tool', tool_call_id: `e${i}`, content: i % 2 ? '{"error":"File not found"}' : '' });
    }
    return messages;
}

test('steps are also counted by tool results when assistant tool_calls are missing', () => {
    const messages = turn(12).filter(message => message.role !== 'assistant' || message.role === 'user');
    messages.unshift({ role: 'user', content: 'q' });
    assert.equal(stepsInTurn(messages.filter((m, i) => i === 0 || m.role === 'tool')), 12);
});

test('repeated empty results trigger a warning, then tools are removed even without a step limit', () => {
    assert.equal(emptyStreak(emptyTurn(5, 2)), 2);
    const warned = withStepNudge(emptyTurn(5, 3));
    assert.match(warned.at(-1).content, /пустой результат/);
    const body = { messages: emptyTurn(5, 6), tools: [{}] };
    assert.equal(applyStepLimit(body, 0), true);
    assert.equal(body.tools, undefined);
    assert.match(body.messages.at(-1).content, /Инструменты отключены/);
});

test('a good result resets the empty streak and array content gets a text part', () => {
    const messages = emptyTurn(0, 4);
    messages.push({ role: 'tool', tool_call_id: 'g', content: 'real file content' });
    assert.equal(emptyStreak(messages), 0);
    const parts = emptyTurn(0, 3);
    parts.at(-1).content = [{ type: 'text', text: '' }];
    assert.equal(withStepNudge(parts).at(-1).content.length, 2);
});

test('reminder appears at the soft step and repeats every ten', () => {
    const at30 = withStepNudge(turn(30));
    assert.match(at30.at(-1).content, /30 шагов/);
    assert.equal(withStepNudge(turn(31)).at(-1).content, 'ok');
    assert.match(withStepNudge(turn(40)).at(-1).content, /40 шагов/);
});
