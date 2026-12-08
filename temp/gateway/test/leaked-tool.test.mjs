import assert from 'node:assert/strict';
import test from 'node:test';
import { createLeakDrain, stripLeakedToolCall } from '../leaked-tool.mjs';

const block = '<｜DSML｜ calls> <｜DSML｜ invoke name="getFileContent"> <｜DSML｜ parameter name="file" string="true">owm/marketplaces/app/main.py</｜DSML｜ parameter> </｜DSML｜ invoke> </｜DSML｜ calls>';

test('a tool call written as text is removed and the sentence stays', () => {
    const text = stripLeakedToolCall(`Сейчас реализую.\n\n${block}\nВерно?`);
    assert.equal(text.includes('DSML'), false);
    assert.match(text, /Сейчас реализую\./);
    assert.match(text, /Верно\?/);
});

test('a call split across stream chunks is not emitted', () => {
    const drain = createLeakDrain();
    const first = drain('Сейчас реализую.\n\n<｜DSML｜ calls> <｜DSML｜ invoke name="getFileContent">');
    const second = drain(' main.py </｜DSML｜ calls>');
    assert.equal(first.includes('DSML'), false);
    assert.match(first, /Сейчас реализую/);
    assert.equal(second.includes('DSML'), false);
    assert.equal(drain('', true).includes('DSML'), false);
});
