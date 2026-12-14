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

import { getAllCommands, searchCommands } from './suggestionCommands';

function setSession(id: string, metadata: Record<string, unknown>, capabilities?: Record<string, unknown>) {
    sessionsMap.set(id, { id, metadata });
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
});
