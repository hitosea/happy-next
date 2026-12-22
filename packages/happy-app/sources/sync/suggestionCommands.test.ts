import { beforeEach, describe, expect, it, vi } from 'vitest';

const { sessionsMap, capabilitiesMap } = vi.hoisted(() => ({
    sessionsMap: new Map<string, any>(),
    capabilitiesMap: {} as Record<string, any>,
}));

vi.mock('./storage', () => ({
    getSession: (id: string) => sessionsMap.get(id),
    storage: {
        getState: () => ({
            sessionCapabilities: capabilitiesMap,
        }),
    },
}));

vi.mock('./recentSuggestions', () => ({
    getRecentSuggestions: () => [],
}));

import { getAllCommands, IGNORED_COMMANDS, searchCommands } from './suggestionCommands';

function setSession(
    id: string,
    metadata: Record<string, unknown>,
    capabilities?: Record<string, unknown>,
    extra?: Record<string, unknown>,
) {
    sessionsMap.set(id, { id, metadata, ...extra });
    if (capabilities) {
        capabilitiesMap[id] = { capabilities };
    } else {
        delete capabilitiesMap[id];
    }
}

describe('suggestionCommands /compact coverage by flavor', () => {
    beforeEach(() => {
        sessionsMap.clear();
        for (const key of Object.keys(capabilitiesMap)) {
            delete capabilitiesMap[key];
        }
    });

    it('includes /compact for Claude sessions', async () => {
        setSession('s-claude-id', { claudeSessionId: 'c1', flavor: 'claude' });
        setSession('s-claude-flavor', { flavor: 'claude' });

        expect(getAllCommands('s-claude-id').map((c) => c.command)).toContain('compact');
        expect(getAllCommands('s-claude-flavor').map((c) => c.command)).toContain('compact');
        const matches = await searchCommands('s-claude-id', 'comp');
        expect(matches.map((c) => c.command)).toContain('compact');
    });

    it('includes /compact for Codex sessions', () => {
        setSession('s-codex', { flavor: 'codex' });
        const commands = getAllCommands('s-codex').map((c) => c.command);
        expect(commands).toContain('compact');
        expect(commands).toContain('review');
        expect(commands).toContain('goal');
    });

    it('includes /compact for Qoder and Qoder CN sessions without duplicates', () => {
        setSession('s-qoder', { flavor: 'qoder' });
        setSession('s-qodercn', { flavor: 'qodercn' });
        setSession('s-qoder-id', { qoderSessionId: 'q1' }, {
            slashCommandMetadata: [{ name: 'compact', description: 'Compact history', scope: 'SYSTEM', kind: 'command' }],
        });

        expect(getAllCommands('s-qoder').map((c) => c.command)).toContain('compact');
        expect(getAllCommands('s-qodercn').map((c) => c.command)).toContain('compact');
        expect(getAllCommands('s-qoder-id').filter((c) => c.command === 'compact')).toHaveLength(1);
    });

    it('includes /compact for Antigravity sessions even before capabilities report it', () => {
        setSession('s-agy', { flavor: 'antigravity' });
        expect(getAllCommands('s-agy').map((c) => c.command)).toContain('compact');

        setSession('s-agy-cap', { flavor: 'antigravity' }, {
            slashCommandMetadata: [{ name: 'compact', description: 'Compact conversation', scope: 'SYSTEM', kind: 'command' }],
        });
        expect(getAllCommands('s-agy-cap').filter((c) => c.command === 'compact')).toHaveLength(1);
    });

    it('includes /compact for DeepSeek sessions when reported via capabilities', () => {
        setSession('s-deepseek', { flavor: 'deepseek' }, {
            slashCommandMetadata: [{ name: 'compact', description: 'Compact conversation history', scope: 'SYSTEM', kind: 'command' }],
        });
        expect(getAllCommands('s-deepseek').map((c) => c.command)).toContain('compact');
    });

    it('does not include /compact for Gemini sessions', async () => {
        setSession('s-gemini', { flavor: 'gemini' });
        expect(getAllCommands('s-gemini').map((c) => c.command)).not.toContain('compact');
        const matches = await searchCommands('s-gemini', 'compact');
        expect(matches.map((c) => c.command)).not.toContain('compact');
    });

    it('shows /usage only for sessions supporting native account quota', () => {
        setSession('u-codex', { flavor: 'codex' });
        setSession('u-agy', { flavor: 'antigravity' });
        setSession('u-claude', { flavor: 'claude' });
        setSession('u-ds-key', { flavor: 'deepseek' }, { supportsAccountUsage: true, accountUsageMode: 'live-pull' });
        setSession('u-ds-dsh', { flavor: 'deepseek' }, { supportsAccountUsage: false, accountUsageMode: 'unsupported' });
        setSession('u-qoder', { flavor: 'qoder' }, { slashCommands: ['usage'], supportsAccountUsage: false });
        setSession('u-qodercn', { flavor: 'qodercn' }, { supportsAccountUsage: false });
        setSession('u-gemini', { flavor: 'gemini' }, { slashCommands: ['usage'], supportsAccountUsage: false });

        expect(getAllCommands('u-codex').map((c) => c.command)).toContain('usage');
        expect(getAllCommands('u-agy').map((c) => c.command)).toContain('usage');
        expect(getAllCommands('u-claude').map((c) => c.command)).toContain('usage');
        expect(getAllCommands('u-ds-key').map((c) => c.command)).toContain('usage');

        expect(getAllCommands('u-ds-dsh').map((c) => c.command)).not.toContain('usage');
        expect(getAllCommands('u-qoder').map((c) => c.command)).not.toContain('usage');
        expect(getAllCommands('u-qodercn').map((c) => c.command)).not.toContain('usage');
        expect(getAllCommands('u-gemini').map((c) => c.command)).not.toContain('usage');
    });
});

describe('suggestionCommands P0 built-in client commands', () => {
    beforeEach(() => {
        sessionsMap.clear();
        for (const key of Object.keys(capabilitiesMap)) {
            delete capabilitiesMap[key];
        }
    });

    it('removes model from IGNORED_COMMANDS', () => {
        expect(IGNORED_COMMANDS).not.toContain('model');
    });

    it('includes /fork and /duplicate for Antigravity, DeepSeek, and flavor fallbacks', () => {
        setSession('s-agy-id', { antigravitySessionId: 'a1' });
        setSession('s-ds-id', { deepseekSessionId: 'd1' });
        setSession('s-claude-flavor', { flavor: 'claude' });
        setSession('s-qodercn-flavor', { flavor: 'qodercn' });

        for (const id of ['s-agy-id', 's-ds-id', 's-claude-flavor', 's-qodercn-flavor']) {
            const names = getAllCommands(id).map((c) => c.command);
            expect(names).toContain('duplicate');
            expect(names).toContain('fork');
            expect(names).toContain('rename');
            expect(names).toContain('default');
            expect(names).toContain('model');
        }
    });

    it('exposes /plan dynamically based on happy-wire permissionModes', () => {
        for (const flavor of ['claude', 'gemini', 'antigravity', 'deepseek']) {
            setSession(`s-${flavor}`, { flavor });
            expect(getAllCommands(`s-${flavor}`).map((c) => c.command)).toContain('plan');
        }
        for (const flavor of ['codex', 'qoder', 'qodercn']) {
            setSession(`s-${flavor}`, { flavor });
            expect(getAllCommands(`s-${flavor}`).map((c) => c.command)).not.toContain('plan');
        }
    });

    it('exposes /effort only when the selected model declares efforts', () => {
        const models = [
            { code: 'claude-opus-4-6', value: 'Opus 4.6', efforts: [{ code: 'low' }, { code: 'high' }] },
            { code: 'gemini-2.5-pro', value: 'Gemini 2.5 Pro' },
        ];
        setSession('s-claude-effort', { flavor: 'claude' }, undefined, { modelMode: 'claude-opus-4-6:high' });
        setSession('s-gemini-no-effort', { flavor: 'gemini' }, undefined, { modelMode: 'gemini-2.5-pro' });

        expect(getAllCommands('s-claude-effort', { agentModels: models }).map((c) => c.command)).toContain('effort');
        expect(getAllCommands('s-gemini-no-effort', { agentModels: models }).map((c) => c.command)).not.toContain('effort');
    });

    it('keeps a same-name REPO/USER/PLUGIN skill alongside the built-in SYSTEM command', () => {
        setSession('s-skill-clash', { flavor: 'claude', claudeSessionId: 'c-clash' }, {
            slashCommands: ['plan'],
            slashCommandMetadata: [
                { name: 'plan', description: 'Custom repo plan skill', scope: 'REPO', kind: 'skill' },
            ],
        });

        const planItems = getAllCommands('s-skill-clash').filter((c) => c.command === 'plan');
        expect(planItems).toHaveLength(2);
        expect(planItems.some((c) => c.scope === 'SYSTEM' && c.kind === 'command')).toBe(true);
        expect(planItems.some((c) => c.scope === 'REPO' && c.kind === 'skill')).toBe(true);
    });

    it('does not duplicate REPO/USER/PLUGIN/SYSTEM skills when CLI reports both slashCommandMetadata and slashCommands', async () => {
        const realisticCapabilities = {
            slashCommands: [
                'happy-cli-install',
                '/create-plugin',
                'release-plugin',
                'my-user-cmd',
                'orchestrator',
                'legacy-only-cmd',
            ],
            slashCommandMetadata: [
                { name: 'happy-cli-install', description: 'Builds packages/happy-cli', scope: 'REPO', kind: 'skill' },
                { name: 'create-plugin', description: 'Create a plugin', scope: 'PLUGIN', kind: 'skill', source: 'dootask' },
                { name: 'release-plugin', description: 'Release a plugin', scope: 'PLUGIN', kind: 'skill', source: 'dootask' },
                { name: 'my-user-cmd', description: 'Personal command', scope: 'USER', kind: 'command' },
                { name: 'orchestrator', description: 'Delegate work to subsessions', scope: 'SYSTEM', kind: 'skill' },
            ],
        };

        for (const [id, metadata] of [
            ['s-dual-agy', { flavor: 'antigravity', antigravitySessionId: 'a1' }],
            ['s-dual-claude', { flavor: 'claude', claudeSessionId: 'c1' }],
            ['s-dual-qoder', { flavor: 'qoder', qoderSessionId: 'q1' }],
        ] as const) {
            setSession(id, metadata, realisticCapabilities);
            const all = getAllCommands(id);

            for (const name of ['happy-cli-install', 'create-plugin', 'release-plugin', 'my-user-cmd', 'orchestrator', 'legacy-only-cmd']) {
                const matches = all.filter((c) => c.command === name);
                expect(matches, `${id}: ${name}`).toHaveLength(1);
            }

            // Invariant: structured skills must never produce an accompanying bare fallback entry.
            const install = all.find((c) => c.command === 'happy-cli-install');
            expect(install).toMatchObject({ scope: 'REPO', kind: 'skill', description: 'Builds packages/happy-cli' });

            const pluginSkill = all.find((c) => c.command === 'create-plugin');
            expect(pluginSkill).toMatchObject({ scope: 'PLUGIN', kind: 'skill', source: 'dootask' });

            const searchResults = await searchCommands(id, 'in');
            expect(searchResults.filter((c) => c.command === 'happy-cli-install')).toHaveLength(1);
            expect(searchResults.filter((c) => c.command === 'create-plugin')).toHaveLength(1);
        }
    });
});

describe('suggestionCommands P1 /resume, /sessions, /context, /new, and /compact hints', () => {
    beforeEach(() => {
        sessionsMap.clear();
        for (const key of Object.keys(capabilitiesMap)) {
            delete capabilitiesMap[key];
        }
    });

    it('removes resume from IGNORED_COMMANDS and exposes /resume, /sessions, /context, /new for all agents', () => {
        expect(IGNORED_COMMANDS).not.toContain('resume');
        for (const flavor of ['claude', 'codex', 'gemini', 'antigravity', 'deepseek', 'qoder', 'qodercn']) {
            setSession(`s-p1-${flavor}`, { flavor });
            const commands = getAllCommands(`s-p1-${flavor}`);
            const names = commands.map((c) => c.command);
            expect(names).toContain('resume');
            expect(names).toContain('sessions');
            expect(names).toContain('context');
            expect(names).toContain('new');
            const newCmd = commands.find((c) => c.command === 'new');
            expect(newCmd?.description).toContain('/clear');
            expect(newCmd?.descriptionKey).toBe('session.slashCommands.newDescription');
        }
    });

    it('attaches [instructions] argumentHint to /compact for claude/antigravity/qoder/qodercn and marks codex/deepseek bare-only', () => {
        for (const flavor of ['claude', 'antigravity', 'qoder', 'qodercn']) {
            setSession(`s-c-${flavor}`, { flavor });
            const compact = getAllCommands(`s-c-${flavor}`).find((c) => c.command === 'compact');
            expect(compact?.argumentHint).toBe('[instructions]');
            expect(compact?.supportsArguments).toBe(true);
        }

        setSession('s-c-codex', { flavor: 'codex' });
        const codexCompact = getAllCommands('s-c-codex').find((c) => c.command === 'compact');
        expect(codexCompact?.argumentHint).toBeUndefined();
        expect(codexCompact?.supportsArguments).toBe(false);

        setSession('s-c-deepseek-pre', { flavor: 'deepseek' });
        const dsPreCompact = getAllCommands('s-c-deepseek-pre').find((c) => c.command === 'compact');
        expect(dsPreCompact?.argumentHint).toBeUndefined();
        expect(dsPreCompact?.supportsArguments).toBe(false);

        setSession('s-c-deepseek', { flavor: 'deepseek' }, {
            slashCommandMetadata: [{ name: 'compact', description: 'Compact history', scope: 'SYSTEM', kind: 'command' }],
        });
        const dsCompact = getAllCommands('s-c-deepseek').find((c) => c.command === 'compact');
        expect(dsCompact?.argumentHint).toBeUndefined();
        expect(dsCompact?.supportsArguments).toBe(false);
    });

    it('exposes /btw and /side strictly when supportsSideQuestion is true', async () => {
        setSession('s-claude-native', { flavor: 'claude', claudeSessionId: 'c-native' }, {
            supportsSideQuestion: true,
            sideQuestionMode: 'cache-safe',
        });
        setSession('s-codex-native', { flavor: 'codex', codexSessionId: 'x-native' }, {
            supportsSideQuestion: true,
            sideQuestionMode: 'ephemeral-fork',
        });
        setSession('s-claude-legacy', { flavor: 'claude', claudeSessionId: 'c-old' }, {
            supportsSideQuestion: false,
            slashCommands: ['btw', 'side', 'compact'],
            slashCommandMetadata: [
                { name: 'btw', description: 'Legacy', scope: 'SYSTEM', kind: 'command' },
                { name: 'side', description: 'Legacy', scope: 'SYSTEM', kind: 'command' },
            ],
        });
        setSession('s-antigravity', { flavor: 'antigravity' }, { supportsSideQuestion: false });
        setSession('s-qoder', { flavor: 'qoder' }, { supportsSideQuestion: false });
        setSession('s-qodercn', { flavor: 'qodercn' }, { supportsSideQuestion: false });
        setSession('s-deepseek', { flavor: 'deepseek' }, { supportsSideQuestion: false });
        setSession('s-gemini-no-side', { flavor: 'gemini' }, { supportsSideQuestion: false });

        expect(getAllCommands('s-claude-native').map((c) => c.command)).toEqual(expect.arrayContaining(['btw', 'side']));
        expect(getAllCommands('s-codex-native').map((c) => c.command)).toEqual(expect.arrayContaining(['btw', 'side']));
        expect((await searchCommands('s-claude-native', 'bt')).map((c) => c.command)).toContain('btw');
        expect((await searchCommands('s-codex-native', 'si')).map((c) => c.command)).toContain('side');

        for (const unsupportedId of ['s-claude-legacy', 's-antigravity', 's-qoder', 's-qodercn', 's-deepseek', 's-gemini-no-side']) {
            const names = getAllCommands(unsupportedId).map((c) => c.command);
            expect(names).not.toContain('btw');
            expect(names).not.toContain('side');
        }
    });
});
