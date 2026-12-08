import { stripUsageFooter } from './upstream.mjs';

/** Scout writes the closing. The text is shown whole. Nothing is sliced to a character count. */
export const HUMAN_DONE_ASK = [
    'Напиши закрытие для человека.',
    'Начни ровно со строки «Что сделали:».',
    'Дальше 2–4 законченных предложения. Каждое предложение с новой строки.',
    'Не обрывай слово и не обрывай предложение.',
    'Без списков, шагов, путей, ссылок и имён функций. Пакет не копируй.',
    'Не пиши человеку, что ты не можешь писать код, что инструменты записи выключены или что у тебя нет какой-то возможности. Это устройство хода, не результат.'
].join('\n');

const PACKET_RE = /<!--\s*medoed:handoff-body(?:\s[^>]*)?\s*-->([\s\S]*?)<!--\s*\/medoed:handoff-body\s*-->/gi;

/** Source for the scout: the whole task, the whole packet and the whole answer. */
export function humanDoneSource(answer, task) {
    const text = stripUsageFooter(String(answer || ''));
    PACKET_RE.lastIndex = 0;
    let packet = '';
    for (const match of text.matchAll(PACKET_RE)) {
        packet = (match[1] ?? '').trim();
    }
    PACKET_RE.lastIndex = 0;
    const outside = text
        .replace(PACKET_RE, ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const parts = [];
    const job = String(task || '').replace(/\s+/g, ' ').trim();
    if (job) {
        parts.push(`Задача: ${job}`);
    }
    if (packet) {
        parts.push(`Пакет:\n${packet}`);
    }
    if (outside) {
        parts.push(`Ответ:\n${outside}`);
    }
    return parts.join('\n\n');
}

/**
 * Sentences of the closing, one per line. A single paragraph is split on sentence ends.
 * The label and list markers stay out. The text is not cut.
 */
export function humanDoneBody(text) {
    const raw = String(text || '');
    const matches = [...raw.matchAll(/Что сделали\s*:\s*([\s\S]*)$/gi)];
    const picked = (matches.at(-1)?.[1] ?? raw).trim();
    const lines = picked
        .split(/\n+/)
        .map(line => line.replace(/^(?:[-*–—]|\d+[.)])\s+/, '').trim())
        .filter(Boolean);
    const sentences = lines.join(' ')
        .split(/(?<=[.!?…])\s+/)
        .map(sentence => sentence.trim())
        .filter(Boolean);
    return (sentences.length > 1 ? sentences : lines).join('\n').trim();
}

