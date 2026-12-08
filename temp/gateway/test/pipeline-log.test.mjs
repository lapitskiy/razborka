import assert from 'node:assert/strict';
import test from 'node:test';
import { chatFolder, continuationIds, promptLog, providerErrorLog, providerRequestShape, setTraceUser, stepLog, traceToolContinuation, withTrace } from '../pipeline-log.mjs';

function capture(user, callback) {
    const events = [];
    withTrace(event => events.push(event), () => {
        setTraceUser(user);
        callback();
    });
    return events;
}

test('provider diagnostics record content structure, not messages or provider errors', () => {
    const shape = providerRequestShape({ messages: [
        { role: 'user', content: 'private prompt' },
        { role: 'assistant', content: [
            { type: 'text' }, { type: 'text', text: null },
            { type: 'text', text: 'private text' }, { type: 'image_url', image_url: 'private image' }
        ] }
    ] });
    const events = capture('medoed:session-1:request-1', () => {
        providerErrorLog({
            user: 'medoed:session-1:request-1', route: { id: 'model', providerName: 'provider' }, phase: 'http', status: 400,
            message: JSON.stringify({ error: { message: 'text content parts must carry a string "text" (got undefined): private error' } }), shape
        });
        providerErrorLog({ user: 'medoed:session-1:request-1', phase: 'stream', message: 'text content parts must carry a string "text"', shape });
    });
    const upstream = events.filter(event => event.kind === 'upstream-error');
    assert.deepEqual(upstream.map(event => event.body.category), ['invalid_text_part', 'invalid_text_part']);
    assert.equal(upstream[0].body.status, 400);
    assert.deepEqual(upstream[0].body.requestShape.messages[1].parts, [
        { index: 0, type: 'text', textType: 'missing' },
        { index: 1, type: 'text', textType: 'null' },
        { index: 2, type: 'text', textType: 'string', textLength: 12 },
        { index: 3, type: 'image_url' }
    ]);
    assert.doesNotMatch(JSON.stringify(events), /private/);
});

test('tool receipts distinguish missing, empty and explicit errors without logging contents', () => {
    const calls = ['missing', 'empty', 'error', 'ok'].map(id => ({ id, function: { name: 'getFileContent', arguments: 'private-argument' } }));
    const messages = [
        { role: 'user' },
        { role: 'assistant', tool_calls: calls },
        { role: 'tool', tool_call_id: 'ok', content: 'private-file-content' },
        { role: 'tool', tool_call_id: 'error', content: '{"error":"private-error-details"}' },
        { role: 'tool', tool_call_id: 'empty', content: '' }
    ];
    let missing;
    const events = capture('medoed:session-1:request-9', () => {
        missing = traceToolContinuation({ model: 'smart', user: 'medoed:session-1:request-9', messages });
    });
    assert.deepEqual(missing, ['missing']);
    assert.doesNotMatch(JSON.stringify(events), /private-/);
    assert.deepEqual(events.map(event => [event.kind, event.body.event, event.session, event.request, event.body.tool_call_id, event.body.status]),
        calls.map(({ id }) => ['pipeline', 'tool-receipt', 'session-1', 'request-9', id, id]));
});

test('continuation ids list asked and received ids only', () => {
    const messages = [
        { role: 'user', content: 'private' },
        { role: 'assistant', tool_calls: [{ id: 'a' }, { id: 'b' }] },
        { role: 'tool', tool_call_id: 'a', content: 'private' },
        { role: 'tool', tool_call_id: 'x', content: 'private' }
    ];
    assert.deepEqual(continuationIds(messages), { asked: ['a', 'b'], received: ['a', 'x'] });
    assert.deepEqual(continuationIds(undefined), { asked: [], received: [] });
});

test('a chat turn is one set of events per call, with the full prompt unclipped', () => {
    const user = 'medoed:session-1:request-9';
    const task = 'Задача: кнопка и xlsx по 1 шт. ХВОСТЗАДАЧИ';
    const events = capture(user, () => {
        promptLog({
            role: 'prep',
            mode: 'resume',
            model: 'mid',
            user,
            messages: [{ role: 'system', content: task }, { role: 'user', content: 'кнопку рядом' }]
        });
        promptLog({
            role: 'final',
            mode: 'packet',
            model: 'strong',
            user,
            messages: [{ role: 'user', content: 'пакет' }]
        });
    });
    assert.equal(chatFolder(user).session, 'session-1');
    const prompts = events.filter(event => event.kind === 'prompt');
    assert.deepEqual(prompts.map(event => event.body.role), ['prep', 'final']);
    assert.match(JSON.stringify(prompts[0].body), /ХВОСТЗАДАЧИ/);
    assert.equal(JSON.stringify(prompts[0].body).includes('…'), false);
});

test('step log matches repeated tool names by call id and distinguishes result states', () => {
    const readCall = id => ({ id, function: { name: 'getFileContent', arguments: JSON.stringify({ file: `${id}.mjs` }) } });
    const error = JSON.stringify({ error: 'File not found' });
    const events = capture('medoed:session-1:request-2', () => {
        stepLog({ user: 'medoed:session-1:request-2', messages: [
            { role: 'assistant', tool_calls: ['first', 'second', 'third', 'fourth'].map(readCall) },
            { role: 'tool', tool_call_id: 'second', content: '' },
            { role: 'tool', tool_call_id: 'first', content: 'first file contents' },
            { role: 'tool', tool_call_id: 'third', content: error },
            { role: 'tool', tool_call_id: 'unknown', name: 'getFileContent', content: 'orphan result' }
        ] });
    });
    const row = events.find(event => event.body.event === 'step').body;
    assert.deepEqual(row.done, [
        { tool_call_id: 'first', call: 'getFileContent', args: '{"file":"first.mjs"}', result: 'first file contents', resultStatus: 'ok' },
        { tool_call_id: 'second', call: 'getFileContent', args: '{"file":"second.mjs"}', result: '', resultStatus: 'empty' },
        { tool_call_id: 'third', call: 'getFileContent', args: '{"file":"third.mjs"}', result: error, resultStatus: 'error' },
        { tool_call_id: 'fourth', call: 'getFileContent', args: '{"file":"fourth.mjs"}', result: null, resultStatus: 'missing' },
        { tool_call_id: 'unknown', call: 'getFileContent', args: '', result: 'orphan result', resultStatus: 'ok', unmatched: true }
    ]);
});

test('nothing is emitted without a trace sink or a signed chat identity', () => {
    const outside = [];
    promptLog({ role: 'prep', user: 'medoed:session-1:request-1', messages: [{ role: 'user', content: 'x' }] });
    assert.deepEqual(outside, []);
    const unsigned = capture('unknown', () => promptLog({ role: 'prep', user: 'unknown', messages: [{ role: 'user', content: 'x' }] }));
    assert.deepEqual(unsigned, []);
});
