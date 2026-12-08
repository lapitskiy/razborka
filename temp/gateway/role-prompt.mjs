import fs from 'node:fs';
import path from 'node:path';

const ROLES = new Set(['scout', 'prep', 'final']);

function readPrompt(name) {
    const dir = process.env.ROLE_PROMPTS_DIR;
    if (!dir || !name) {
        return '';
    }
    try {
        return fs.readFileSync(path.join(dir, name), 'utf8').trim();
    } catch {
        return '';
    }
}

/** Text of `md/smart/common.md`. Empty when the directory is not mounted. */
export function commonText() {
    return readPrompt('common.md');
}

/** Text of `md/smart/<role>.md`. Empty when the directory is not mounted. */
export function roleText(role) {
    if (!ROLES.has(role)) {
        return '';
    }
    return readPrompt(`${role}.md`);
}

export function withRolePrompt(system, role) {
    const parts = [commonText(), roleText(role), system].filter(Boolean);
    return parts.join('\n\n');
}
