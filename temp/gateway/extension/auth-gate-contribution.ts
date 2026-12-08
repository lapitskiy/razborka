import { injectable, inject } from '@theia/core/shared/inversify';
import { BackendApplicationContribution, EarlyExpressMiddleware } from '@theia/core/lib/node/backend-application';
import type * as express from 'express';
import type { IncomingMessage, Server } from 'http';
import type { Duplex } from 'stream';
import { existsSync } from 'fs';
import { join } from 'path';
import { AuthService } from './auth-service';
import { launcherPage } from './launcher-page';
import { isLegalPath, legalPage } from './legal-pages';
import { isLauncherLang, LAUNCHER_LANG_COOKIE, langFromCookie } from './launcher-i18n';
import { LOCAL_AGENT_PATH, LOCAL_PROXY_PREFIX } from '../common/local-agent-protocol';
import { REMOTE_PROXY_PREFIX } from '../common/remote-ssh-protocol';
import { AI_COMPLETIONS_PATH, AI_MODELS_PATH, AI_SMART_PIPELINE_PATH, AI_TOKEN_PATH } from '../common/ai-gateway-protocol';
import { APP_CALLBACK_PATH } from './app-auth-logic';

/** Exact launcher API routes; each handler validates its own session or credentials. */
const PUBLIC_AUTH_PATHS = new Set([
    '/auth/login',
    '/auth/logout',
    '/auth/api/presence',
    '/auth/api/github-identity',
    '/auth/api/read-web-dom',
    '/auth/api/local/pairing',
    '/auth/api/local/open',
    '/auth/api/local/status',
    '/auth/api/local/add',
    '/auth/api/local/remove',
    '/auth/api/local/reset',
    '/auth/api/security/status',
    '/auth/api/security/pin',
    '/auth/api/security/reset',
    '/auth/api/remote/projects',
    '/auth/api/remote/save',
    '/auth/api/remote/remove',
    '/auth/api/remote/stop',
    '/auth/api/remote/connect',
    AI_TOKEN_PATH,
    AI_SMART_PIPELINE_PATH,
    '/auth/api/finance',
    '/auth/api/payments/quote',
    '/auth/api/payments/create',
    '/auth/api/payments/status',
    '/auth/api/payments/history',
    '/auth/api/payments/yookassa/webhook',
    '/auth/api/price',
    '/auth/api/support/report',
    '/auth/api/support',
    '/auth/api/app/exchange'
    ]);
/**
 * The AI route called by the runtime backend. It has no browser cookie, so the
 * handler checks its own Bearer token; any other `/ai/` path stays closed.
 */
const AI_ROUTES = new Set([
    `POST ${AI_COMPLETIONS_PATH}`,
    `GET ${AI_MODELS_PATH}`
]);
const PUBLIC_AGENT_PATHS = new Set([
    `${LOCAL_AGENT_PATH}/bootstrap.sh`,
    `${LOCAL_AGENT_PATH}/install.ps1`,
    `${LOCAL_AGENT_PATH}/runtime`,
    `${LOCAL_AGENT_PATH}/ping`
]);
/** The hidden gateway admin surface: exact `METHOD path` pairs, and only for administrators. */
const ADMIN_ROUTES = new Set([
    'GET /admin',
    'GET /admin/api/config',
    'PUT /admin/api/config',
    'POST /admin/api/test',
    'POST /admin/api/classify',
    'POST /admin/api/check',
    'POST /admin/api/prices',
    'GET /admin/api/billing',
    'GET /admin/api/billing/history',
    'POST /admin/api/billing/topup',
    'GET /admin/api/support',
    'POST /admin/api/support',
    'GET /admin/api/app-version',
    'PUT /admin/api/app-version'
    ]);
const ACME_CHALLENGE_PREFIX = '/.well-known/acme-challenge/';
/** The SSH connection form, a separate page opened from the launcher. */
const CONNECT_PATH = '/connect';
const SSH_CREATE_PATH = '/connect/create';
/** The user's finance page (balance, spending, usage by model). */
const FINANCE_PATH = '/finance';
const LANGUAGE_PATH = '/language';
/** Model price list. The table is a placeholder until prices are published. */
const PRICE_PATH = '/price';
/** The Local Agent page, moved out of the launcher home (`/local-agent` is the agent's own route). */
const LOCAL_PAGE_PATH = '/local-setup';
const LOCAL_CONNECT_PATH = '/local-connect';
/** The brand logo shown in the launcher menu; the file lives in theia-app/static/branding. */
const BRANDING_FILES: Record<string, string> = {
    '/branding/logo_trns.png': 'logo_trns.png',
    '/favicon.ico': 'favicon.ico'
};
const BRANDING_DIR = join(process.env.MEDOED_THEIA_HOME ?? '/opt/theia', 'static', 'branding');

/**
 * Server side access control for the public Medoed origin.
 *
 * Rules, applied before any Theia handler:
 *  - `/` serves the launcher, never the Cloud workspace;
 *  - `/connect` serves the SSH form to a signed-in user and sends everyone
 *    else back to the sign-in page;
 *  - the admin routes pass only for an administrator; for everyone else they
 *    are treated like any other unknown path, so `/admin` cannot be probed;
 *  - `/local/` and `/remote-ssh/` need a signed-in session, and the proxies
 *    additionally check that the session belongs to that user;
 *  - `/auth/api/` and `/admin/api/` answer a JSON 401 for a missing session,
 *    so browser clients get a clear "sign in again" instead of an HTML page;
 *  - exactly two `/ai/v1` routes are public at the gate because the runtime
 *    backend calls them without a cookie; their handler requires the Bearer
 *    token issued to a signed-in page, and every other `/ai/` path is refused;
 *  - every other path of the central Theia backend is refused, so file,
 *    terminal and process services cannot be reached even with a valid cookie;
 *  - the agent socket keeps its own pairing token.
 *
 * This is enforcement on the backend, not a hidden button in the UI.
 */
@injectable()
export class AuthGateContribution implements BackendApplicationContribution {

    @inject(EarlyExpressMiddleware)
    protected readonly earlyMiddleware!: EarlyExpressMiddleware;

    @inject(AuthService)
    protected readonly auth!: AuthService;

    /**
     * The gate protects the central server only. A runtime that was shipped to
     * the user's host (Remote SSH, Local Agent) carries the same backend but
     * has no accounts and no Medoed session cookie; gating it would answer
     * `/files` (Download) with a redirect to the launcher page. The central
     * image always ships the runtime tarball, so it stays gated even if no
     * account is configured.
     */
    protected isCentral(): boolean {
        return this.auth.enabled
            || existsSync(process.env.MEDOED_REMOTE_RUNTIME_TARBALL ?? '/opt/theia/remote-runtime.tar.gz');
    }

    initialize(): void {
        if (!this.isCentral()) {
            return;
        }
        this.earlyMiddleware.handlers.push((request, response, next) => {
            const path = this.pathOf(request);
            if (isLegalPath(path) && (request.method === 'GET' || request.method === 'HEAD')) {
                this.sendPage(response, legalPage(path, langFromCookie(request.headers?.cookie)));
                return;
            }
            const brandingFile = BRANDING_FILES[path];
            if (brandingFile && (request.method === 'GET' || request.method === 'HEAD')) {
                response.sendFile(join(BRANDING_DIR, brandingFile), error => {
                    if (error && !response.headersSent) {
                        response.status(404).end();
                    }
                });
                return;
            }
            if (this.isPublic(path, request.method ?? 'GET')) {
                next();
                return;
            }
            const session = this.auth.authenticate(request);
            if (session) {
                const renewed = this.auth.refreshedCookie(request);
                if (renewed) {
                    response.setHeader('set-cookie', renewed);
                }
            }
            if (path === '/auth/api/session-check' && request.method === 'GET') {
                if (!session) {
                    this.unauthorized(response);
                } else {
                    response.writeHead(204, { 'cache-control': 'no-store' });
                    response.end();
                }
                return;
            }
            if (path === LANGUAGE_PATH || path === `${LANGUAGE_PATH}/`) {
                this.serveLanguage(request, response);
                return;
            }
            if (path === '/' || path === '/index.html') {
                this.serveLauncher(request, response, session?.userId);
                return;
            }
            if (path === CONNECT_PATH || path === `${CONNECT_PATH}/`) {
                if (!session) {
                    this.redirectToLogin(request, response);
                    return;
                }
                this.serveConnect(request, response, session.userId);
                return;
            }
            if (path === SSH_CREATE_PATH || path === `${SSH_CREATE_PATH}/`) {
                if (!session) {
                    this.redirectToLogin(request, response);
                    return;
                }
                this.sendPage(response, launcherPage({ userId: session.userId, lang: langFromCookie(request.headers?.cookie), isAdmin: this.auth.isAdmin(session.userId), view: 'ssh-create' }));
                return;
            }
            if (path === LOCAL_CONNECT_PATH || path === `${LOCAL_CONNECT_PATH}/`) {
                if (!session) {
                    this.redirectToLogin(request, response);
                    return;
                }
                this.sendPage(response, launcherPage({ userId: session.userId, lang: langFromCookie(request.headers?.cookie), isAdmin: this.auth.isAdmin(session.userId), view: 'local-connect' }));
                return;
            }
            if (path === LOCAL_PAGE_PATH || path === `${LOCAL_PAGE_PATH}/`) {
                if (!session) {
                    this.redirectToLogin(request, response);
                    return;
                }
                this.sendPage(response, launcherPage({ userId: session.userId, lang: langFromCookie(request.headers?.cookie), isAdmin: this.auth.isAdmin(session.userId), view: 'local' }));
                return;
            }
            if (path === '/profile' || path === '/profile/' || path === '/profile/security' || path === '/profile/security/') {
                if (!session) {
                    this.redirectToLogin(request, response);
                    return;
                }
                this.sendPage(response, launcherPage({ userId: session.userId, lang: langFromCookie(request.headers?.cookie), isAdmin: this.auth.isAdmin(session.userId), view: 'profile' }));
                return;
            }
            if (path === FINANCE_PATH || path === `${FINANCE_PATH}/`) {
                if (!session) {
                    this.redirectToLogin(request, response);
                    return;
                }
                this.sendPage(response, launcherPage({ userId: session.userId, lang: langFromCookie(request.headers?.cookie), isAdmin: this.auth.isAdmin(session.userId), view: 'finance' }));
                return;
            }
            if (path === PRICE_PATH || path === `${PRICE_PATH}/`) {
                if (!session) {
                    this.redirectToLogin(request, response);
                    return;
                }
                this.sendPage(response, launcherPage({ userId: session.userId, lang: langFromCookie(request.headers?.cookie), isAdmin: this.auth.isAdmin(session.userId), view: 'price' }));
                return;
            }
            if (session && this.auth.isAdmin(session.userId) && this.isAdminRoute(path, request.method ?? 'GET')) {
                next();
                return;
            }
            if (!session && this.isApiPath(path)) {
                this.unauthorized(response);
                return;
            }
            if (this.isWorkspacePath(path)) {
                if (!session) {
                    this.redirectToLogin(request, response);
                    return;
                }
                next();
                return;
            }
            if (!session) {
                this.redirectToLogin(request, response);
                return;
            }
            // No configuration flag can enable user access to the central
            // filesystem, terminal or process services.
            this.deny(response, path);
        });
    }

    onStart(server: Server): void {
        if (!this.isCentral()) {
            return;
        }
        // The HTTP gate runs in Theia's supported early Express middleware.
        // Keep the raw server hook only for upgrades, before proxy handlers.
        server.prependListener('upgrade', (request: IncomingMessage, socket: Duplex) => {
            const path = this.pathOf(request);
            if (path === LOCAL_AGENT_PATH) {
                return;
            }
            if (path.startsWith(LOCAL_PROXY_PREFIX) || path.startsWith(REMOTE_PROXY_PREFIX)) {
                if (this.auth.authenticate(request)) {
                    return;
                }
                this.rejectUpgrade(socket, '401 Unauthorized');
                return;
            }
            this.rejectUpgrade(socket, '403 Forbidden');
        });
    }

    protected pathOf(request: IncomingMessage): string {
        return (request.url ?? '/').split('?')[0];
    }

    protected isPublic(path: string, method: string): boolean {
        const verb = method.toUpperCase();
        if (path === '/healthz' || path.startsWith(ACME_CHALLENGE_PREFIX)) {
            return verb === 'GET' || verb === 'HEAD';
        }
        // Social sign-in: every handler validates its own state, signature or secret.
        if (path.startsWith('/auth/oauth/')) {
            return verb === 'GET' || verb === 'POST';
        }
        // Android App Links verification is a public JSON document; the
        // handler answers 404 unless the operator configured it.
        if (path === '/.well-known/assetlinks.json') {
            return verb === 'GET';
        }
        // Browser fallback for the app hand-off; the handler never uses the
        // one-time code itself and never opens a browser session.
        if (path === APP_CALLBACK_PATH) {
            return verb === 'GET';
        }
        if (PUBLIC_AUTH_PATHS.has(path)) {
            return verb === 'POST';
        }
        if (AI_ROUTES.has(`${verb} ${path}`)) {
            return true;
        }
        return PUBLIC_AGENT_PATHS.has(path) && verb === 'GET';
    }

    protected isAdminRoute(path: string, method: string): boolean {
        const normalized = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
        return ADMIN_ROUTES.has(`${method.toUpperCase()} ${normalized}`);
    }

    protected isWorkspacePath(path: string): boolean {
        return path === LOCAL_PROXY_PREFIX || path.startsWith(`${LOCAL_PROXY_PREFIX}/`)
            || path === REMOTE_PROXY_PREFIX || path.startsWith(`${REMOTE_PROXY_PREFIX}/`);
    }

    /** `/language` lists the other languages; `/language?set=xx` stores the choice and returns to the launcher. */
    protected serveLanguage(request: IncomingMessage, response: express.Response): void {
        const url = new URL(request.url ?? '/', 'http://localhost');
        const set = url.searchParams.get('set');
        if (set !== null) {
            if (!isLauncherLang(set)) {
                response.writeHead(302, { location: '/language' });
                response.end();
                return;
            }
            response.writeHead(302, {
                location: '/',
                'set-cookie': `${LAUNCHER_LANG_COOKIE}=${set}; Path=/; Max-Age=31536000; SameSite=Lax`
            });
            response.end();
            return;
        }
        this.sendPage(response, launcherPage({ lang: langFromCookie(request.headers?.cookie), view: 'more-languages' }));
    }

    protected serveLauncher(request: IncomingMessage, response: express.Response, userId: string | undefined): void {
        this.sendPage(response, launcherPage({ userId, lang: langFromCookie(request.headers?.cookie), isAdmin: userId ? this.auth.isAdmin(userId) : false }));
    }

    /** The separate SSH form page; only a signed-in user ever gets here. */
    protected serveConnect(request: IncomingMessage, response: express.Response, userId: string): void {
        this.sendPage(response, launcherPage({ userId, lang: langFromCookie(request.headers?.cookie), isAdmin: this.auth.isAdmin(userId), view: 'connect' }));
    }

    protected sendPage(response: express.Response, body: string): void {
        response.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'content-length': String(Buffer.byteLength(body)),
            'cache-control': 'no-store'
        });
        response.end(body);
    }

    protected redirectToLogin(_request: IncomingMessage, response: express.Response): void {
        response.writeHead(302, { location: '/', 'cache-control': 'no-store' });
        response.end();
    }

    protected isApiPath(path: string): boolean {
        return path.startsWith('/auth/api/') || path.startsWith('/admin/api/') || path.startsWith('/ai/');
    }

    protected unauthorized(response: express.Response): void {
        const body = JSON.stringify({ error: 'Session expired. Reload the page and sign in again.' });
        response.writeHead(401, {
            'content-type': 'application/json; charset=utf-8',
            'content-length': String(Buffer.byteLength(body)),
            'cache-control': 'no-store'
        });
        response.end(body);
    }

    /**
     * Refuses a central-backend request.
     *
     * The message names the supported modes so a legitimate user is not left
     * guessing, while the status stays a plain refusal.
     */
    protected deny(response: express.Response, path: string): void {
        console.warn(`[auth] refused central backend path ${path}`);
        const body = 'The Cloud workspace is not available.\n'
            + 'Use the Local Agent or Remote SSH from the start page: files and terminals run on your own machine.\n';
        response.writeHead(403, {
            'content-type': 'text/plain; charset=utf-8',
            'content-length': String(Buffer.byteLength(body)),
            'cache-control': 'no-store'
        });
        response.end(body);
    }

    protected rejectUpgrade(socket: Duplex, status: string): void {
        try {
            socket.end(`HTTP/1.1 ${status}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
        } catch {
            // Already gone.
        }
        socket.destroy();
    }
}
