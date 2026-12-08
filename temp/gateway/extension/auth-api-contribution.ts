import { injectable, inject } from '@theia/core/shared/inversify';
import { BackendApplicationContribution, BackendApplicationPath } from '@theia/core/lib/node/backend-application';
import type * as express from 'express';
import { randomBytes } from 'crypto';
import type { IncomingMessage } from 'http';
import { adminPage } from './admin-page';
import { appPackagePath, isValidAppVersion, readAppVersion, writeAppVersion } from './app-version';
import { AuthService, type AuthSession } from './auth-service';
import { GatewayAdminService, SupportRateLimitError } from './gateway-admin-service';
import { launcherPage } from './launcher-page';
import { langFromCookie } from './launcher-i18n';
import { LocalAgentService } from './local-agent-service';
import { AUTH_FAILED_CODE, RemoteSshService } from './remote-ssh-service';
import { REMOTE_PORT_IN_USE_CODE, RemoteWorkspaceService, sshCredentialTarget } from './remote-workspace-service';
import { SupportService } from './support-service';
import { SshVaultService } from './ssh-vault-service';
import {
    AI_SMART_PIPELINE_PATH,
    AI_TOKEN_PATH,
    type AiToken,
    type SmartPipelineState
} from '../common/ai-gateway-protocol';

/** Upper bound for a JSON body; nothing here is large. */
const MAX_BODY_BYTES = 16 * 1024;
const BODY_READ_TIMEOUT_MS = 10_000;
/** The gateway registry document is bigger than a launcher request; the gateway itself caps it at 64 KB. */
const MAX_ADMIN_BODY_BYTES = 64 * 1024;

/**
 * The small HTTP API the launcher uses.
 *
 * It exists because the central Theia RPC is closed: a signed-in user can ask
 * for a pairing command, open their own local workspace and connect their own
 * server, and nothing else. Every mutating call requires a same-origin request
 * and a valid session cookie, which is the CSRF boundary.
 */
@injectable()
export class AuthApiContribution implements BackendApplicationContribution {

    @inject(AuthService)
    protected readonly auth!: AuthService;

    @inject(LocalAgentService)
    protected readonly local!: LocalAgentService;

    @inject(RemoteSshService)
    protected readonly ssh!: RemoteSshService;

    @inject(RemoteWorkspaceService)
    protected readonly workspace!: RemoteWorkspaceService;

    @inject(GatewayAdminService)
    protected readonly gateway!: GatewayAdminService;

    @inject(SupportService)
    protected readonly support!: SupportService;

    @inject(SshVaultService)
    protected readonly vault!: SshVaultService;

    protected device(request: IncomingMessage): string {
        const match = /(?:^|;\s*)medoed-ssh-device=([a-f0-9]{64})(?:;|$)/.exec(String(request.headers.cookie ?? ''));
        return match?.[1] ?? '';
    }

    protected projects(request: IncomingMessage, userId: string): unknown[] {
        const device = this.device(request);
        return this.workspace.listProjects(userId).map(project => ({
            ...project,
            hasSavedPassword: this.vault.hasPassword(userId, device, sshCredentialTarget(project.host, project.port, project.username, project.folder))
        }));
    }

    configure(app: express.Application): void {
        app.post('/auth/login', (request, response) => void this.login(request, response));
        app.post('/auth/logout', (request, response) => void this.logout(request, response));
        app.post('/auth/api/github-identity', (request, response) =>
            void this.withSession(request, response, async session => ({ userId: session.userId })));
        app.post('/auth/api/presence', (request, response) =>
            void this.withSession(request, response, async () => {
                this.auth.markPresence(request);
                return { ok: true };
            }));
        app.post('/auth/api/read-web-dom', (request, response) =>
            void this.withSession(request, response, async () => this.readWebDom(request, response)));
        app.post('/auth/api/local/pairing', (request, response) =>
            void this.withSession(request, response, session => this.pairing(session)));
        app.post('/auth/api/local/open', (request, response) =>
            void this.withSession(request, response, session => this.openLocal(request, session)));
        app.post('/auth/api/local/status', (request, response) =>
            void this.withSession(request, response, session => this.local.status(session.userId)));
        app.post('/auth/api/local/add', (request, response) =>
            void this.withSession(request, response, session => this.addLocal(request, session)));
        app.post('/auth/api/local/remove', (request, response) =>
            void this.withSession(request, response, session => this.removeLocal(request, session)));
        app.post('/auth/api/local/reset', (request, response) =>
            void this.withSession(request, response, session => this.local.closeWorkspace(session.userId)));
        app.post('/auth/api/security/status', (request, response) =>
            void this.withSession(request, response, async session => ({ hasPin: this.vault.hasPin(session.userId) })));
        app.post('/auth/api/security/pin', (request, response) =>
            void this.withSession(request, response, async session => {
                if (!this.auth.isSecure(request) && !/^127\.0\.0\.1(?::\d+)?$/.test(String(request.headers.host ?? ''))) {
                    throw new Error('HTTPS is required for PIN setup.');
                }
                const body = await this.readJson(request);
                if (this.vault.hasPin(session.userId)) {
                    await this.vault.changePin(session.userId, body.oldPin, body.pin);
                } else {
                    await this.vault.createPin(session.userId, body.pin);
                }
                return { ok: true };
            }));
        app.post('/auth/api/security/reset', (request, response) =>
            void this.withSession(request, response, async session => {
                this.vault.reset(session.userId);
                return { ok: true };
            }));
        app.post('/auth/api/remote/projects', (request, response) =>
            void this.withSession(request, response, async session => ({ projects: this.projects(request, session.userId) })));
        app.post('/auth/api/remote/save', (request, response) =>
            void this.withSession(request, response, session => this.saveRemote(request, session)));
        app.post('/auth/api/remote/remove', (request, response) =>
            void this.withSession(request, response, session => this.removeRemote(request, session)));
        app.post('/auth/api/remote/stop', (request, response) =>
            void this.withSession(request, response, session => this.stopRemote(request, session)));
        app.post('/auth/api/remote/connect', (request, response) =>
            void this.withSession(request, response, session => this.connectRemote(request, session, response)));
        app.post(AI_TOKEN_PATH, (request, response) =>
            void this.withSession(request, response, async session => this.aiToken(request, session)));
        app.get(AI_SMART_PIPELINE_PATH, (request, response) =>
            void this.withSession(request, response, session => this.getSmartPipeline(session)));
        app.post(AI_SMART_PIPELINE_PATH, (request, response) =>
            void this.withSession(request, response, session => this.saveSmartPipeline(request, session)));

        app.post('/auth/api/finance', (request, response) =>
            void this.withSession(request, response, session => this.gateway.billingOf(session.userId)));
        app.post('/auth/api/payments/quote', (request, response) =>
            void this.withSession(request, response, async () => this.gateway.paymentQuote((await this.readJson(request)).amountUsd)));
        app.post('/auth/api/payments/create', (request, response) =>
            void this.withSession(request, response, async session => {
                const body = await this.readJson(request);
                return this.gateway.createPayment(session.userId, body.amountUsd, body.amountRub, body.id, body.email);
            }));
        app.post('/auth/api/payments/status', (request, response) =>
            void this.withSession(request, response, async session => this.gateway.paymentStatus(session.userId, (await this.readJson(request)).id)));
        app.post('/auth/api/payments/history', (request, response) =>
            void this.withSession(request, response, session => this.gateway.paymentHistory(session.userId)));
        app.post('/auth/api/payments/yookassa/webhook', (request, response) =>
            void this.paymentWebhook(request, response));
        app.get('/api/blog', (request, response) => {
            const page = Number(request.query.page ?? 1);
            const limit = Number(request.query.limit ?? 10);
            if (!Number.isInteger(page) || page < 1 || page > 10000 || !Number.isInteger(limit) || limit < 1 || limit > 50) {
                this.json(response, 400, { error: 'Invalid pagination.' });
                return;
            }
            void this.gateway.blog({ action: 'list', page, limit }).then(result => {
                response.setHeader('Access-Control-Allow-Origin', '*');
                response.setHeader('Cache-Control', 'public, max-age=30');
                this.json(response, 200, result);
            }).catch(() => this.json(response, 503, { error: 'News unavailable.' }));
        });
        app.post('/auth/api/support/report', (request, response) =>
            void this.withSession(request, response, async session => {
                const body = await this.readJson(request);
                return this.support.request(session.userId, 'user', { action: 'create', text: body.text });
            }));
        app.post('/auth/api/support', (request, response) =>
            void this.withSession(request, response, async session =>
                this.support.request(session.userId, 'user', await this.readJson(request))));
        app.post('/auth/api/price', (request, response) =>
            void this.withSession(request, response, () => this.gateway.priceList()));

        // Hidden gateway admin: the gate lets only administrators reach these
        // exact routes, and every handler checks the role again.
        app.get('/admin', (request, response) => this.servePage(request, response));
        app.get('/admin/api/config', (request, response) =>
            void this.withAdmin(request, response, () => this.gateway.getConfig()));
        app.put('/admin/api/config', (request, response) =>
            void this.withAdmin(request, response, async session => {
                const saved = await this.gateway.saveConfig(await this.readJson(request, MAX_ADMIN_BODY_BYTES));
                console.log(`[auth] ${session.userId} saved the gateway configuration`);
                return saved;
            }));
        app.post('/admin/api/blog', (request, response) =>
            void this.withAdmin(request, response, async () => this.gateway.blog(await this.readJson(request, MAX_ADMIN_BODY_BYTES))));
        app.get('/admin/api/support', (request, response) =>
            void this.withAdmin(request, response, session => this.support.request(session.userId, 'admin', { action: 'list' })));
        app.post('/admin/api/support', (request, response) =>
            void this.withAdmin(request, response, async session =>
                this.support.request(session.userId, 'admin', await this.readJson(request))));
        app.get('/admin/api/app-version', (request, response) =>
            void this.withAdmin(request, response, async () => ({
                version: await readAppVersion(appPackagePath(BackendApplicationPath))
            })));
        app.put('/admin/api/app-version', (request, response) =>
            void this.withAdmin(request, response, async session => {
                const body = await this.readJson(request);
                if (!isValidAppVersion(body.version)) {
                    throw new Error('Version must look like 1.2.3 (optionally 1.2.3-beta.1).');
                }
                await writeAppVersion(appPackagePath(BackendApplicationPath), body.version);
                console.log(`[auth] ${session.userId} set the application version to ${body.version}`);
                return { version: body.version };
            }));
        app.post('/admin/api/test', (request, response) =>
            void this.withAdmin(request, response, async () => {
                const body = await this.readJson(request);
                return this.gateway.testModel(typeof body.model === 'string' ? body.model : '', body.free === true);
            }));
        app.post('/admin/api/classify', (request, response) =>
            void this.withAdmin(request, response, async () => {
                const body = await this.readJson(request);
                return this.gateway.classify(typeof body.text === 'string' ? body.text : '');
            }));
        app.get('/admin/api/billing', (request, response) =>
            void this.withAdmin(request, response, async () => ({
                ...(await this.gateway.billingAccounts() as object),
                knownUsers: this.auth.userIds,
                onlineUsers: this.auth.onlineUserIds
            })));
        app.get('/admin/api/billing/history', (request, response) =>
            void this.withAdmin(request, response, () => {
                const url = new URL(request.url ?? '/', 'http://x');
                return this.gateway.billingHistory({
                    userId: url.searchParams.get('userId') ?? undefined,
                    actor: url.searchParams.get('actor') ?? undefined,
                    before: url.searchParams.get('before') ?? undefined
                });
            }));
        app.post('/admin/api/billing/topup', (request, response) =>
            void this.withAdmin(request, response, async session => {
                const body = await this.readJson(request);
                const userId = typeof body.userId === 'string' ? body.userId.trim() : '';
                if (!this.auth.userIds.includes(userId)) {
                    throw new Error('Unknown user.');
                }
                const amount = typeof body.amountUsd === 'string' ? body.amountUsd.trim() : String(body.amountUsd ?? '');
                const note = typeof body.note === 'string' ? body.note : '';
                const key = typeof body.idempotencyKey === 'string' ? body.idempotencyKey : undefined;
                const result = await this.gateway.topUp(userId, amount, note, session.userId, key);
                console.log(`[auth] ${session.userId} changed the balance of ${userId} by ${amount} USD`);
                return result;
            }));
        app.post('/admin/api/check', (request, response) =>
            void this.withAdmin(request, response, async session => {
                const body = await this.readJson(request);
                console.log(`[auth] ${session.userId} ran the gateway connectivity check`);
                return this.gateway.checkAll(typeof body.text === 'string' ? body.text : '');
            }));
        app.post('/admin/api/prices', (request, response) =>
            void this.withAdmin(request, response, async session => {
                console.log(`[auth] ${session.userId} refreshed provider prices`);
                return this.gateway.refreshPrices();
            }));
    }

    protected async login(request: IncomingMessage, response: express.Response): Promise<void> {
        if (!this.auth.enabled) {
            this.page(response, 503, launcherPage({ lang: langFromCookie(request.headers?.cookie), loginError: 'No account is configured on this server.' }));
            return;
        }
        const body = new URLSearchParams(await this.readBody(request));
        const userId = (body.get('user') ?? '').trim();
        const password = body.get('password') ?? '';
        if (!this.isSameOrigin(request)) {
            this.page(response, 403, launcherPage({ lang: langFromCookie(request.headers?.cookie), loginError: 'Cross-site sign-in is not allowed.' }));
            return;
        }
        const issued = userId && password
            ? this.auth.login(userId, password, this.auth.remoteOf(request))
            : undefined;
        if (!issued) {
            // No detail about which half was wrong, and no value in the log.
            console.warn(`[auth] failed sign-in for ${userId ? 'a known name' : 'an empty name'} from ${this.auth.remoteOf(request)}`);
            this.page(response, 401, launcherPage({ lang: langFromCookie(request.headers?.cookie), loginError: 'Wrong user or password.' }));
            return;
        }
        console.log(`[auth] ${userId} signed in`);
        response.writeHead(302, {
            location: '/',
            'set-cookie': this.auth.cookie(issued.token, request),
            'cache-control': 'no-store'
        });
        response.end();
    }

    protected async logout(request: IncomingMessage, response: express.Response): Promise<void> {
        const token = this.auth.readToken(request);
        const session = this.auth.session(token);
        this.auth.logout(token);
        if (session) {
            let cleanupFailed = false;
            try {
                await this.local.closeWorkspace(session.userId);
            } catch {
                cleanupFailed = true;
            }
            try {
                await this.workspace.closeForUser(session.userId);
            } catch {
                cleanupFailed = true;
            }
            try {
                if (this.ssh.disconnectForUser(session.userId)) {
                    this.workspace.handleDisconnect();
                }
            } catch {
                cleanupFailed = true;
            }
            if (cleanupFailed) {
                console.warn('[auth] runtime cleanup failed during sign-out');
            }
        }
        response.writeHead(204, {
            'set-cookie': this.auth.expiredCookie(request),
            'cache-control': 'no-store'
        });
        response.end();
    }

    protected async pairing(session: AuthSession): Promise<unknown> {
        return this.local.createPairing(session.userId);
    }

    /** Gives the IDE page the token its runtime uses for the AI route; the cookie is never handed out. */
    protected aiToken(request: IncomingMessage, session: AuthSession): AiToken {
        const token = this.auth.aiTokenFor(this.auth.readToken(request));
        if (!token) {
            throw new Error('Sign in first.');
        }
        return { token, expiresAt: session.expiresAt };
    }

    /** Returns the gateway Smart Pipeline configuration together with the signed-in user's slot overrides. */
    protected async getSmartPipeline(session: AuthSession): Promise<SmartPipelineState> {
        const models = await this.gateway.getPublicModels();
        const sp = models.smartPipeline;
        const allowedModels = Array.isArray(sp?.allowedModels)
            ? sp.allowedModels.filter((id): id is string => typeof id === 'string' && id.length > 0)
            : [];
        const allowedSet = new Set(allowedModels);
        const modelNames: Record<string, string> = {};
        const hidden = new Set<string>(['smart:scout', 'smart:prep', 'smart:final', 'auto', 'free']);
        const defaultHidden = new Set<string>();
        for (const item of models.data ?? []) {
            const id = typeof item?.id === 'string' ? item.id.trim() : '';
            const displayName = typeof item?.displayName === 'string' ? item.displayName.trim() : '';
            if (id && displayName) {
                modelNames[id] = displayName;
            }
            if (id && item?.showByDefault === false) {
                defaultHidden.add(id);
            }
            if (id && item?.active === false) {
                hidden.add(id);
            } else if (id === 'free' && item?.active === true) {
                hidden.delete(id);
            }
        }
        const picker = models.picker;
        if (picker && typeof picker === 'object') {
            for (const [id, on] of Object.entries(picker)) {
                if (on === false) {
                    hidden.add(id);
                } else if (on === true) {
                    hidden.delete(id);
                }
            }
        }
        const rawUser = this.auth.smartPipelineFor(session.userId);
        return {
            contextMode: this.auth.contextModeFor(session.userId),
            stepLimit: this.auth.stepLimitFor(session.userId),
            enabled: Boolean(sp?.enabled),
            allowedModels,
            defaults: {
                scout: typeof sp?.defaults?.scout === 'string' ? sp.defaults.scout : '',
                prep: typeof sp?.defaults?.prep === 'string' ? sp.defaults.prep : '',
                final: typeof sp?.defaults?.final === 'string' ? sp.defaults.final : ''
            },
            userSelection: {
                scout: allowedSet.has(rawUser.scout) ? rawUser.scout : '',
                prep: allowedSet.has(rawUser.prep) ? rawUser.prep : '',
                final: allowedSet.has(rawUser.final) ? rawUser.final : ''
            },
            modelNames,
            hiddenModelIds: [...hidden],
            defaultHiddenModelIds: [...defaultHidden]
        };
    }

    /** Validates and saves (or reads when body has no slot keys) the signed-in user's Smart Pipeline slot overrides. */
    protected async saveSmartPipeline(request: IncomingMessage, session: AuthSession): Promise<SmartPipelineState> {
        const body = await this.readJson(request, MAX_BODY_BYTES, true);
        if (body.contextMode !== undefined) {
            if (typeof body.contextMode !== 'string') {
                throw new Error('Context mode must be a string.');
            }
            this.auth.setContextModeFor(session.userId, body.contextMode);
        }
        if (body.stepLimit !== undefined) {
            this.auth.setStepLimitFor(session.userId, body.stepLimit);
        }
        const current = await this.getSmartPipeline(session);
        if (body.scout === undefined && body.prep === undefined && body.final === undefined
            && body.planner === undefined && body.coder === undefined) {
            return current;
        }
        const allowed = new Set(current.allowedModels);
        const pickSlot = (value: unknown, fallback: string): string => {
            if (value === undefined) {
                return fallback;
            }
            if (typeof value !== 'string') {
                throw new Error('Model slot must be a string.');
            }
            const trimmed = value.trim();
            if (!trimmed) {
                return '';
            }
            if (!allowed.has(trimmed)) {
                throw new Error(`Model "${trimmed}" is not in the Smart Pipeline allowed models list.`);
            }
            return trimmed;
        };
        const saved = this.auth.setSmartPipelineFor(session.userId, {
            scout: pickSlot(body.scout, current.userSelection.scout),
            prep: pickSlot(body.prep ?? body.planner, current.userSelection.prep),
            final: pickSlot(body.final ?? body.coder, current.userSelection.final)
        });
        return {
            ...current,
            userSelection: saved
        };
    }

    protected async openLocal(request: IncomingMessage, session: AuthSession): Promise<unknown> {
        const body = await this.readJson(request, MAX_BODY_BYTES, true);
        const workspaceId = typeof body.workspaceId === 'string' && body.workspaceId ? body.workspaceId : undefined;
        const status = await this.local.openWorkspace(session.userId, workspaceId);
        const url = status.url;
        if (status.state !== 'running' || !url) {
            throw new Error(status.error
                ?? 'No local agent is connected yet. Run the install command on your computer first.');
        }
        return status;
    }

    protected async addLocal(request: IncomingMessage, session: AuthSession): Promise<unknown> {
        const body = await this.readJson(request);
        const folder = typeof body.folder === 'string' ? body.folder.trim() : '';
        if (!folder) {
            throw new Error('Folder is required.');
        }
        return this.local.saveWorkspace(session.userId, folder);
    }

    protected async removeLocal(request: IncomingMessage, session: AuthSession): Promise<unknown> {
        const body = await this.readJson(request);
        const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : '';
        if (!workspaceId) {
            throw new Error('workspaceId is required.');
        }
        return this.local.removeWorkspace(session.userId, workspaceId);
    }

    protected async saveRemote(request: IncomingMessage, session: AuthSession): Promise<unknown> {
        const body = await this.readJson(request);
        const host = typeof body.host === 'string' ? body.host.trim() : '';
        const username = typeof body.username === 'string' ? body.username.trim() : '';
        const folder = typeof body.folder === 'string' ? body.folder.trim() : '';
        const port = Number(body.port ?? 22);
        const authMethod = body.authMethod === 'privateKey' ? 'privateKey' : 'password';
        const name = typeof body.name === 'string' ? body.name : undefined;
        if (!host || !username || !folder) {
            throw new Error('Host, user and folder are required.');
        }
        return {
            projects: this.workspace.saveProject(session.userId, { host, port, username, folder, authMethod, name })
        };
    }

    protected async removeRemote(request: IncomingMessage, session: AuthSession): Promise<unknown> {
        const body = await this.readJson(request);
        const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : '';
        if (!workspaceId) {
            throw new Error('workspaceId is required.');
        }
        const existing = this.workspace.listProjects(session.userId).find(item => item.id === workspaceId);
        if (existing) {
            this.vault.remove(session.userId, sshCredentialTarget(existing.host, existing.port, existing.username, existing.folder));
        }
        return {
            projects: await this.workspace.removeProject(session.userId, workspaceId)
        };
    }

    protected async stopRemote(request: IncomingMessage, session: AuthSession): Promise<unknown> {
        const body = await this.readJson(request);
        const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : '';
        if (!workspaceId) {
            throw new Error('workspaceId is required.');
        }
        return {
            projects: await this.workspace.stopSession(session.userId, workspaceId)
        };
    }

    protected async connectRemote(request: IncomingMessage, session: AuthSession, response: express.Response): Promise<unknown> {
        console.log(`[auth] ${session.userId} connect request received`);
        const body = await this.readJson(request);
        const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : '';
        if (workspaceId && !body.password && !body.privateKey && !body.useSavedPassword && !body.savePassword) {
            const existing = this.workspace.listProjects(session.userId).find(item => item.id === workspaceId);
            if (existing?.url) {
                return {
                    state: 'ready',
                    id: existing.id,
                    folder: existing.folder,
                    label: `SSH: ${existing.host}`,
                    url: existing.url,
                    projects: this.workspace.listProjects(session.userId)
                };
            }
        }
        const host = String(body.host ?? '').trim();
        const username = String(body.username ?? '').trim();
        const folder = String(body.folder ?? '').trim();
        const name = typeof body.name === 'string' ? body.name : undefined;
        const authMethod = body.authMethod === 'privateKey' ? 'privateKey' : 'password';
        const password = typeof body.password === 'string' ? body.password : undefined;
        const privateKey = typeof body.privateKey === 'string' ? body.privateKey : undefined;
        const passphrase = typeof body.passphrase === 'string' ? body.passphrase : undefined;
        const port = Number(body.port ?? 22);
        if (!host || !username || !folder) {
            throw new Error('Host, user and folder are required.');
        }
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new Error('Port must be a number between 1 and 65535.');
        }
        const target = sshCredentialTarget(host, port, username, folder);
        const save = body.savePassword === true;
        const useSaved = body.useSavedPassword === true;
        if ((save || useSaved) && authMethod !== 'password') { throw new Error('Only SSH passwords can be saved.'); }
        if (save && (body.confirmedRisk !== true || useSaved || !password)) { throw new Error('Password and risk confirmation are required.'); }
        if (useSaved && (password || !workspaceId)) { throw new Error('Select a saved project to use its password.'); }
        if (save && workspaceId) {
            const project = this.workspace.listProjects(session.userId).find(item => item.id === workspaceId);
            if (!project || target !== sshCredentialTarget(project.host, project.port, project.username, project.folder)) {
                throw new Error('Saved project does not match the connection.');
            }
        }
        let device = this.device(request);
        if (useSaved) {
            const project = this.workspace.listProjects(session.userId).find(item => item.id === workspaceId);
            if (!project || target !== sshCredentialTarget(project.host, project.port, project.username, project.folder)) {
                throw new Error('Saved project does not match the connection.');
            }
        }
        if (save || useSaved) {
            if (!this.auth.isSecure(request) && !/^127\.0\.0\.1(?::\d+)?$/.test(String(request.headers.host ?? ''))) {
                throw new Error('HTTPS is required for saved SSH passwords.');
            }
            if (save) {
                await this.vault.verifyPin(session.userId, body.pin);
                if (!device) { device = randomBytes(32).toString('hex'); }
            }
        }
        const effectivePassword = useSaved ? await this.vault.password(session.userId, body.pin, device, target) : password;
        if (useSaved && body.reuseRunningSession === true) {
            const existing = this.workspace.listProjects(session.userId).find(item => item.id === workspaceId);
            if (existing?.url) {
                return {
                    state: 'ready',
                    id: existing.id,
                    folder: existing.folder,
                    label: `SSH: ${existing.host}`,
                    url: existing.url,
                    projects: this.workspace.listProjects(session.userId)
                };
            }
        }
        console.log(`[auth] ${session.userId} connecting to ${username}@${host}:${port}`);
        const result = await this.workspace.connectAndOpen(session.userId, {
            host,
            port,
            username,
            folder,
            authMethod,
            password: effectivePassword,
            privateKey,
            passphrase,
            ...(name !== undefined ? { name } : {})
            });
            if (save && effectivePassword) {
                const secure = this.auth.isSecure(request) ? '; Secure' : '';
                try {
                    await this.vault.save(session.userId, body.pin, device, target, effectivePassword);
                    response.setHeader('set-cookie', `medoed-ssh-device=${device}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000${secure}`);
                } catch (error) {
                    await this.workspace.stopSession(session.userId, result.id ?? '');
                    throw error;
                }
            }
            return result;
            }

            /** Runs a handler for a signed-in, same-origin caller and serialises the result. */
    protected async paymentWebhook(request: IncomingMessage, response: express.Response): Promise<void> {
        try {
            const body = await this.readJson(request);
            if (body.type !== 'notification' || !['payment.succeeded', 'payment.canceled', 'payment.waiting_for_capture'].includes(String(body.event))) {
                this.json(response, 200, { ok: true });
                return;
            }
            const object = body.object as { id?: unknown; metadata?: { orderId?: unknown } } | undefined;
            if (!object || typeof object.id !== 'string') {
                this.json(response, 400, { error: 'Invalid notification.' });
                return;
            }
            await this.gateway.paymentNotification(object.id, object.metadata?.orderId);
            this.json(response, 200, { ok: true });
        } catch {
            this.json(response, 503, { error: 'Payment notification could not be processed.' });
        }
    }

    protected async readWebDom(request: IncomingMessage, clientResponse: express.Response): Promise<unknown> {
        const body = await this.readJson(request);
        if (typeof body.url !== 'string' || body.url.length > 4096 ||
            (body.selector !== undefined && (typeof body.selector !== 'string' || body.selector.length > 1024))) {
            throw new Error('A valid URL and CSS selector are required.');
        }
        const renderer = process.env.MEDOED_DOM_RENDERER_URL;
        if (!renderer) {
            throw new Error('DOM renderer is not configured.');
        }
        const controller = new AbortController();
        const disconnected = () => { if (!clientResponse.writableEnded) { controller.abort(); } };
        clientResponse.once('close', disconnected);
        try {
            const response = await fetch(renderer, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ url: body.url, selector: body.selector }),
                signal: AbortSignal.any([controller.signal, AbortSignal.timeout(35_000)])
            });
            const text = await response.text();
            if (text.length > 400_000) { throw new Error('DOM renderer returned too much data.'); }
            return JSON.parse(text);
        } finally {
            clientResponse.removeListener('close', disconnected);
        }
    }

    protected async withSession(
        request: IncomingMessage,
        response: express.Response,
        handler: (session: AuthSession) => Promise<unknown>
    ): Promise<void> {
        const session = this.auth.authenticate(request);
        if (!session) {
            this.json(response, 401, { error: 'Sign in first.' });
            return;
        }
        if (!this.isSameOrigin(request)) {
            this.json(response, 403, { error: 'Cross-site request refused.' });
            return;
        }
        try {
            this.json(response, 200, await handler(session));
        } catch (error) {
            if (error instanceof SupportRateLimitError) {
                response.setHeader('Retry-After', String(error.retryAfterSec));
                this.json(response, 429, { error: error.message, code: 'support_rate_limited', retryAfterSec: error.retryAfterSec });
                return;
            }
            const detail = this.describe(error);
            const errorCode = (error as { code?: unknown } | undefined)?.code;
            const code = errorCode === AUTH_FAILED_CODE || errorCode === REMOTE_PORT_IN_USE_CODE ? errorCode : undefined;
            const errno = (error as { cause?: { code?: unknown } } | undefined)?.cause?.code;
            const nodeCode = typeof errno === 'string' ? errno : undefined;
            console.error(`[auth] ${session.userId} ${request.method ?? 'POST'} ${request.url ?? ''} failed: ${detail}${nodeCode ? ` (${nodeCode})` : ''}`);
            const details = { time: new Date().toISOString(), nodeCode, serverError: detail };
            this.json(response, 409, code ? { error: detail, code, details } : { error: detail, details });
        }
    }

    /**
     * Like `withSession`, but only for administrators. Anyone else gets the
     * plain 404 of a path that does not exist, so the page cannot be probed.
     */
    protected async withAdmin(
        request: IncomingMessage,
        response: express.Response,
        handler: (session: AuthSession) => Promise<unknown>
    ): Promise<void> {
        const session = this.auth.authenticate(request);
        if (!session || !this.auth.isAdmin(session.userId)) {
            this.notFound(response);
            return;
        }
        await this.withSession(request, response, handler);
    }

    protected servePage(request: IncomingMessage, response: express.Response): void {
        const session = this.auth.authenticate(request);
        if (!session || !this.auth.isAdmin(session.userId)) {
            this.notFound(response);
            return;
        }
        const nonce = randomBytes(16).toString('base64');
        const body = adminPage(nonce);
        response.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'content-length': String(Buffer.byteLength(body)),
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer',
            'x-content-type-options': 'nosniff',
            'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; `
                + `connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
        });
        response.end(body);
    }

    protected notFound(response: express.Response): void {
        const body = 'Not Found\n';
        response.writeHead(404, {
            'content-type': 'text/plain; charset=utf-8',
            'content-length': String(Buffer.byteLength(body)),
            'cache-control': 'no-store'
        });
        response.end(body);
    }

    /**
     * Same-origin proof for a fetch: the browser always sends `Origin` on a
     * JSON POST, and the value must match the host this request arrived on.
     */
    protected isSameOrigin(request: IncomingMessage): boolean {
        const site = String(request.headers['sec-fetch-site'] ?? '');
        if (site === 'cross-site') {
            return false;
        }
        const origin = String(request.headers.origin ?? '');
        if (!origin) {
            return site === 'same-origin' || site === 'none';
        }
        try {
            return new URL(origin).host === String(request.headers.host ?? '');
        } catch {
            return false;
        }
    }

    /** `allowEmpty` lets endpoints with optional arguments accept a request without a body. */
    protected async readJson(
        request: IncomingMessage,
        limit: number = MAX_BODY_BYTES,
        allowEmpty: boolean = false
    ): Promise<Record<string, unknown>> {
        // A JSON body parser mounted earlier in the chain may have already drained the
        // request stream, so its result is reused instead of reading the stream again.
        const preParsed = (request as IncomingMessage & { body?: unknown }).body;
        if (preParsed !== undefined) {
            if (preParsed === null || typeof preParsed !== 'object' || Array.isArray(preParsed) || Buffer.isBuffer(preParsed)) {
                throw new Error('The request body must be a JSON object.');
            }
            return preParsed as Record<string, unknown>;
        }
        const body = await this.readBody(request, limit);
        if (allowEmpty && !body.trim()) {
            return {};
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(body);
        } catch {
            throw new Error('The request body is not valid JSON.');
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('The request body must be a JSON object.');
        }
        return parsed as Record<string, unknown>;
    }

    protected readBody(request: IncomingMessage, limit: number = MAX_BODY_BYTES): Promise<string> {
        return new Promise<string>((resolve, reject) => {
            let size = 0;
            const chunks: Buffer[] = [];
            const state = (): string =>
                `content-length=${request.headers['content-length'] ?? '-'} content-type=${request.headers['content-type'] ?? '-'} ` +
                `complete=${request.complete} readableEnded=${request.readableEnded} readableFlowing=${request.readableFlowing} ` +
                `received=${size}`;
            const listeners = request.listeners('data').map(listener => listener.name || 'anonymous').join(',');
            console.log(`[auth] reading request body: ${state()} data-listeners=${listeners || 'none'}`);
            if (request.readableEnded) {
                reject(new Error('The request body was already consumed before the handler ran.'));
                return;
            }
            const timer = setTimeout(() => {
                console.error(`[auth] request body read timed out: ${state()}`);
                reject(new Error('Timed out waiting for the request body.'));
            }, BODY_READ_TIMEOUT_MS);
            request.on('data', (chunk: Buffer) => {
                size += chunk.length;
                if (size > limit) {
                    clearTimeout(timer);
                    reject(new Error('The request body is too large.'));
                    request.destroy();
                    return;
                }
                chunks.push(chunk);
            });
            request.on('end', () => {
                clearTimeout(timer);
                resolve(Buffer.concat(chunks).toString('utf8'));
            });
            request.on('error', error => {
                clearTimeout(timer);
                reject(error);
            });
        });
    }

    protected page(response: express.Response, status: number, body: string): void {
        response.writeHead(status, {
            'content-type': 'text/html; charset=utf-8',
            'content-length': String(Buffer.byteLength(body)),
            'cache-control': 'no-store'
        });
        response.end(body);
    }

    protected json(response: express.Response, status: number, payload: unknown): void {
        const body = JSON.stringify(payload);
        response.writeHead(status, {
            'content-type': 'application/json; charset=utf-8',
            'content-length': String(Buffer.byteLength(body)),
            'cache-control': 'no-store'
        });
        response.end(body);
    }

    protected describe(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
    }
}
