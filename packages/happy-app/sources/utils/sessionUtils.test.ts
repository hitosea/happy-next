import { describe, expect, it, vi } from 'vitest';

vi.mock('@/sync/storage', () => ({ storage: {} }));
vi.mock('@/sync/sync', () => ({ sessionLastViewedAt: new Map(), sync: {} }));
vi.mock('@/sync/ops', () => ({ sessionUpdateMetadataFields: vi.fn() }));
vi.mock('@/text', () => ({
    t: (key: string, params?: Record<string, string>) =>
        params ? `${key}:${JSON.stringify(params)}` : key,
}));

import { AWAITING_RESPONSE_MAX_MS, getSessionName, isSessionBusy } from './sessionUtils';

const now = 1_000_000;
const idle = { presence: 'online' as const, thinking: false, awaitingResponseSince: null, agentState: null };

describe('isSessionBusy', () => {
    it('is idle when nothing is going on', () => {
        expect(isSessionBusy(idle, now)).toBe(false);
    });

    it('is busy while thinking', () => {
        expect(isSessionBusy({ ...idle, thinking: true }, now)).toBe(true);
    });

    it('is busy while the marker set on send stands, until it expires', () => {
        expect(isSessionBusy({ ...idle, awaitingResponseSince: now - 1_000 }, now)).toBe(true);
        expect(isSessionBusy({ ...idle, awaitingResponseSince: now - AWAITING_RESPONSE_MAX_MS }, now)).toBe(false);
    });

    it('is busy while a permission request waits, even with the heartbeat off', () => {
        const agentState = { requests: { r1: { tool: 'Bash', arguments: {}, createdAt: now } } };
        expect(isSessionBusy({ ...idle, agentState } as any, now)).toBe(true);
        expect(isSessionBusy({ ...idle, agentState: { requests: {} } } as any, now)).toBe(false);
    });

    it('is idle offline, whatever the last signals said', () => {
        expect(isSessionBusy({ ...idle, presence: now - 5_000, thinking: true }, now)).toBe(false);
    });
});

describe('getSessionName', () => {
    it('returns summary text when set', () => {
        expect(getSessionName({
            metadata: { path: '/repo/happy-next', host: 'h', flavor: 'claude', summary: { text: 'Fix bug', updatedAt: 1 } },
        } as any)).toBe('Fix bug');
    });

    it('returns worktree branch name for blank worktree sessions', () => {
        expect(getSessionName({
            metadata: { path: '/repo/.worktrees/swift-ocean', host: 'h', flavor: 'claude', isWorktree: true, worktreeBranchName: 'swift-ocean' },
        } as any)).toBe('swift-ocean');
    });

    it('returns agent-labeled untitled placeholder instead of directory basename for blank sessions', () => {
        expect(getSessionName({
            metadata: { path: '/repo/happy-next', host: 'h', flavor: 'codex' },
        } as any)).toBe('sessionInfo.untitledAgentSession:{"agent":"agentInput.agent.codex"}');
        expect(getSessionName({
            metadata: { path: '/repo/happy-next', host: 'h', flavor: 'qoder', qoderBuild: 'cn' },
        } as any)).toBe('sessionInfo.untitledAgentSession:{"agent":"agentInput.agent.qodercn"}');
    });

    it('returns status.unknown when metadata is missing', () => {
        expect(getSessionName({ metadata: null } as any)).toBe('status.unknown');
    });
});
