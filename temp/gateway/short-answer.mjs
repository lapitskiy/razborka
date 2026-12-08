// SPDX-License-Identifier: UNLICENSED
const LIMIT_RE = /no more than (\d{2,5}) characters, including spaces/i;
const PROTECTED_RE = /^(?:\s*\*\*Режим:[^*\n]*\*\*[ \t]*\n*)?(?:<!--\s*medoed:turn-intent\b[^>]*-->[ \t]*\n*)?(?:<!--\s*medoed:handoff-body\b[\s\S]*?<!--\s*\/medoed:handoff-body\s*-->[ \t]*\n*)*/i;

function textOf(message) {
    const content = message?.content;
    if (typeof content === 'string') {
        return content;
    }
    if (Array.isArray(content)) {
        return content.map(part => (typeof part?.text === 'string' ? part.text : '')).join('\n');
    }
    return '';
}

/** The character limit set by the Short capability in the system prompt, or 0 when Short is off. */
export function shortLimitOf(body) {
    if (body?.response_format) {
        return 0;
    }
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    for (const message of messages) {
        if (message?.role !== 'system' && message?.role !== 'developer') {
            continue;
        }
        const found = textOf(message).match(LIMIT_RE);
        if (found) {
            return Number(found[1]);
        }
    }
    return 0;
}

/** Mode label, turn marker and handoff packet at the start of an answer are not counted and not rewritten. */
export function splitProtected(text) {
    const raw = String(text ?? '');
    const head = raw.match(PROTECTED_RE)?.[0] ?? '';
    return { head, body: raw.slice(head.length) };
}

export function shortenAsk(limit) {
    return [
        `Сократи текст пользователя до ${Math.max(1, Math.floor(limit * 0.9))} символов, считая пробелы.`,
        'Язык оставь тот же. Оставь только суть: 2-5 коротких простых предложений одной непрерывной строкой.',
        'Строго одна строка: без переносов строк, пустых строк, markdown, заголовков, списков, маркеров, нумерации, выделений и эмодзи. Кавычки-ёлочки и другие знаки препинания оставляй.',
        'Убери ссылки, пути к файлам, имена функций и классов, код, команды и технические детали, если без них можно понять результат.',
        'Важное ограничение или неопределённость передай одной короткой фразой простыми словами.',
        'Ничего не добавляй от себя. Не пиши вступление и пояснения.',
        'Верни только сокращённый текст одной строкой без переносов.'
    ].join('\n');
}

/**
 * Asks `ask(system, text)` to shorten the answer until it fits. Returns the whole new
 * text (protected head kept), or null when the answer already fits or nothing shorter came back.
 */
export async function shortenToLimit(text, limit, ask, attempts = 2) {
    const { head, body } = splitProtected(text);
    const trimmed = body.trim();
    if (!limit || trimmed.length <= limit) {
        return null;
    }
    let current = trimmed;
    for (let i = 0; i < attempts; i++) {
        const next = String(await ask(shortenAsk(limit), current) ?? '').trim();
        if (!next || next.length >= current.length) {
            break;
        }
        current = next;
        if (current.length <= limit) {
            break;
        }
    }
    return current === trimmed ? null : `${head}${current}`;
}
