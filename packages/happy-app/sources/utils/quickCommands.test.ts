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
    resolveSessionRepoKey,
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
