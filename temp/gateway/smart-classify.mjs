// SPDX-License-Identifier: UNLICENSED
/** How much of the chat the Smart Pipeline classifier is allowed to see. */
export const MAX_CLASSIFY_CHARS = 8000;

function messageText(message) {
    const content = message?.content;
    if (typeof content === 'string') {
        return content;
    }
    if (Array.isArray(content)) {
        return content.map(part => (typeof part?.text === 'string' ? part.text : '')).join('\n');
    }
    return '';
}

const PRIOR_ANSWER_CHARS = 1500;

/**
 * The current user message, the previous user message, and the last assistant
 * answer. A short "fix it" stays tied to the error already found above.
 * The current message is kept whole when the text exceeds the limit.
 */
export function smartClassifierInput(body) {
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    let lastUser = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]?.role === 'user' && messageText(messages[i]).trim()) {
            lastUser = i;
            break;
        }
    }
    if (lastUser < 0) {
        return '';
    }
    const current = messageText(messages[lastUser]).trim().slice(0, MAX_CLASSIFY_CHARS);
    const earlier = messages.slice(0, lastUser);
    const priorUser = earlier.findLast(message => message?.role === 'user' && messageText(message).trim());
    const priorAssistant = earlier.findLast(message => message?.role === 'assistant' && messageText(message).trim());
    const parts = [];
    if (priorUser) {
        parts.push(messageText(priorUser).trim());
    }
    if (priorAssistant) {
        parts.push(messageText(priorAssistant).trim().slice(0, PRIOR_ANSWER_CHARS));
    }
    parts.push(current);
    let text = parts.join('\n');
    if (text.length <= MAX_CLASSIFY_CHARS) {
        return text;
    }
    return current;
}
