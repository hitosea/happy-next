import { beforeEach, describe, expect, it, vi } from 'vitest';

const { searchCommands, searchSkills, getAllCommands, getSkillsFromSession, getCapabilityCommands, searchCapabilitySkills, searchSessionMentions, quickCommandsList } = vi.hoisted(() => ({
    searchCommands: vi.fn(),
    searchSkills: vi.fn(),
    getAllCommands: vi.fn(),
    getSkillsFromSession: vi.fn(),
    getCapabilityCommands: vi.fn(),
    searchCapabilitySkills: vi.fn(),
    searchSessionMentions: vi.fn(),
    quickCommandsList: [] as any[],
}));

vi.mock('@/components/AgentInputSuggestionView', () => ({
    CommandSuggestion: () => null,
    FileMentionSuggestion: () => null,
    QuickCommandSuggestion: () => null,
    SessionMentionSuggestion: () => null,
    SkillSuggestion: () => null,
}));

vi.mock('@/sync/suggestionSession', () => ({ searchSessionMentions }));
vi.mock('@/text', () => ({
    t: (key: string) => {
        if (key === 'agentInput.suggestion.subsessionsSection') return 'Subsessions';
        if (key === 'agentInput.suggestion.otherSessionsSection') return 'Other sessions';
        return key;
    },
}));

vi.mock('@/sync/suggestionCommands', () => ({ searchCommands, getAllCommands, getCapabilityCommands }));
vi.mock('@/sync/suggestionSkills', () => ({
    searchSkills,
    searchCapabilitySkills,
    getSkillsFromSession,
    resolveSkillScope: (skill: { scope: string; plugin?: string }) => (skill.plugin || skill.scope === 'PLUGIN' ? 'PLUGIN' : skill.scope === 'ADMIN' ? 'SYSTEM' : skill.scope),
    resolveSkillSource: (skill: { source?: string; plugin?: string }) => skill.source || skill.plugin,
}));
vi.mock('@/sync/recentSuggestions', () => ({ getRecentSuggestions: () => [] }));
vi.mock('@/sync/suggestionFile', () => ({ searchFiles: vi.fn() }));
vi.mock('@/sync/sync', () => ({
    sync: { fetchSessionCapabilities: vi.fn() },
}));
vi.mock('@/sync/storage', () => ({
    getSession: () => ({ metadata: { flavor: 'codex', githubRepo: 'org/repo', path: '/repo' } }),
    storage: {
        getState: () => ({
            sessionCapabilities: {
                session: { capabilities: {} },
            },
            settings: {
                quickCommands: quickCommandsList,
            },
        }),
    },
}));

import { getNewSessionSuggestions, getSuggestions } from './suggestions';

describe('getSuggestions', () => {
    beforeEach(() => {
        searchCommands.mockReset();
        searchSkills.mockReset();
        searchCommands.mockResolvedValue([]);
        searchSkills.mockReturnValue([]);
        getAllCommands.mockReset().mockReturnValue([]);
        getSkillsFromSession.mockReset().mockReturnValue([]);
        searchSessionMentions.mockReset().mockReturnValue({ items: [], hasSubsessions: false });
        quickCommandsList.length = 0;
    });

    it('includes commands and skills with their real scope labels when completing a slash query', async () => {
        getAllCommands.mockReturnValue([
            { command: 'compact', description: 'Compact conversation', scope: 'SYSTEM', kind: 'command' },
        ]);
        getSkillsFromSession.mockReturnValue([
            {
                name: 'dootask:create-plugin',
                description: 'Create plugin',
                scope: 'USER',
                plugin: 'dootask',
                source: 'dootask',
                path: '/skills/dootask/SKILL.md',
            },
        ]);

        const suggestions = await getSuggestions('session', '/');

        expect(suggestions.map((suggestion) => suggestion.text)).toEqual([
            '$dootask:create-plugin',
            '/compact',
        ]);

        const skillElement = (suggestions[0].component as unknown as () => { props: Record<string, unknown> })();
        expect(skillElement.props.scope).toBe('PLUGIN');
        expect(skillElement.props.source).toBe('dootask');
    });

    it('ranks slash commands and skills by scope priority when empty and by match relevance when typing', async () => {
        getAllCommands.mockReturnValue([
            { command: 'review', description: 'Review changes', scope: 'SYSTEM' },
            { command: 'clear', description: 'Clear the conversation', scope: 'SYSTEM' },
        ]);
        getSkillsFromSession.mockReturnValue([
            { name: 'imagegen', description: 'Generate images', scope: 'SYSTEM', path: '/skills/imagegen/SKILL.md' },
            { name: 'debug-helper', description: 'Review crashes', scope: 'USER', path: '/skills/debug-helper/SKILL.md' },
            { name: 'happy-ota', description: 'Publish OTA', scope: 'REPO', path: '/repo/.agents/skills/happy-ota/SKILL.md' },
        ]);

        expect((await getSuggestions('session', '/')).map((suggestion) => suggestion.text)).toEqual([
            '$happy-ota',
            '$debug-helper',
            '/clear',
            '$imagegen',
            '/review',
        ]);
        expect((await getSuggestions('session', '/rev')).map((suggestion) => suggestion.text)).toEqual([
            '/review',
            '$debug-helper',
        ]);
    });

    it('only shows subcommands after a slash command and space', async () => {
        searchCommands.mockResolvedValue([
            { command: 'review base', description: 'Review against a base branch' },
            { command: 'review commit', description: 'Review a commit' },
        ]);
        searchSkills.mockReturnValue([
            {
                name: 'review-helper',
                description: 'Help with reviews',
                scope: 'SYSTEM',
                path: '/skills/review-helper/SKILL.md',
            },
        ]);

        const suggestions = await getSuggestions('session', '/review ');

        expect(suggestions.map((suggestion) => suggestion.text)).toEqual([
            '/review base',
            '/review commit',
        ]);
        expect(getSkillsFromSession).not.toHaveBeenCalled();
    });

    it('shows no suggestions for free-form command arguments without subcommands', async () => {
        const suggestions = await getSuggestions('session', '/custom argument');

        expect(suggestions).toEqual([]);
        expect(searchCommands).toHaveBeenCalledWith('session', 'custom argument');
        expect(getSkillsFromSession).not.toHaveBeenCalled();
    });

    it('keeps dollar completion limited to skills with the scope label', async () => {
        searchSkills.mockReturnValue([
            {
                name: 'imagegen',
                description: 'Generate images',
                scope: 'SYSTEM',
                path: '/skills/imagegen/SKILL.md',
            },
        ]);

        const suggestions = await getSuggestions('session', '$image');

        expect(suggestions.map((suggestion) => suggestion.text)).toEqual(['$imagegen']);
        expect(searchCommands).not.toHaveBeenCalled();

        const skillElement = (suggestions[0].component as unknown as () => { props: Record<string, unknown> })();
        expect(skillElement.props.scope).toBe('SYSTEM');
    });

    it('marks same-name non-built-in slash skills with bypassClientSlashCommand and distinct keys', async () => {
        getAllCommands.mockReturnValue([
            { command: 'plan', description: 'Enter plan mode', scope: 'SYSTEM', kind: 'command' },
            { command: 'plan', description: 'Repo planning skill', scope: 'REPO', kind: 'skill' },
        ]);

        const suggestions = await getSuggestions('session', '/plan');
        expect(suggestions).toHaveLength(2);
        expect(new Set(suggestions.map((s) => s.key)).size).toBe(2);
        const repoSkill = suggestions.find((s) => s.scope === 'REPO');
        const builtIn = suggestions.find((s) => !s.bypassClientSlashCommand);
        expect(repoSkill?.bypassClientSlashCommand).toBe(true);
        expect(builtIn?.key).toBe('cmd-plan');
    });

    it('surfaces matching agent-prompt Quick Commands after slash commands in / autocomplete', async () => {
        getAllCommands.mockReturnValue([
            { command: 'compact', description: 'Compact history', argumentHint: '[instructions]', scope: 'SYSTEM', kind: 'command' },
        ]);
        quickCommandsList.push(
            { id: 'qc-1', name: 'Review PR', scope: 'repo', repoKey: 'org/repo', action: 'agent-prompt', content: 'Review my diff carefully', autoSubmit: false },
            { id: 'qc-2', name: 'Run Shell', scope: 'global', action: 'terminal-command', content: 'yarn test', autoSubmit: true },
        );

        const suggestions = await getSuggestions('session', '/');
        expect(suggestions.map((s) => s.key)).toEqual(['cmd-compact', 'quick-qc-1']);
        expect(suggestions[1].kind).toBe('quick-command');
        expect(suggestions[1].quickCommand?.id).toBe('qc-1');
    });

    it('ranks built-in /plan ahead of Quick Commands and only matches Quick Command names (not content or repoKey)', async () => {
        getAllCommands.mockReturnValue([
            { command: 'plan', description: 'Enter plan mode', scope: 'SYSTEM', kind: 'command' },
        ]);
        quickCommandsList.push(
            {
                id: 'qc-body-only',
                name: 'Audit Diff',
                scope: 'repo',
                repoKey: 'org/repo',
                action: 'agent-prompt',
                content: 'Create a detailed implementation plan before editing files',
                autoSubmit: true,
            },
            {
                id: 'qc-name-match',
                name: 'Plan Release',
                scope: 'global',
                action: 'agent-prompt',
                content: 'Draft release checklist',
                autoSubmit: false,
            },
        );

        const suggestions = await getSuggestions('session', '/plan');
        expect(suggestions.map((s) => s.key)).toEqual(['cmd-plan', 'quick-qc-name-match']);
        expect(suggestions.some((s) => s.key === 'quick-qc-body-only')).toBe(false);
    });

    it('matches repo-scoped Quick Commands saved with either githubRepo or filesystem path', async () => {
        quickCommandsList.push(
            { id: 'qc-path', name: 'Local Path Cmd', scope: 'repo', repoKey: '/repo', action: 'agent-prompt', content: 'Check local path' },
            { id: 'qc-other', name: 'Other Repo Cmd', scope: 'repo', repoKey: '/other', action: 'agent-prompt', content: 'Other' },
        );

        const suggestions = await getSuggestions('session', '/');
        expect(suggestions.map((s) => s.key)).toEqual(['quick-qc-path']);
    });
});

describe('getNewSessionSuggestions', () => {
    const capabilities = {
        slashCommandMetadata: [],
        skills: [{ name: 'imagegen', description: 'Generate images', scope: 'USER' as const, path: '/skills/imagegen/SKILL.md' }],
    };

    beforeEach(() => {
        getCapabilityCommands.mockReset();
        searchCapabilitySkills.mockReset();
        quickCommandsList.length = 0;
        getCapabilityCommands.mockReturnValue([
            { command: 'release', description: 'Cut a release', scope: 'REPO', kind: 'skill' },
            { command: 'orchestrator:codex', description: 'Delegate work', scope: 'SYSTEM', kind: 'command' },
        ]);
        searchCapabilitySkills.mockReturnValue([
            { name: 'imagegen', description: 'Generate images', scope: 'USER', path: '/skills/imagegen/SKILL.md' },
        ]);
    });

    it('ranks discovered commands and skills together for a slash query', () => {
        expect(getNewSessionSuggestions(capabilities, 'codex', '/').map((suggestion) => suggestion.text))
            .toEqual(['/release', '$imagegen', '/orchestrator:codex']);
        expect(getNewSessionSuggestions(capabilities, 'codex', '/rel').map((suggestion) => suggestion.text))
            .toEqual(['/release']);
        expect(getCapabilityCommands).toHaveBeenCalledWith(capabilities);
    });

    it('shows nothing once a slash command is followed by arguments', () => {
        expect(getNewSessionSuggestions(capabilities, 'claude', '/release now')).toEqual([]);
        expect(getCapabilityCommands).not.toHaveBeenCalled();
    });

    it('limits dollar completion to skills', () => {
        const suggestions = getNewSessionSuggestions(capabilities, 'claude', '$img');

        expect(getCapabilityCommands).not.toHaveBeenCalled();
        expect(suggestions.map((suggestion) => suggestion.text)).toEqual(['$imagegen']);
    });

    it('supports # session mentions in existing and new sessions with subsession section labels', async () => {
        searchSessionMentions.mockReturnValue({
            hasSubsessions: true,
            items: [
                {
                    id: 'sub-1',
                    title: 'Worker One',
                    insertText: '#Worker One(sub-1)',
                    group: 'subsession',
                    isParent: false,
                    status: 'online',
                },
                {
                    id: 'other-1',
                    title: 'Main Repo',
                    insertText: '#Main Repo(other-1)',
                    group: 'other',
                    isParent: false,
                    status: 'online',
                },
            ],
        });

        const grouped = await getSuggestions('session', '#');
        expect(grouped.map((s) => ({ text: s.text, sectionLabel: s.sectionLabel }))).toEqual([
            { text: '#Worker One(sub-1)', sectionLabel: 'Subsessions' },
            { text: '#Main Repo(other-1)', sectionLabel: 'Other sessions' },
        ]);

        // Markdown headings like `##` should not trigger session suggestions
        expect(await getSuggestions('session', '##')).toEqual([]);

        // Flat list without section labels when there are no subsessions
        searchSessionMentions.mockReturnValue({
            hasSubsessions: false,
            items: [
                {
                    id: 'other-1',
                    title: 'Main Repo',
                    insertText: '#Main Repo(other-1)',
                    group: 'other',
                    isParent: false,
                    status: 'online',
                },
            ],
        });
        const newSessionMentions = getNewSessionSuggestions(capabilities, 'claude', '#main');
        expect(searchSessionMentions).toHaveBeenLastCalledWith(null, 'main');
        expect(newSessionMentions.map((s) => ({ text: s.text, sectionLabel: s.sectionLabel }))).toEqual([
            { text: '#Main Repo(other-1)', sectionLabel: undefined },
        ]);
    });

    it('surfaces matching agent-prompt Quick Commands in / autocomplete for new sessions (including without capabilities)', () => {
        quickCommandsList.push(
            { id: 'qc-repo', name: 'Review Diff', scope: 'repo', repoKey: 'org/repo', action: 'agent-prompt', content: 'Review my diff', autoSubmit: false },
            { id: 'qc-global', name: 'Summarize Repo', scope: 'global', action: 'agent-prompt', content: 'Summarize repository', autoSubmit: true },
            { id: 'qc-other', name: 'Other Repo', scope: 'repo', repoKey: 'org/other', action: 'agent-prompt', content: 'Other repo prompt' },
            { id: 'qc-term', name: 'Run Shell', scope: 'global', action: 'terminal-command', content: 'yarn test', autoSubmit: true },
        );

        const withCaps = getNewSessionSuggestions(capabilities, 'claude', '/', { repoKeys: ['org/repo', '/repo'] });
        expect(withCaps.map((s) => s.key)).toEqual([
            'cmd-skill-REPO--release',
            'skill-USER-/skills/imagegen/SKILL.md',
            'cmd-orchestrator:codex',
            'quick-qc-repo',
            'quick-qc-global',
        ]);
        expect(withCaps[3].kind).toBe('quick-command');
        expect(withCaps[3].quickCommand?.id).toBe('qc-repo');

        // Still returns matching Quick Commands when daemon capabilities are unavailable
        const withoutCaps = getNewSessionSuggestions(null, 'claude', '/rev', { repoKeys: ['org/repo'] });
        expect(withoutCaps.map((s) => s.key)).toEqual(['quick-qc-repo']);

        // Only matches Quick Command names (not content) and hides after whitespace
        expect(getNewSessionSuggestions(null, 'claude', '/repository', { repoKeys: ['org/repo'] })).toEqual([]);
        expect(getNewSessionSuggestions(null, 'claude', '/rev now', { repoKeys: ['org/repo'] })).toEqual([]);
        expect(getNewSessionSuggestions(null, 'claude', '$img')).toEqual([]);
    });
});
