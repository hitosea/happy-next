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
            'happy context',
            'happy context --pretty',
            'happy context --machine m1',
            'happy exec --help',
            'happy transfer --help',
            'happy run --help',
            'happy run read run-1 --task task-2',
            'happy run show run-1',
            'happy run status run-1',
            'happy run list --status running',
            'happy session --help',
            'happy session list',
            'happy session list --active-only --json',
            'happy session read sess-123 --limit 20',
            'happy session read sess-123 --before-seq 15 --max-chars 64000',
            'happy session read sess-123 --seq 12 --char-offset 32000 --max-chars=100000',
            'happy session show sess-123',
            'happy session privacy',
            'happy session privacy --pretty',
            'happy subsession --help',
            'happy subsession list',
            'happy subsession list --active-only',
            'happy subsession read sub-123 --limit 20',
            'happy subsession read sub-123 --before-seq 20 --max-chars 64000',
            'happy subsession read sub-123 --seq 8 --char-offset 32000 --include-messages',
            'happy subsession show sub-123 --seq=0 --char-offset=32000 --max-chars=200000',
            'happy subsession create --help',
            'happy schedule list',
            'happy schedule list --include-disabled=false',
            'happy emulator --help',
            'happy emulator --machine "Mac mini" devices --json',
            'happy emulator -m "Mac mini" status',
            'happy emulator --machine=m1 ax --format flat',
            'happy emulator -m m1 logs --lines 50',
            'happy computer --help',
            'happy computer help',
            'happy computer -m "Mac mini" doctor',
            'happy computer --machine=m1 capabilities --json',
            'happy computer list-apps --query Safari',
            'happy computer list-windows Safari',
            'happy computer state Safari --full-tree',
            'happy computer get-app-state Safari',
            'happy computer screenshot Safari',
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
        expect(isAutoApprovedHappyCliCommand('/bin/bash -lc "happy subsession list --json"')).toBe(true);
        expect(isAutoApprovedHappyCliCommand(["happy", "context", "--pretty"])).toBe(true);

        // Wrapped write or chained commands remain blocked
        expect(isAutoApprovedHappyCliCommand(['/bin/bash', '-lc', 'happy session send s1 "hi"'])).toBe(false);
        expect(isAutoApprovedHappyCliCommand(['/bin/bash', '-lc', 'happy status && rm -rf /'])).toBe(false);
    });

    it('refuses write/mutating Happy CLI subcommands', () => {
        const writes = [
            'happy',
            'happy exec --command "ls" --all-online',
            'happy transfer --from-machine current --from-path /a --to-machine m2 --to-path /b',
            'happy run cancel run-1 --reason "abort"',
            'happy run stop run-1',
            'happy session create --directory /tmp',
            'happy session send sess-1 "hello"',
            'happy session privacy --private',
            'happy session privacy --public',
            'happy session privacy --input \'{"private":true}\'',
            'happy session rename "New title"',
            'happy subsession create --prompt "fix tests"',
            'happy subsession spawn --input-file batch.json',
            'happy subsession send sub-1 --message "continue"',
            'happy subsession stop sub-1',
            'happy subsession archive sub-1',
            'happy schedule create --title daily',
            'happy schedule update task-1 --enabled false',
            'happy schedule delete task-1',
            'happy emulator -m "Mac mini" tap 0.5 0.5',
            'happy emulator --machine "Mac mini" start --platform ios',
            'happy emulator -m "Mac mini" logs --clear',
            'happy computer screenshot Safari --output shot.png',
            'happy computer screenshot Safari -o shot.png',
            'happy computer screenshot Safari --save-path shot.png',
            'happy computer state Safari --save-path shot.png',
            'happy computer launch Safari',
            'happy computer -m "Mac mini" click Safari --element 12',
            'happy computer type Safari "hello"',
            'happy computer permissions',
            'happy computer setup-permissions --locale zh-Hans',
            'happy daemon stop',
            'happy auth logout',
            'happy login',
            'happy logout',
            'happy claude --yolo',
            'happy qodercn',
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
            'happy computer unknown-subcmd',
            'happy computer -m',
            'happy computer doctor --eval foo',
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
            command: ['/bin/bash', '-lc', 'happy context --json'],
        })).toBe(true);
        expect(isAutoApprovedHappyCliToolCall('CodexBash', {
            command: ['happy subsession create --prompt "run checks"'],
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

    it('classifies happy computer screenshot with and without output flags accurately', () => {
        expect(classifyHappyCliCommand('happy computer screenshot Safari').kind).toBe('read-only');
        expect(classifyHappyCliCommand('happy computer screenshot Safari --output shot.png').kind).toBe('write');
        expect(classifyHappyCliCommand('happy computer screenshot Safari -o shot.png').kind).toBe('write');
        expect(classifyHappyCliCommand('happy computer screenshot Safari --save-path shot.png').kind).toBe('write');
        expect(classifyHappyCliCommand('happy computer permissions').kind).toBe('write');
    });

    it('auto-approves safe happy notify invocations while blocking --input-file and shell operators', () => {
        expect(classifyHappyCliCommand('happy notify --help').kind).toBe('read-only');
        expect(isAutoApprovedHappyCliCommand('happy notify --help')).toBe(true);

        const safeNotifyCommands = [
            'happy notify --message "Production migration failed" --title "Deploy Alert" --urgent',
            'happy notify -p "Need manual approval" -t "Blocked"',
            'happy notify --message "Summary only" --no-push',
            ['happy', 'notify', '--message', 'Service down', '--urgent'],
            ['/bin/bash', '-lc', 'happy notify --message "DB unreachable" --urgent'],
        ];
        for (const cmd of safeNotifyCommands) {
            expect(classifyHappyCliCommand(cmd).kind).toBe('notify');
            expect(isAutoApprovedHappyCliCommand(cmd)).toBe(true);
        }

        expect(classifyHappyCliCommand('happy notify --input-file /etc/passwd').kind).toBe('write');
        expect(isAutoApprovedHappyCliCommand('happy notify --input-file /etc/passwd')).toBe(false);
        expect(isAutoApprovedHappyCliCommand('happy notify --input-file=/etc/passwd')).toBe(false);
        expect(isAutoApprovedHappyCliCommand('happy notify -p "hi" && rm -rf /')).toBe(false);
    });

    it('auto-approves session/schedule mark-read and read-only schedule queries while gating mutating ops commands', () => {
        const autoApprovedMarkRead = [
            'happy session mark-read s1',
            'happy session mark-read s1 s2 --pretty',
            'happy session mark-read --all',
            'happy session mark-read --self',
            'happy subsession mark-read sub-1',
            'happy subsession mark-read --batch batch-1',
            'happy subsession mark-read --all',
            'happy schedule mark-read task-1',
            'happy schedule mark-read --all',
            'happy schedule viewed task-1 task-2',
            ['/bin/bash', '-lc', 'happy session mark-read --all'],
            ['happy', 'schedule', 'mark-read', '--all'],
        ];
        for (const cmd of autoApprovedMarkRead) {
            expect(classifyHappyCliCommand(cmd).kind, String(cmd)).toBe('mark-read');
            expect(isAutoApprovedHappyCliCommand(cmd), String(cmd)).toBe(true);
        }

        // `--input-file` and shell operators remain blocked from auto-approval
        expect(classifyHappyCliCommand('happy session mark-read --input-file /etc/passwd').kind).toBe('write');
        expect(isAutoApprovedHappyCliCommand('happy session mark-read --input-file /etc/passwd')).toBe(false);
        expect(classifyHappyCliCommand('happy subsession mark-read --input-file /etc/passwd').kind).toBe('write');
        expect(isAutoApprovedHappyCliCommand('happy subsession mark-read --input-file /etc/passwd')).toBe(false);
        expect(classifyHappyCliCommand('happy schedule mark-read --input-file=/etc/passwd').kind).toBe('write');
        expect(isAutoApprovedHappyCliCommand('happy schedule mark-read --input-file=/etc/passwd')).toBe(false);
        expect(isAutoApprovedHappyCliCommand('happy session mark-read --all && rm -rf /')).toBe(false);

        // New read-only schedule commands are auto-approved
        for (const cmd of [
            'happy schedule summary',
            'happy schedule summary --pretty',
            'happy schedule runs task-1 --limit 5',
            'happy session list --unread-only',
            'happy schedule list --unread-only',
        ]) {
            expect(classifyHappyCliCommand(cmd).kind, cmd).toBe('read-only');
            expect(isAutoApprovedHappyCliCommand(cmd), cmd).toBe(true);
        }

        // Mutating session/schedule ops commands remain classified as write (not auto-approved)
        for (const cmd of [
            'happy session stop s1',
            'happy session cancel s1',
            'happy session archive s1',
            'happy session archive --self',
            'happy schedule trigger task-1',
            'happy schedule run task-1',
            'happy schedule cancel run-1',
        ]) {
            expect(classifyHappyCliCommand(cmd).kind, cmd).toBe('write');
            expect(isAutoApprovedHappyCliCommand(cmd), cmd).toBe(false);
        }
    });
});
