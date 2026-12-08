// SPDX-License-Identifier: UNLICENSED
/**
 * Per-account request limiter for the gateway: a sliding one-minute window and a
 * cap on simultaneous requests. State is in memory (the gateway is one process);
 * a limit of 0 disables that check. Rejected requests never reach the provider,
 * so they are not billed.
 */
const WINDOW_MS = 60_000;

export function createRateLimiter(now = () => Date.now()) {
    const hits = new Map();
    const active = new Map();

    function prune(userId, time) {
        const list = (hits.get(userId) ?? []).filter(stamp => time - stamp < WINDOW_MS);
        if (list.length) {
            hits.set(userId, list);
        } else {
            hits.delete(userId);
        }
        return list;
    }

    return {
        /**
         * Takes one request slot, or explains the refusal. On success the caller
         * must call `release()` exactly once when the request is finished.
         */
        acquire(userId, { requestsPerMinute = 0, maxConcurrent = 0 } = {}) {
            const time = now();
            const list = prune(userId, time);
            const running = active.get(userId) ?? 0;
            if (requestsPerMinute > 0 && list.length >= requestsPerMinute) {
                const retryAfterSec = Math.max(1, Math.ceil((list[0] + WINDOW_MS - time) / 1000));
                return { ok: false, reason: 'rate', retryAfterSec };
            }
            if (maxConcurrent > 0 && running >= maxConcurrent) {
                return { ok: false, reason: 'concurrency', retryAfterSec: 2 };
            }
            list.push(time);
            hits.set(userId, list);
            active.set(userId, running + 1);
            let released = false;
            return {
                ok: true,
                release() {
                    if (released) {
                        return;
                    }
                    released = true;
                    const left = (active.get(userId) ?? 1) - 1;
                    if (left > 0) {
                        active.set(userId, left);
                    } else {
                        active.delete(userId);
                    }
                }
            };
        }
    };
}
