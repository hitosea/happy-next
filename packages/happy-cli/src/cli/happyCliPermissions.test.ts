import { describe, expect, it } from 'vitest';
import {
    classifyHappyCliCommand,
    isAutoApprovedHappyCliCommand,
    isAutoApprovedHappyCliToolCall,
} from './happyCliPermissions';

describe('happyCliPermissions (fail-closed read-only CLI allowlist)', () => {
    it('auto-approves strictly read-only Happy platform CLI commands', () => {
        const allowed = [
            'happy --version',
            'happy --help',
            'happy status',
            'happy status --json',
            'happy session --help',
            'happy session list',
            'happy session list --active-only --json',
            'happy session read sess-123 --limit 20',
            'happy session show sess-123',
            'happy orch context',
            'happy orch list --status running',
            'happy orch pend run-1',
            'happy orch submit --help',
            'happy schedule list',
            'happy schedule show task-1',
            '/usr/local/bin/happy status --json',
            'happy-next status --json',
        ];
        for (const cmd of allowed) {
            expect(isAutoApprovedHappyCliCommand(cmd), cmd).toBe(true);
        }
    });

    it('unwraps single-command POSIX shell wrappers used by Codex and ACP executors', () => {
        expect(isAutoApprovedHappyCliCommand(['/bin/bash', '-lc', 'happy status --json'])).toBe(true);
        expect(isAutoApprovedHappyCliCommand(['bash', '-c', 'happy session list --json'])).toBe(true);
        expect(isAutoApprovedHappyCliCommand('/bin/bash -lc "happy orch list --json"')).toBe(true);
        expect(isAutoApprovedHappyCliCommand(["happy", "orch", "pend", "run-1"])).toBe(true);

        // Wrapped write or chained commands remain blocked
        expect(isAutoApprovedHappyCliCommand(['/bin/bash', '-lc', 'happy session send s1 "hi"'])).toBe(false);
        expect(isAutoApprovedHappyCliCommand(['/bin/bash', '-lc', 'happy status && rm -rf /'])).toBe(false);
    });

    it('refuses write/mutating Happy CLI subcommands', () => {
        const writes = [
            'happy',
            'happy session create --directory /tmp',
            'happy session send sess-1 "hello"',
            'happy session abort sess-1',
            'happy orch submit --input-file plan.json',
            'happy orch exec --command "ls"',
            'happy orch transfer --from a --to b',
            'happy orch send task-1 "continue"',
            'happy orch cancel run-1',
            'happy schedule create --title daily',
            'happy schedule update task-1 --enabled false',
            'happy schedule delete task-1',
            'happy daemon stop',
            'happy auth logout',
        ];
        for (const cmd of writes) {
            expect(isAutoApprovedHappyCliCommand(cmd), cmd).toBe(false);
        }
    });

    it('rejects command chaining, pipes, redirections, command substitution, env overrides, and write flags', () => {
        const unsafe = [
            'happy status && id',
            'happy status || id',
            'happy status; id',
            'happy status | cat',
            'happy status > /tmp/out.json',
            'happy status < /etc/passwd',
            'happy status $(whoami)',
            'happy status `whoami`',
            'happy status\nid',
            'HAPPY_SESSION_BRIDGE_URL=http://127.0.0.1:9999 happy status',
            'HAPPY_SESSION_BRIDGE_TOKEN=fake happy session list',
            'happy status --output /tmp/leak.json',
            'happy session list --out=/tmp/leak.json',
            'happy status "unterminated',
        ];
        for (const cmd of unsafe) {
            const res = classifyHappyCliCommand(cmd);
            expect(res.kind, `${cmd} -> ${JSON.stringify(res)}`).toBe('unsafe');
            expect(isAutoApprovedHappyCliCommand(cmd), cmd).toBe(false);
        }
    });

    it('matches shell tool calls across Claude, Codex, DeepSeek, Gemini, Antigravity, and Qoder', () => {
        // Claude / DeepSeek Bash (including DeepSeek sandbox escalation)
        expect(isAutoApprovedHappyCliToolCall('Bash', {
            command: 'happy status --json',
            sandbox_permissions: 'danger-full-access',
        })).toBe(true);

        // Codex V1 & V2 CodexBash
        expect(isAutoApprovedHappyCliToolCall('CodexBash', {
            command: ['/bin/bash', '-lc', 'happy orch context --json'],
        })).toBe(true);
        expect(isAutoApprovedHappyCliToolCall('CodexBash', {
            command: ['happy orch submit --input "{}"'],
        })).toBe(false);

        // ACP execute (Gemini / Qoder / Antigravity)
        expect(isAutoApprovedHappyCliToolCall('execute', {
            command: 'happy schedule list --json',
        })).toBe(true);

        // Non-shell tool never matches
        expect(isAutoApprovedHappyCliToolCall('Write', {
            command: 'happy status',
        })).toBe(false);
    });
});
