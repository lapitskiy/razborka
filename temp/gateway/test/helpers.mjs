// SPDX-License-Identifier: UNLICENSED
/** Shared harness for the gateway contract tests: a real server process and an SSE reader. */
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const SERVER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.mjs');

/**
 * A live container sets the gateway's own variables (config file, admin key,
 * billing database, prompts dir, provider keys). They must not leak into a
 * contract: every test declares the environment it relies on.
 */
const LEAKING_ENV = /^(GATEWAY_|BILLING_|YOOKASSA_|MEDOED_PUBLIC_URL$|ROLE_PROMPTS_DIR$)|_API_KEY$/;
const inheritedEnv = () => Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !LEAKING_ENV.test(name))
);

export async function startGateway(env = {}) {
    const child = spawn(process.execPath, [SERVER_PATH], {
        // Diagnostics are off by default in the server itself; the contracts need
        // /__stats to observe aborts, so the harness enables it explicitly.
        env: {
            ...inheritedEnv(),
            GATEWAY_PORT: '0',
            GATEWAY_HOST: '127.0.0.1',
            GATEWAY_ENABLE_DIAGNOSTICS: '1',
            GATEWAY_DISABLE_CBR_RATE: '1',
            // Without it the server reads the live registry from /data/config.json.
            GATEWAY_CONFIG_FILE: path.join(mkdtempSync(path.join(tmpdir(), 'gateway-test-')), 'config.json'),
            ...env
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });

    const url = await new Promise((resolve, reject) => {
        const deadline = Date.now() + 10_000;
        const poll = () => {
            const match = output.match(/listening on (http:\/\/\S+)/);
            if (match) {
                resolve(match[1]);
                return;
            }
            if (Date.now() > deadline) {
                reject(new Error(`gateway did not start:\n${output}`));
                return;
            }
            setTimeout(poll, 25);
        };
        poll();
    });

    return { url, output: () => output, stop: () => child.kill('SIGKILL') };
}

export async function readSse(response) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const events = [];
    let buffer = '';
    for (;;) {
        const { value, done } = await reader.read();
        if (done) {
            break;
        }
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
            const frame = buffer.slice(0, boundary).trim();
            buffer = buffer.slice(boundary + 2);
            if (frame.startsWith('data: ')) {
                events.push(frame.slice(6));
            }
            boundary = buffer.indexOf('\n\n');
        }
    }
    return events;
}
