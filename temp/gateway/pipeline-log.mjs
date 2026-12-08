import { AsyncLocalStorage } from 'node:async_hooks';
import { maskSecrets } from './secret-mask.mjs';

const traceContext = new AsyncLocalStorage();

export function withTrace(sink, callback) {
    return traceContext.run({ sink }, callback);
}

export function setTraceUser(user) {
    const context = traceContext.getStore();
    if (context) context.chat = chatFolder(user);
}

export function traceEnabled() {
    return Boolean(traceContext.getStore()?.sink);
}

function emitTrace(kind, body) {
    const context = traceContext.getStore();
    if (context?.sink && context.chat && context.chat.session !== 'unknown' && context.chat.request !== 'unknown') {
        context.sink({ kind, ...context.chat, body });
    }
}

function clip(value) {
    const text = maskSecrets(String(value ?? '')).replace(/\s+/g, ' ').trim();
    if (text.length <= 2000) {
        return text;
    }
    return `${text.slice(0, 2000)}…`;
}

function safeSegment(value) {
    const text = String(value || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
    return text || 'unknown';
}

/** `medoed:<session>:<request>` from the IDE. The request id is the last segment. */
export function chatFolder(tag) {
    const raw = String(tag || '');
    if (!raw.startsWith('medoed:') || !raw.includes(':', 7)) {
        return { session: 'unknown', request: 'unknown' };
    }
    const rest = raw.slice('medoed:'.length);
    const cut = rest.lastIndexOf(':');
    return {
        session: safeSegment(rest.slice(0, cut)),
        request: safeSegment(rest.slice(cut + 1))
    };
}

export function providerRequestShape(payload) {
    const messages = Array.isArray(payload?.messages) ? payload.messages : [];
    const valueType = value => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    return {
        messageCount: messages.length,
        messages: messages.slice(0, 2000).map((message, index) => {
            const content = message?.content;
            const role = ['system', 'developer', 'user', 'assistant', 'tool'].includes(message?.role) ? message.role : 'other';
            const result = { index, role, contentType: valueType(content) };
            if (Array.isArray(content)) {
                result.partCount = content.length;
                result.parts = content.slice(0, 1000).map((part, partIndex) => {
                    const type = ['text', 'image_url', 'input_audio', 'refusal'].includes(part?.type) ? part.type : 'other';
                    const item = { index: partIndex, type };
                    if (type === 'text') {
                        item.textType = Object.hasOwn(part, 'text') ? valueType(part.text) : 'missing';
                        if (typeof part.text === 'string') item.textLength = part.text.length;
                    }
                    return item;
                });
            } else if (typeof content === 'string') {
                result.contentLength = content.length;
            }
            return result;
        })
    };
}

export function providerErrorLog({ user, route, phase, status, message, shape } = {}) {
    if (!traceEnabled()) return;
    const { session, request } = chatFolder(user);
    let errorMessage = message;
    if (phase === 'http' && typeof message === 'string') {
        try {
            const parsed = JSON.parse(message);
            errorMessage = parsed?.error?.message ?? parsed?.message ?? parsed?.error ?? message;
        } catch {
            errorMessage = message;
        }
    }
    const category = typeof errorMessage === 'string' && /text content parts must carry a string ["']?text/i.test(errorMessage)
        ? 'invalid_text_part' : 'other';
    const row = {
        t: new Date().toISOString(),
        phase,
        status: Number.isInteger(status) ? status : null,
        model: route?.id || '',
        provider: route?.providerName || '',
        category,
        requestShape: shape
    };
    emitTrace('upstream-error', row);
    pipelineLog('upstream-error', { session, chat: request, phase, status: row.status, model: row.model, provider: row.provider, category });
}

function messageView(message) {
    const content = message?.content ?? '';
    const view = {
        role: message?.role || '',
        content: typeof content === 'string' ? maskSecrets(content) : JSON.parse(maskSecrets(JSON.stringify(content)))
    };
    if (message?.tool_call_id) {
        view.tool_call_id = message.tool_call_id;
    }
    if (message?.name) {
        view.name = message.name;
    }
    if (Array.isArray(message?.tool_calls)) {
        view.tool_calls = JSON.parse(maskSecrets(JSON.stringify(message.tool_calls)));
    }
    return view;
}

/**
 * Emits the transformed prompt to the request-local trace sink.
 */
export function promptLog({ role, mode, model, user, messages } = {}) {
    if (!traceEnabled()) return '';
    const list = Array.isArray(messages) ? messages.map(messageView) : [];
    const body = {
        t: new Date().toISOString(),
        role: role || '',
        mode: mode || '',
        model: model || '',
        messages: list
    };
    emitTrace('prompt', body);
    pipelineLog('prompt', { role: role || '', mode: mode || '', messages: list.length });
    return '';
}

function isShellCall(name) {
    return /shell|exec|run_in_terminal/i.test(name);
}

function isWriteCall(name) {
    return /write|replace|edit|create/i.test(name) && !/todo/i.test(name);
}

function brief(value, limit) {
    const text = maskSecrets(String(value ?? '')).replace(/\s+/g, ' ').trim();
    return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

function toolResultStatus(content) {
    if (content == null || (typeof content === 'string' && !content.trim())) {
        return 'empty';
    }
    if (Array.isArray(content)) {
        return content.every(part => part?.type === 'text' && typeof part.text === 'string' && !part.text.trim())
            ? 'empty' : 'ok';
    }
    let value = content;
    if (typeof content === 'string' && content.trimStart().startsWith('{')) {
        try {
            value = JSON.parse(content);
        } catch {
            // File contents may start with a brace without being JSON.
            return 'ok';
        }
    }
    return value?.error || value?.isError === true ? 'error' : 'ok';
}

/**
 * Only ids, no contents: which calls the last assistant turns asked for and which tool replies arrived.
 * Tells a lost reply (id absent) from a reply stored under another id (id present but unexpected).
 */
export function continuationIds(messages) {
    const received = [];
    const asked = [];
    if (!Array.isArray(messages)) {
        return { asked, received };
    }
    let index = messages.length - 1;
    for (; messages[index]?.role === 'tool'; index--) {
        received.unshift(typeof messages[index].tool_call_id === 'string' ? messages[index].tool_call_id : null);
    }
    for (; messages[index]?.role === 'assistant' && Array.isArray(messages[index].tool_calls) && messages[index].tool_calls.length; index--) {
        asked.unshift(...messages[index].tool_calls.map(call => call?.id ?? null));
    }
    return { asked, received };
}

/** Inspect the incoming continuation, not unanswered calls in earlier turns. */
export function traceToolContinuation({ model, user, messages }) {
    if (!Array.isArray(messages)) {
        return [];
    }
    const replies = new Map();
    let index = messages.length - 1;
    for (; messages[index]?.role === 'tool'; index--) {
        const message = messages[index];
        if (!replies.has(message.tool_call_id)) {
            replies.set(message.tool_call_id, message);
        }
    }
    const { session, request } = chatFolder(user);
    const missing = [];
    // Theia can send one assistant message per call, including parallel calls.
    for (; messages[index]?.role === 'assistant'; index--) {
        const calls = messages[index].tool_calls;
        if (!Array.isArray(calls) || calls.length === 0) {
            break;
        }
        for (const call of calls) {
            if (typeof call?.id !== 'string' || !call.id) {
                continue;
            }
            const reply = replies.get(call.id);
            const status = reply ? toolResultStatus(reply.content) : 'missing';
            pipelineLog('tool-receipt', { session, chat: request, model, tool_call_id: call.id, tool: call.function?.name || '', status });
            if (!reply) {
                missing.push(call.id);
            }
        }
    }
    return missing;
}

/**
 * What happened since the previous model call: the last assistant turn (text and tool calls)
 * and the result the client returned for each call. Short, so the trace can be read without the project.
 */
export function stepLog({ role, mode, user, messages } = {}) {
    if (!traceEnabled() || !Array.isArray(messages)) {
        return;
    }
    const lastAssistant = messages.map(message => message?.role).lastIndexOf('assistant');
    if (lastAssistant < 0) {
        return;
    }
    const assistant = messages[lastAssistant];
    const calls = new Map();
    const done = [];
    for (const call of Array.isArray(assistant.tool_calls) ? assistant.tool_calls : []) {
        const name = call?.function?.name || '';
        const id = call?.id || null;
        const wide = isWriteCall(name) || isShellCall(name);
        const entry = {
            tool_call_id: id,
            call: name,
            args: brief(call?.function?.arguments, wide ? 1900 : 400),
            result: null,
            resultStatus: 'missing'
        };
        if (id) {
            calls.set(id, entry);
        }
        done.push(entry);
    }
    for (const message of messages.slice(lastAssistant + 1)) {
        if (message?.role !== 'tool') {
            continue;
        }
        const id = message.tool_call_id || null;
        const pending = calls.get(id);
        const entry = pending?.resultStatus === 'missing' ? pending : {
            tool_call_id: id,
            call: pending?.call || message.name || '',
            args: '',
            unmatched: true
        };
        const content = message.content;
        const text = typeof content === 'string' ? content : JSON.stringify(content);
        entry.resultStatus = toolResultStatus(content);
        entry.result = brief(text, /shell|exec|run/i.test(entry.call) ? 800 : 400);
        if (entry.unmatched) {
            done.push(entry);
        }
    }
    for (const item of done) {
        const shell = isShellCall(item.call);
        if (!isWriteCall(item.call) && !shell) {
            continue;
        }
        const target = /"path"\s*:\s*"([^"]+)"/.exec(item.args)?.[1] || '';
        pipelineLog(shell ? 'shell' : 'write', {
            role: role || '',
            chat: chatFolder(user).request,
            tool_call_id: item.tool_call_id,
            call: item.call,
            path: target,
            replacements: (item.args.match(/"oldContent"/g) || []).length,
            result: item.result,
            resultStatus: item.resultStatus
        });
    }
    pipelineLog('step', {
        role: role || '',
        mode: mode || '',
        chat: chatFolder(user).request,
        said: brief(typeof assistant.content === 'string' ? assistant.content : '', 300),
        done
    });
}

export function pipelineLog(event, fields = {}) {
    if (!traceEnabled()) return;
    const row = { t: new Date().toISOString(), event };
    for (const [key, value] of Object.entries(fields)) {
        row[key] = typeof value === 'string' ? clip(value) : value;
    }
    emitTrace('pipeline', row);
}
