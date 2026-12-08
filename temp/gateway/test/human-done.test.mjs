import assert from 'node:assert/strict';
import test from 'node:test';
import { HUMAN_DONE_ASK, humanDoneBody, humanDoneSource } from '../human-done.mjs';

test('the closing prompt does not invite a note about disabled write tools', () => {
    assert.match(HUMAN_DONE_ASK, /инструменты записи выключены/);
    assert.match(HUMAN_DONE_ASK, /не результат/);
});

test('a one-line closing becomes one sentence per line and is not cut', () => {
    const body = humanDoneBody('Что сделали: Добавили страницу заказов. Маршруты магазинов не менялись.');
    assert.equal(body, 'Добавили страницу заказов.\nМаршруты магазинов не менялись.');
});

test('a long closing stays whole', () => {
    const sentence = 'Добавили страницу заказов без запросов к магазину. ';
    const body = humanDoneBody(`Что сделали:\n${sentence.repeat(20)}`);
    assert.ok(body.length > 500);
    assert.equal(body.endsWith('…'), false);
    assert.equal(body.includes('\n'), true);
});

test('the scout source keeps the task and drops the packet markers', () => {
    const source = humanDoneSource([
        '<!-- medoed:handoff-body -->',
        'Шаг 1. Поправить меню.',
        '<!-- /medoed:handoff-body -->',
        'Готово.'
    ].join('\n'), 'добавить страницу заказов');
    assert.match(source, /Задача: добавить страницу заказов/);
    assert.match(source, /Шаг 1\. Поправить меню\./);
    assert.equal(source.includes('medoed:handoff'), false);
    assert.match(source, /Ответ:\nГотово\./);
    const longTask = `${'заказ '.repeat(120)}ХВОСТЗАДАЧИ`;
    const longSource = humanDoneSource('Готово.', longTask);
    assert.match(longSource, /ХВОСТЗАДАЧИ/);
    assert.ok(longSource.length > 500);
    const longPacket = `${'шаг '.repeat(800)}ХВОСТПАКЕТА`;
    const longAnswer = `${'строка '.repeat(800)}ХВОСТОТВЕТА`;
    const full = humanDoneSource(
        `<!-- medoed:handoff-body -->\n${longPacket}\n<!-- /medoed:handoff-body -->\n${longAnswer}`,
        'задача'
    );
    assert.match(full, /ХВОСТПАКЕТА/);
    assert.match(full, /ХВОСТОТВЕТА/);
});
