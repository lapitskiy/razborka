// SPDX-License-Identifier: UNLICENSED
/**
 * Context saving mode: old, long tool results are cut to their head and tail.
 * The cut depends only on the message position and is moved forward in batches, so the
 * already sent prefix stays byte-identical between steps and the provider cache keeps working.
 */
export const CONTEXT_MODES = {
    full: null,
    balanced: { window: 10, minLength: 2000, keep: 800 },
    // argsMinLength: old tool_calls arguments longer than this get their long string fields replaced by a marker.
    eco: { window: 5, minLength: 1000, keep: 400, argsMinLength: 500 }
};
const BATCH = 5;
const ARG_FIELD_KEEP = 200;

/** Keeps arguments valid JSON: short fields stay, long string fields (file bodies, diffs) become a marker. */
export function shrinkArguments(raw) {
    const marker = length => `[обрезано ${length} симв. для экономии контекста]`;
    try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object') {
            return JSON.stringify({ _cut: marker(raw.length) });
        }
        const shrink = value => {
            if (typeof value === 'string') {
                return value.length > ARG_FIELD_KEEP ? marker(value.length) : value;
            }
            if (Array.isArray(value)) {
                return value.map(shrink);
            }
            if (value && typeof value === 'object') {
                return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shrink(item)]));
            }
            return value;
        };
        return JSON.stringify(shrink(parsed));
    } catch {
        return JSON.stringify({ _cut: marker(raw.length) });
    }
}

function shrinkToolCalls(message, minLength) {
    let changed = false;
    const toolCalls = message.tool_calls.map(call => {
        const raw = call?.function?.arguments;
        if (typeof raw !== 'string' || raw.length <= minLength) {
            return call;
        }
        const shrunk = shrinkArguments(raw);
        if (shrunk.length >= raw.length) {
            return call;
        }
        changed = true;
        return { ...call, function: { ...call.function, arguments: shrunk } };
    });
    return changed ? { ...message, tool_calls: toolCalls } : message;
}

export function resolveContextMode(headerValue) {
    const wanted = String(headerValue ?? process.env.GATEWAY_CONTEXT_MODE ?? '').trim().toLowerCase();
    return Object.hasOwn(CONTEXT_MODES, wanted) ? wanted : 'balanced';
}

export function cutMiddle(text, keep) {
    const half = Math.floor(keep / 2);
    const dropped = text.length - half * 2;
    return `${text.slice(0, half)}\n[... обрезано ${dropped} симв. для экономии контекста ...]\n${text.slice(text.length - half)}`;
}

/** Returns the same array when nothing is cut, otherwise a copy with shortened old tool results. */
export function compressHistory(messages, mode = 'balanced') {
    const rule = CONTEXT_MODES[mode];
    if (!rule || !Array.isArray(messages)) {
        return messages;
    }
    const total = messages.filter(m => m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0).length;
    const boundary = Math.floor(Math.max(0, total - rule.window) / BATCH) * BATCH;
    if (boundary <= 0) {
        return messages;
    }
    let stepsBefore = 0;
    let changed = false;
    const next = messages.map(message => {
        if (message?.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
            stepsBefore++;
            if (!rule.argsMinLength || stepsBefore > boundary) {
                return message;
            }
            const shrunk = shrinkToolCalls(message, rule.argsMinLength);
            changed ||= shrunk !== message;
            return shrunk;
        }
        if (message?.role !== 'tool' || typeof message.content !== 'string' || stepsBefore > boundary) {
            return message;
        }
        if (message.content.length <= rule.minLength) {
            return message;
        }
        changed = true;
        return { ...message, content: cutMiddle(message.content, rule.keep) };
    });
    return changed ? next : messages;
}
