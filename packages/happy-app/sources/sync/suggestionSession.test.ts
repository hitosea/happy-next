import { describe, expect, it, vi } from 'vitest';
import type { Session } from '@/sync/storageTypes';

vi.mock('@/text', () => ({
    t: (key: string) => key,
}));
vi.mock('@/sync/storage', () => ({
    storage: {
        getState: () => ({ sessions: {} }),
    },
}));
vi.mock('@/sync/sync', () => ({ sessionLastViewedAt: new Map(), sync: {} }));
vi.mock('@/sync/ops', () => ({ sessionUpdateMetadataFields: vi.fn() }));

import { formatSessionMentionText, searchSessionMentions } from './suggestionSession';

function makeSession(overrides: Partial<Session> & { id: string }): Session {
    return {
        seq: 1,
        createdAt: 1000,
        updatedAt: 1000,
        active: true,
        activeAt: 1000,
        lastMessageAt: 1000,
        metadata: {
            path: '/workspace/happy-next',
            host: 'dev-box',
            flavor: 'claude',
            summary: { text: `Session ${overrides.id}`, updatedAt: 1000 },
        },
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 0,
        thinking: false,
        thinkingAt: 0,
        presence: 'online',
        ...overrides,
    };
}

describe('formatSessionMentionText', () => {
    it('formats title and sessionId as #title(sessionId) with normalized whitespace', () => {
        expect(formatSessionMentionText('  Fix   auth\nbug  ', 'sess_123')).toBe('#Fix auth bug(sess_123)');
        expect(formatSessionMentionText('', 'sess_123')).toBe('#sess_123(sess_123)');
    });
});

describe('searchSessionMentions', () => {
    it('places subsessions first when current session has subsessions, excludes self, and orders online > offline > archived', () => {
        const current = makeSession({ id: 'root-1' });
        const childIdle = makeSession({
            id: 'child-idle',
            parentSessionId: 'root-1',
            active: true,
            lastMessageAt: 2000,
            metadata: { path: '/repo', host: 'h', flavor: 'codex', summary: { text: 'Child Idle', updatedAt: 2000 } },
        });
        const childThinking = makeSession({
            id: 'child-thinking',
            parentSessionId: 'root-1',
            active: true,
            thinking: true,
            lastMessageAt: 1500,
            metadata: { path: '/repo', host: 'h', flavor: 'claude', summary: { text: 'Child Thinking', updatedAt: 1500 } },
        });
        const grandChild = makeSession({
            id: 'grand-1',
            parentSessionId: 'child-idle',
            active: false,
            lastMessageAt: 3000,
            metadata: { path: '/repo', host: 'h', flavor: 'gemini', summary: { text: 'Grand Child', updatedAt: 3000 } },
        });
        const archivedChild = makeSession({
            id: 'child-archived',
            parentSessionId: 'root-1',
            active: false,
            lastMessageAt: 9500,
            subsessionStatus: 'archived',
        });
        const otherActive = makeSession({
            id: 'other-active',
            active: true,
            lastMessageAt: 4000,
            metadata: { path: '/other/api', host: 'h', flavor: 'claude', summary: { text: 'API Refactor', updatedAt: 4000 } },
        });
        const otherOffline = makeSession({
            id: 'other-offline',
            active: false,
            lastMessageAt: 5000,
            metadata: { path: '/other/web', host: 'h', flavor: 'claude', summary: { text: 'Old Web', updatedAt: 5000 } },
        });
        const otherArchived = makeSession({
            id: 'other-archived',
            active: false,
            lastMessageAt: 9900,
            metadata: { path: '/other/old', host: 'h', flavor: 'claude', lifecycleState: 'archived' },
        });

        const sessions = {
            [current.id]: current,
            [childIdle.id]: childIdle,
            [childThinking.id]: childThinking,
            [grandChild.id]: grandChild,
            [archivedChild.id]: archivedChild,
            [otherActive.id]: otherActive,
            [otherOffline.id]: otherOffline,
            [otherArchived.id]: otherArchived,
        };

        const result = searchSessionMentions('root-1', '', { sessions });
        expect(result.hasSubsessions).toBe(true);
        expect(result.items.map((item) => [item.id, item.group])).toEqual([
            ['child-thinking', 'subsession'],
            ['child-idle', 'subsession'],
            ['grand-1', 'subsession'],
            ['child-archived', 'subsession'],
            ['other-active', 'other'],
            ['other-offline', 'other'],
            ['other-archived', 'other'],
        ]);
        expect(result.items[0].insertText).toBe('#Child Thinking(child-thinking)');
        expect(result.items.map((item) => item.status)).toEqual([
            'thinking',
            'online',
            'offline',
            'offline',
            'online',
            'offline',
            'offline',
        ]);
    });

    it('returns flat other sessions with hasSubsessions=false when current session has no subsessions', () => {
        const current = makeSession({ id: 'solo-1' });
        const other1 = makeSession({ id: 'other-1', active: true, lastMessageAt: 5000 });
        const other2 = makeSession({ id: 'other-2', active: true, lastMessageAt: 2000 });

        const result = searchSessionMentions('solo-1', '', {
            sessions: { [current.id]: current, [other1.id]: other1, [other2.id]: other2 },
        });

        expect(result.hasSubsessions).toBe(false);
        expect(result.items.map((item) => item.id)).toEqual(['other-1', 'other-2']);
        expect(result.items.every((item) => item.group === 'other')).toBe(true);
    });

    it('pins parent session first and marks isParent when current session is a subsession', () => {
        const parent = makeSession({ id: 'parent-1', active: false, lastMessageAt: 1000 });
        const child = makeSession({ id: 'child-1', parentSessionId: 'parent-1', active: true, lastMessageAt: 2000 });
        const peer = makeSession({ id: 'peer-1', active: true, lastMessageAt: 9000 });

        const result = searchSessionMentions('child-1', '', {
            sessions: { [parent.id]: parent, [child.id]: child, [peer.id]: peer },
        });

        expect(result.hasSubsessions).toBe(false);
        expect(result.items.map((item) => [item.id, item.isParent])).toEqual([
            ['parent-1', true],
            ['peer-1', false],
        ]);
    });

    it('filters by title, id, directory, or agent and drops subsession grouping when no subsession matches', () => {
        const current = makeSession({ id: 'root-1' });
        const child = makeSession({
            id: 'sub-abc',
            parentSessionId: 'root-1',
            metadata: { path: '/repo/sub', host: 'h', flavor: 'codex', summary: { text: 'Worker Alpha', updatedAt: 1000 } },
        });
        const other = makeSession({
            id: 'sess-xyz',
            metadata: { path: '/repo/payments', host: 'h', flavor: 'claude', summary: { text: 'Billing Flow', updatedAt: 2000 } },
        });
        const sessions = { [current.id]: current, [child.id]: child, [other.id]: other };

        const byTitle = searchSessionMentions('root-1', 'billing', { sessions });
        expect(byTitle.hasSubsessions).toBe(false);
        expect(byTitle.items.map((i) => i.id)).toEqual(['sess-xyz']);

        const byId = searchSessionMentions('root-1', 'sub-ab', { sessions });
        expect(byId.hasSubsessions).toBe(true);
        expect(byId.items.map((i) => i.id)).toEqual(['sub-abc']);

        const byDir = searchSessionMentions('root-1', 'payments', { sessions });
        expect(byDir.items.map((i) => i.id)).toEqual(['sess-xyz']);
    });
});
