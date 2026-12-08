import { injectable } from '@theia/core/shared/inversify';
import { createHmac } from 'crypto';

/** The gateway waits up to its own upstream timeout (60 s) for a model test. */
const REQUEST_TIMEOUT_MS = 90_000;

export class SupportRateLimitError extends Error {
    constructor(readonly retryAfterSec: number) {
        super(`Too many support requests. Please try again in ${retryAfterSec} seconds.`);
    }
}

/**
 * Client of the LLM Gateway admin API.
 *
 * The admin key never leaves this process: the browser talks to the Medoed
 * backend with its session cookie, and only this class adds the key. It is
 * read from the environment once and is never logged or returned to a caller.
 */
@injectable()
export class GatewayAdminService {

    protected readonly baseUrl = (process.env.GATEWAY_ADMIN_URL ?? 'http://llm-gateway:8080').replace(/\/+$/, '');
    protected readonly key = process.env.GATEWAY_ADMIN_KEY ?? '';

    /** Origin of the gateway on the compose network; the AI route forwards to it. */
    get url(): string {
        return this.baseUrl;
    }

    /** Public model list and Smart Pipeline defaults exposed by `/v1/models` (requires no admin key). */
    async getPublicModels(): Promise<{
        data?: Array<{ id?: string; displayName?: string; active?: boolean; showByDefault?: boolean }>;
        picker?: Record<string, boolean>;
        smartPipeline?: {
            enabled?: boolean;
            allowedModels?: string[];
            defaults?: { scout?: string; prep?: string; final?: string };
        };
    }> {
        try {
            const response = await fetch(`${this.baseUrl}/v1/models`, {
                method: 'GET',
                redirect: 'error',
                signal: AbortSignal.timeout(10_000)
            });
            if (!response.ok) {
                return {};
            }
            return await response.json() as {
                data?: Array<{ id?: string; displayName?: string; active?: boolean; showByDefault?: boolean }>;
                picker?: Record<string, boolean>;
                smartPipeline?: {
                    enabled?: boolean;
                    allowedModels?: string[];
                    defaults?: { scout?: string; prep?: string; final?: string };
                };
            };
        } catch {
            return {};
        }
    }

    /**
     * Proof that a request belongs to `userId`: the gateway bills the user named in
     * `x-medoed-user` only when this signature (made with the shared admin key) matches.
     */
    signUser(userId: string): string {
        return this.key ? createHmac('sha256', this.key).update(`medoed-user:${userId}`).digest('hex') : '';
    }

    billingOf(userId: string): Promise<unknown> {
        return this.call('GET', `/admin/billing/accounts/${encodeURIComponent(userId)}`);
    }

    paymentQuote(amountUsd: unknown): Promise<unknown> {
        return this.call('POST', '/admin/billing/payments/quote', { amountUsd });
    }

    createPayment(userId: string, amountUsd: unknown, amountRub: unknown, id: unknown, email: unknown): Promise<unknown> {
        return this.call('POST', '/admin/billing/payments/create', { userId, amountUsd, amountRub, id, email });
    }

    paymentStatus(userId: string, id: unknown): Promise<unknown> {
        return this.call('POST', '/admin/billing/payments/status', { userId, id });
    }

    paymentHistory(userId: string): Promise<unknown> {
        return this.call('POST', '/admin/billing/payments/history', { userId });
    }

    paymentNotification(paymentId: unknown, orderId: unknown): Promise<unknown> {
        return this.call('POST', '/admin/billing/payments/notification', { paymentId, orderId });
    }

    billingAccounts(): Promise<unknown> {
        return this.call('GET', '/admin/billing/accounts');
    }

    topUp(userId: string, amountUsd: string, note: string, actor: string, idempotencyKey?: string): Promise<unknown> {
        return this.call('POST', '/admin/billing/topup', { userId, amountUsd, note, actor, idempotencyKey });
    }

    billingHistory(query: { userId?: string; actor?: string; before?: string }): Promise<unknown> {
        const params = new URLSearchParams();
        for (const [key, value] of Object.entries(query)) {
            if (value) {
                params.set(key, value);
            }
        }
        return this.call('GET', '/admin/billing/history?' + params.toString());
    }

    blog(body: unknown): Promise<unknown> {
        return this.call('POST', '/admin/blog', body);
    }

    support(body: unknown): Promise<unknown> {
        return this.call('POST', '/admin/support', body);
    }

    getConfig(): Promise<unknown> {
        return this.call('GET', '/admin/config');
    }

    saveConfig(config: unknown): Promise<unknown> {
        return this.call('PUT', '/admin/config', config);
    }

    testModel(model: string, free = false): Promise<unknown> {
        return this.call('POST', '/admin/test', { model, free });
    }

    classify(text: string): Promise<unknown> {
        return this.call('POST', '/admin/classify', { text });
    }

    /** One tiny request per provider host, model and classifier; the gateway bounds the run at about 75 s. */
    checkAll(text: string): Promise<unknown> {
        return this.call('POST', '/admin/check', { text });
    }

    /** In/Out prices from each provider's model catalog. Keys stay on the gateway. */
    refreshPrices(): Promise<unknown> {
        return this.call('POST', '/admin/prices', {});
    }

    /** Final USD per 1M for active models. Fees are already inside the two numbers. */
    priceList(): Promise<unknown> {
        return this.call('GET', '/admin/price-list');
    }

    protected async call(method: string, path: string, body?: unknown): Promise<unknown> {
        if (!this.key) {
            throw new Error('The gateway admin key is not configured on this server '
                + '(create ~/.config/medoed/gateway.env and re-create the services).');
        }
        let response: Response;
        try {
            response = await fetch(`${this.baseUrl}${path}`, {
                method,
                headers: {
                    authorization: `Bearer ${this.key}`,
                    ...(body === undefined ? {} : { 'content-type': 'application/json' })
                },
                body: body === undefined ? undefined : JSON.stringify(body),
                redirect: 'error',
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
            });
        } catch {
            throw new Error('The gateway did not answer. Check that the llm-gateway service is running.');
        }
        const text = await response.text();
        let data: unknown;
        try {
            data = JSON.parse(text);
        } catch {
            data = undefined;
        }
        if (!response.ok) {
            const errorCode = (data as { error?: { code?: unknown } } | undefined)?.error?.code;
            const retryAfter = response.headers.get('retry-after');
            if (path === '/admin/support' && response.status === 429 && errorCode === 'support_rate_limited'
                && retryAfter && /^[1-9][0-9]*$/.test(retryAfter)) {
                const seconds = Number(retryAfter);
                if (Number.isSafeInteger(seconds)) throw new SupportRateLimitError(seconds);
            }
            throw new Error(this.messageOf(data) ?? `The gateway answered ${response.status}.`);
        }
        return data;
    }

    protected messageOf(data: unknown): string | undefined {
        const error = (data as { error?: { message?: unknown; code?: unknown } } | undefined)?.error;
        if (error?.code === 'admin_disabled') {
            return 'The gateway admin API is disabled: GATEWAY_ADMIN_KEY is missing or shorter than 24 characters in the gateway container.';
        }
        return typeof error?.message === 'string' ? error.message : undefined;
    }
}
