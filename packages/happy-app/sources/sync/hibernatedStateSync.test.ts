import { describe, expect, it } from 'vitest';
import { areSessionsShallowEqual } from './sessionShallowEqual';
import type { Session } from './storageTypes';

function makeSession(overrides: Partial<Session> = {}): Session {
    return {
        id: 'sess-1',
        seq: 10,
        createdAt: 1000,
        updatedAt: 2000,
        active: true,
        activeAt: 3000,
        hibernated: false,
        hibernatedAt: null,
        metadata: null,
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 0,
        awaitingResponseSince: null,
        messageSyncing: false,
        presence: 'online',
        permissionMode: 'default',
        modelMode: 'default',
        fastMode: false,
        latestUsage: null,
        isShared: false,
        ...overrides,
    } as Session;
}

describe('areSessionsShallowEqual (hibernation state transitions)', () => {
    it('returns true when all tracked fields including hibernated match', () => {
        const a = makeSession({ hibernated: true, hibernatedAt: 5000 });
        const b = makeSession({ hibernated: true, hibernatedAt: 5000 });
        expect(areSessionsShallowEqual(a, b)).toBe(true);
    });

    it('detects hibernated flipping from false to true even when activeAt and updatedAt are unchanged', () => {
        const a = makeSession({ hibernated: false, hibernatedAt: null });
        const b = makeSession({ hibernated: true, hibernatedAt: 5000 });
        expect(areSessionsShallowEqual(a, b)).toBe(false);
    });

    it('detects hibernated flipping from true to false on wake even when activeAt is unchanged', () => {
        const a = makeSession({ hibernated: true, hibernatedAt: 5000 });
        const b = makeSession({ hibernated: false, hibernatedAt: null });
        expect(areSessionsShallowEqual(a, b)).toBe(false);
    });

    it('detects hibernatedAt timestamp changes', () => {
        const a = makeSession({ hibernated: true, hibernatedAt: 5000 });
        const b = makeSession({ hibernated: true, hibernatedAt: 6000 });
        expect(areSessionsShallowEqual(a, b)).toBe(false);
    });
});
