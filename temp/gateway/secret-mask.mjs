// SPDX-License-Identifier: UNLICENSED
/**
 * Masks secret values (API keys, tokens, passwords) in text. Used for the prompt/step logs and for
 * tool results before they go to the model, so a key that leaked into command output stays out of both.
 */
const MASK = '***';

const NAMED_VALUE = /((?:api[_-]?key|apikey|x-api-key|secret|client[_-]?secret|access[_-]?token|refresh[_-]?token|token|password|passwd|authorization)["']?\s*[:=]\s*["']?(?:(?:Bearer|Basic)\s+)?)(?!\*\*\*|Bearer\b|Basic\b)([^\s"'\\,;&]{6,})/gi;
const BEARER = /(Bearer\s+)(?!\*\*\*)[A-Za-z0-9._~+/=-]{12,}/gi;
const URL_PARAM = /([?&](?:api[_-]?key|apikey|access_token|token|key)=)(?!\*\*\*)[^&\s"'\\]+/gi;

export function maskSecrets(text) {
    if (typeof text !== 'string' || text.length === 0) {
        return text;
    }
    return text
        .replace(BEARER, `$1${MASK}`)
        .replace(URL_PARAM, `$1${MASK}`)
        .replace(NAMED_VALUE, `$1${MASK}`);
}

/** Masks the text content of tool results only; the assistant's own calls and user text stay as they are. */
export function maskToolResults(messages) {
    if (!Array.isArray(messages)) {
        return messages;
    }
    let changed = false;
    const next = messages.map(message => {
        if (message?.role !== 'tool' || typeof message.content !== 'string') {
            return message;
        }
        const content = maskSecrets(message.content);
        if (content === message.content) {
            return message;
        }
        changed = true;
        return { ...message, content };
    });
    return changed ? next : messages;
}
