import { describe, expect, it } from 'vitest';
import { settingsDefaults, settingsParse } from '@/sync/settings';
import {
    filterQuickCommands,
    formatRepoKeyLabel,
    MAX_QUICK_COMMAND_CONTENT_LENGTH,
    MAX_QUICK_COMMAND_NAME_LENGTH,
    MAX_QUICK_COMMANDS,
    QuickCommandSchema,
    removeQuickCommand,
    resolveNewSessionRepoKeys,
    resolveSessionRepoKey,
    resolveSessionRepoKeys,
    resolveTerminalRepoKeys,
    upsertQuickCommand,
    type QuickCommand,
} from './quickCommands';

describe('quickCommands schema, guardrails & CRUD', () => {
    it('validates schema and enforces repoKey when scope is repo', () => {
        expect(QuickCommandSchema.safeParse({
            id: 'q1',
            name: 'Run tests',
            scope: 'global',
            action: 'terminal-command',
            content: 'yarn test',
            autoSubmit: true,
        }).success).toBe(true);

        expect(QuickCommandSchema.safeParse({
            id: 'q2',
            name: 'Repo check',
            scope: 'repo',
            action: 'agent-prompt',
            content: 'Review changes',
        }).success).toBe(false);
    });

    it('enforces name length, content length, repoKey, and max command count guardrails', () => {
        expect(upsertQuickCommand([], {
            name: '   ',
            scope: 'global',
            action: 'agent-prompt',
            content: 'hello',
        })).toEqual({ ok: false, error: 'name-required' });

        expect(upsertQuickCommand([], {
            name: 'a'.repeat(MAX_QUICK_COMMAND_NAME_LENGTH + 1),
            scope: 'global',
            action: 'agent-prompt',
            content: 'hello',
        })).toEqual({ ok: false, error: 'name-too-long' });

        expect(upsertQuickCommand([], {
            name: 'Long',
            scope: 'global',
            action: 'agent-prompt',
            content: 'x'.repeat(MAX_QUICK_COMMAND_CONTENT_LENGTH + 1),
        })).toEqual({ ok: false, error: 'content-too-long' });

        expect(upsertQuickCommand([], {
            name: 'Missing repo',
            scope: 'repo',
            action: 'agent-prompt',
            content: 'hello',
        })).toEqual({ ok: false, error: 'repo-key-required' });

        const fullList: QuickCommand[] = Array.from({ length: MAX_QUICK_COMMANDS }, (_, i) => ({
            id: `qc-${i}`,
            name: `Cmd ${i}`,
            scope: 'global',
            action: 'agent-prompt',
            content: `Prompt ${i}`,
        }));
        expect(upsertQuickCommand(fullList, {
            name: 'Overflow',
            scope: 'global',
            action: 'agent-prompt',
            content: 'boom',
        })).toEqual({ ok: false, error: 'max-limit-reached' });

        // Updating an existing item at the limit still succeeds
        const updateOk = upsertQuickCommand(fullList, {
            id: 'qc-0',
            name: 'Updated',
            scope: 'global',
            action: 'agent-prompt',
            content: 'Updated prompt',
        });
        expect(updateOk.ok).toBe(true);
    });

    it('filters by action, repo scope, and search query with repo-first ordering', () => {
        const list: QuickCommand[] = [
            { id: '1', name: 'Z Global Prompt', scope: 'global', action: 'agent-prompt', content: 'review pr' },
            { id: '2', name: 'A Repo Prompt', scope: 'repo', repoKey: 'org/app', action: 'agent-prompt', content: 'run typecheck' },
            { id: '3', name: 'Other Repo Prompt', scope: 'repo', repoKey: 'org/other', action: 'agent-prompt', content: 'other' },
            { id: '4', name: 'Terminal Test', scope: 'repo', repoKey: 'org/app', action: 'terminal-command', content: 'yarn test', autoSubmit: true },
        ];

        const prompts = filterQuickCommands(list, { action: 'agent-prompt', repoKey: 'org/app' });
        expect(prompts.map((item) => item.id)).toEqual(['2', '1']);

        const terminal = filterQuickCommands(list, { action: 'terminal-command', repoKey: 'org/app' });
        expect(terminal.map((item) => item.id)).toEqual(['4']);

        const searched = filterQuickCommands(list, { action: 'agent-prompt', repoKey: 'org/app', query: 'typecheck' });
        expect(searched.map((item) => item.id)).toEqual(['2']);

        // matchNameOnly matches name only (ignores content and repoKey)
        const nameOnlyContentHit = filterQuickCommands(list, {
            action: 'agent-prompt',
            repoKey: 'org/app',
            query: 'typecheck',
            matchNameOnly: true,
        });
        expect(nameOnlyContentHit).toEqual([]);

        const nameOnlyRepoKeyHit = filterQuickCommands(list, {
            action: 'agent-prompt',
            repoKey: 'org/app',
            query: 'org/app',
            matchNameOnly: true,
        });
        expect(nameOnlyRepoKeyHit).toEqual([]);

        const nameOnlyNameHit = filterQuickCommands(list, {
            action: 'agent-prompt',
            repoKey: 'org/app',
            query: 'repo prompt',
            matchNameOnly: true,
        });
        expect(nameOnlyNameHit.map((item) => item.id)).toEqual(['2']);
    });

    it('matches repo-scoped commands against multiple candidate repoKeys across Session and Terminal', () => {
        const list: QuickCommand[] = [
            { id: 'gh', name: 'GitHub Repo Cmd', scope: 'repo', repoKey: 'hitosea/happy-next', action: 'terminal-command', content: 'yarn test' },
            { id: 'base', name: 'Worktree Base Cmd', scope: 'repo', repoKey: '/home/dev/happy-next', action: 'terminal-command', content: 'git status' },
            { id: 'wt', name: 'Worktree Path Cmd', scope: 'repo', repoKey: '/home/dev/happy-next/.wt/feat', action: 'terminal-command', content: 'yarn typecheck' },
            { id: 'other', name: 'Other Repo Cmd', scope: 'repo', repoKey: 'hitosea/other', action: 'terminal-command', content: 'echo nope' },
        ];

        const sessionKeys = resolveSessionRepoKeys({
            githubRepo: 'hitosea/happy-next',
            worktreeBasePath: '/home/dev/happy-next/',
            path: '/home/dev/happy-next/.wt/feat/',
        });
        expect(sessionKeys).toEqual(['hitosea/happy-next', '/home/dev/happy-next', '/home/dev/happy-next/.wt/feat']);

        const terminalKeys = resolveTerminalRepoKeys(
            '/home/dev/happy-next/.wt/feat/packages/happy-app',
            {
                githubRepo: 'hitosea/happy-next',
                worktreeBasePath: '/home/dev/happy-next',
                path: '/home/dev/happy-next/.wt/feat',
            },
        );
        expect(terminalKeys).toEqual([
            'hitosea/happy-next',
            '/home/dev/happy-next',
            '/home/dev/happy-next/.wt/feat',
            '/home/dev/happy-next/.wt/feat/packages/happy-app',
        ]);

        const matchedInTerminal = filterQuickCommands(list, { action: 'terminal-command', repoKeys: terminalKeys });
        expect(matchedInTerminal.map((item) => item.id)).toEqual(['gh', 'base', 'wt']);

        const fallbackKeys = resolveTerminalRepoKeys(undefined, {
            githubRepo: 'hitosea/happy-next',
            path: '/home/dev/happy-next',
        });
        expect(fallbackKeys).toEqual(['hitosea/happy-next', '/home/dev/happy-next']);
    });

    it('resolves new-session repoKeys preferring explicit or same-machine session githubRepo before paths', () => {
        const keys = resolveNewSessionRepoKeys({
            paths: ['/home/dev/happy-next/'],
            machineId: 'machine-1',
            sessions: [
                {
                    metadata: {
                        machineId: 'machine-2',
                        githubRepo: 'other/repo',
                        path: '/home/dev/happy-next',
                    },
                },
                {
                    metadata: {
                        machineId: 'machine-1',
                        githubRepo: 'hitosea/happy-next',
                        worktreeBasePath: '/home/dev/happy-next',
                        path: '/home/dev/happy-next/.wt/feat',
                    },
                },
            ],
        });
        expect(keys).toEqual(['hitosea/happy-next', '/home/dev/happy-next']);

        const explicitKeys = resolveNewSessionRepoKeys({
            githubRepo: 'explicit/repo',
            paths: ['/home/dev/repo-a', '/home/dev/repo-b/', '/home/dev/repo-a'],
            machineId: 'machine-1',
            sessions: [],
        });
        expect(explicitKeys).toEqual(['explicit/repo', '/home/dev/repo-a', '/home/dev/repo-b']);
    });

    it('resolves repoKey and formats labels cleanly', () => {
        expect(resolveSessionRepoKey({ githubRepo: 'hitosea/happy-next', path: '/tmp/wt' })).toBe('hitosea/happy-next');
        expect(resolveSessionRepoKey({ worktreeBasePath: '/home/dev/repo/', path: '/home/dev/repo/.wt/a' })).toBe('/home/dev/repo');
        expect(formatRepoKeyLabel('hitosea/happy-next')).toBe('hitosea/happy-next');
        expect(formatRepoKeyLabel('/home/dev/my-project/')).toBe('my-project');
    });

    it('round-trips quickCommands through encrypted settingsParse and supports delete', () => {
        const created = upsertQuickCommand(settingsDefaults.quickCommands, {
            name: 'Lint',
            scope: 'global',
            action: 'terminal-command',
            content: 'yarn lint',
            autoSubmit: true,
        });
        expect(created.ok).toBe(true);
        if (!created.ok) return;

        const parsed = settingsParse({ quickCommands: created.commands });
        expect(parsed.quickCommands).toEqual(created.commands);
        expect(removeQuickCommand(parsed.quickCommands, created.item.id)).toEqual([]);
    });
});
