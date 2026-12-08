/** A model sometimes writes a tool call as text. That text is not for the chat. */

const TAG_RE = /<(\/)?(?:｜|\|)DSML(?:｜|\|)\s*([A-Za-z0-9_-]*)[^>]*>/gi;
const PARTIAL_RE = /<(?:｜|\|)?(?:D(?:S(?:M(?:L)?)?)?)?$/i;

/**
 * Complete call blocks become the visible text. An opener without its close
 * stays in `hold` so a stream can wait for the rest.
 */
export function splitLeakedToolCall(text) {
    const src = String(text || '');
    let visible = '';
    let i = 0;
    while (i < src.length) {
        TAG_RE.lastIndex = i;
        const open = TAG_RE.exec(src);
        if (!open || open[1]) {
            visible += src.slice(i);
            return { visible, hold: '' };
        }
        visible += src.slice(i, open.index);
        const stack = [open[2] || ''];
        let j = TAG_RE.lastIndex;
        let closed = false;
        while (j < src.length) {
            TAG_RE.lastIndex = j;
            const tag = TAG_RE.exec(src);
            if (!tag) {
                break;
            }
            if (!tag[1]) {
                stack.push(tag[2] || '');
            } else {
                const at = stack.lastIndexOf(tag[2] || '');
                if (at >= 0) {
                    stack.splice(at, 1);
                } else {
                    stack.pop();
                }
            }
            j = TAG_RE.lastIndex;
            if (stack.length === 0) {
                closed = true;
                break;
            }
        }
        if (!closed) {
            return { visible, hold: src.slice(open.index) };
        }
        i = j;
    }
    return { visible, hold: '' };
}

export function stripLeakedToolCall(text) {
    const split = splitLeakedToolCall(text);
    return split.visible.replace(/\n{3,}/g, '\n\n');
}

/** Streams the call out of the text and holds an opener that is still unfinished. */
export function createLeakDrain() {
    let hold = '';
    return function drain(piece, flush = false) {
        hold += piece || '';
        const partial = !flush ? hold.match(PARTIAL_RE) : null;
        const pending = partial && partial.index !== undefined ? hold.slice(partial.index) : '';
        const body = pending ? hold.slice(0, partial.index) : hold;
        const split = splitLeakedToolCall(body);
        if (flush) {
            hold = '';
            return split.visible;
        }
        hold = split.hold + pending;
        return split.visible;
    };
}
