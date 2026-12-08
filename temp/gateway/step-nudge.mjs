// SPDX-License-Identifier: UNLICENSED
/**
 * Soft slowdown for long tool loops: after SOFT_STEP calls in the current turn the model gets a
 * reminder to stop, summarize and ask the user whether to continue. Nothing is blocked.
 */
const SOFT_STEP = Number(process.env.GATEWAY_SOFT_STEP) || 30;
const CONSULT_STEP = Number(process.env.GATEWAY_CONSULT_STEP) || 15;
const REPEAT_EVERY = 10;
const CONSULT_RE = /код\s+не\s+(?:прав|меня|трог)|не\s+(?:прав(?:ь|ить)|меня(?:й|ть)|трогай)\s+код|без\s+правок|только\s+(?:посмотри|прочита|объясни)/i;

function userText(message) {
    const raw = typeof message?.content === 'string'
        ? message.content
        : Array.isArray(message?.content) ? message.content.map(part => part?.text ?? '').join('\n') : '';
    // Rule files travel inside the environment wrapper and mention "код не править" themselves.
    return raw.replace(/<workai_environment_context>[\s\S]*?<\/workai_environment_context>/g, '');
}

/** True when the last user message explicitly asks for a read-only answer. */
export function isConsultation(messages) {
    if (!Array.isArray(messages)) {
        return false;
    }
    for (let index = messages.length - 1; index >= 0; index--) {
        if (messages[index]?.role === 'user') {
            return CONSULT_RE.test(userText(messages[index]));
        }
    }
    return false;
}

export function stepsInTurn(messages) {
    if (!Array.isArray(messages)) {
        return 0;
    }
    let lastUser = -1;
    messages.forEach((message, index) => {
        if (message?.role === 'user') {
            lastUser = index;
        }
    });
    const turn = messages.slice(lastUser + 1);
    const calls = turn.filter(message => message?.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0).length;
    // Tool results survive history rewriting that may drop assistant tool_calls, so count both and take the larger.
    const results = turn.filter(message => message?.role === 'tool').length;
    return Math.max(calls, results);
}

const STUCK_WARN = 3;
const STUCK_STOP = 6;
const EMPTY_RESULT_RE = /file not found|no such file|enoent|не найден/i;

function toolText(message) {
    if (typeof message?.content === 'string') {
        return message.content;
    }
    return Array.isArray(message?.content) ? message.content.map(part => part?.text ?? '').join('') : '';
}

function isEmptyResult(message) {
    const text = toolText(message).trim();
    return text === '' || text === '[]' || (text.length < 300 && EMPTY_RESULT_RE.test(text));
}

/** How many of the latest tool results in this turn in a row came back empty or as "not found". */
export function emptyStreak(messages) {
    if (!Array.isArray(messages)) {
        return 0;
    }
    let streak = 0;
    for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        if (message?.role === 'user') {
            break;
        }
        if (message?.role !== 'tool') {
            continue;
        }
        if (!isEmptyResult(message)) {
            break;
        }
        streak++;
    }
    return streak;
}

export function stuckText(streak) {
    return `\n\n[Система: последние ${streak} вызовов инструментов подряд вернули пустой результат или «не найдено». Это ошибка чтения, а не пустой файл. Не повторяй те же вызовы с другими offset/limit. Пути указывай относительно корня воркспейса, без имени корневой папки. Если не получилось — найди файл через поиск или остановись и сообщи пользователю.]`;
}

export function stuckLimitText(streak) {
    return `\n\n[Система: ${streak} вызовов инструментов подряд вернули пустой результат. Инструменты отключены. Коротко сообщи пользователю, какой файл не удалось прочитать и по какому пути, и предложи следующий шаг.]`;
}

function appendToTail(messages, text) {
    const last = messages.length - 1;
    const tail = messages[last];
    if (tail?.role !== 'tool') {
        return messages;
    }
    const next = messages.slice();
    if (typeof tail.content === 'string') {
        next[last] = { ...tail, content: `${tail.content}${text}` };
    } else if (Array.isArray(tail.content)) {
        next[last] = { ...tail, content: [...tail.content, { type: 'text', text }] };
    } else {
        return messages;
    }
    return next;
}

export function nudgeText(steps) {
    return `\n\n[Система: в этом запросе уже ${steps} шагов с инструментами. Остановись: коротко напиши пользователю, что уже выяснено и что ещё планируешь, и спроси, продолжать ли. Новые вызовы инструментов делай только если пользователь ответит «продолжай».]`;
}

export function limitText(steps) {
    return `\n\n[Система: лимит шагов исчерпан (${steps}). Инструменты отключены. Коротко подведи итог: что сделано, что осталось, и скажи пользователю написать «продолжай», если нужно двигаться дальше.]`;
}

/** Parses the x-step-limit header; 0, junk or a missing value mean no limit. */
export function parseStepLimit(headerValue) {
    const value = Number(Array.isArray(headerValue) ? headerValue[0] : headerValue);
    return Number.isInteger(value) && value > 0 ? value : 0;
}

/**
 * Hard stop for runaway loops: once the turn has used `limit` steps the request goes out without tools,
 * so the model has to answer in text. Mutates `body`; returns true when the limit was applied.
 */
export function applyStepLimit(body, limit) {
    if (!Array.isArray(body?.messages)) {
        return false;
    }
    const steps = stepsInTurn(body.messages);
    const streak = emptyStreak(body.messages);
    const stuck = streak >= STUCK_STOP;
    if (!stuck && (!limit || steps < limit)) {
        return false;
    }
    delete body.tools;
    delete body.tool_choice;
    delete body.functions;
    delete body.function_call;
    body.messages = appendToTail(body.messages, stuck ? stuckLimitText(streak) : limitText(steps));
    return true;
}

/** Returns messages with the reminder appended to the last tool result, or the same array when no nudge is due. */
export function withStepNudge(messages) {
    const streak = emptyStreak(messages);
    if (streak >= STUCK_WARN && streak < STUCK_STOP) {
        return appendToTail(messages, stuckText(streak));
    }
    const steps = stepsInTurn(messages);
    const soft = isConsultation(messages) ? Math.min(CONSULT_STEP, SOFT_STEP) : SOFT_STEP;
    if (steps < soft || (steps - soft) % REPEAT_EVERY !== 0) {
        return messages;
    }
    return appendToTail(messages, nudgeText(steps));
}
