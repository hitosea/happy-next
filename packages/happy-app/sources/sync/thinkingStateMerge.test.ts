import { describe, it, expect } from 'vitest';
import {
    mergeThinkingState,
    reconcileThinkingStatesSnapshot,
    resolveSessionRowThinking,
} from './thinkingStateMerge';
import type { Session } from './storageTypes';

function makeSession(overrides: Partial<Session> = {}): Session {
    return {
        id: 'sess-1',
        seq: 1,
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

describe('mergeThinkingState (applySessions logic)', () => {
    it('accepts incoming when no existing session', () => {
        const result = mergeThinkingState(null, { thinking: true, thinkingAt: 5000 });
        expect(result).toEqual({ thinking: true, thinkingAt: 5000 });
    });

    it('keeps newer ephemeral update when stale fetchSessions arrives later', () => {
        const existing = { thinking: true, thinkingAt: 5000 };
        const stale = { thinking: false, thinkingAt: 1000 };

        const result = mergeThinkingState(existing, stale);
        expect(result).toEqual({ thinking: true, thinkingAt: 5000 });
    });

    it('accepts newer ephemeral update over older fetchSessions data', () => {
        const existing = { thinking: false, thinkingAt: 1000 };
        const fresh = { thinking: true, thinkingAt: 5000 };

        const result = mergeThinkingState(existing, fresh);
        expect(result).toEqual({ thinking: true, thinkingAt: 5000 });
    });

    it('allows thinking=false when it has a newer timestamp (turn ended)', () => {
        const existing = { thinking: true, thinkingAt: 3000 };
        const turnEnd = { thinking: false, thinkingAt: 5000 };

        const result = mergeThinkingState(existing, turnEnd);
        expect(result).toEqual({ thinking: false, thinkingAt: 5000 });
    });

    it('uses incoming when timestamps are equal', () => {
        const existing = { thinking: true, thinkingAt: 3000 };
        const incoming = { thinking: false, thinkingAt: 3000 };

        const result = mergeThinkingState(existing, incoming);
        expect(result).toEqual({ thinking: false, thinkingAt: 3000 });
    });

    it('forces thinking=false when session cannot be thinking (hibernated or offline)', () => {
        const existing = { thinking: true, thinkingAt: 99999 };
        const incoming = { thinking: true, thinkingAt: 1000 };

        expect(mergeThinkingState(existing, incoming, false)).toEqual({ thinking: false, thinkingAt: 0 });
    });
});

describe('resolveSessionRowThinking', () => {
    it('forces idle for hibernated or inactive sessions even if existing was thinking', () => {
        expect(resolveSessionRowThinking({
            active: true,
            activeAt: 5000,
            hibernated: true,
            serverThinking: true,
            existing: { thinking: true, thinkingAt: 4000 },
            hasNewerLiveSignal: true,
        })).toEqual({ thinking: false, thinkingAt: 0 });

        expect(resolveSessionRowThinking({
            active: false,
            activeAt: 5000,
            hibernated: false,
            serverThinking: true,
            existing: { thinking: true, thinkingAt: 4000 },
            hasNewerLiveSignal: true,
        })).toEqual({ thinking: false, thinkingAt: 0 });
    });

    it('preserves fresher live WebSocket signal that arrived while HTTP fetch was in flight', () => {
        expect(resolveSessionRowThinking({
            active: true,
            activeAt: 5000,
            hibernated: false,
            serverThinking: false,
            existing: { thinking: true, thinkingAt: 6000 },
            hasNewerLiveSignal: true,
        })).toEqual({ thinking: true, thinkingAt: 6000 });
    });

    it('adopts authoritative server thinking=false when no newer live signal arrived', () => {
        expect(resolveSessionRowThinking({
            active: true,
            activeAt: 5000,
            hibernated: false,
            serverThinking: false,
            existing: { thinking: true, thinkingAt: 4000 },
            hasNewerLiveSignal: false,
        })).toEqual({ thinking: false, thinkingAt: 0 });
    });

    it('adopts authoritative server thinking=true and preserves existing thinkingAt if already thinking', () => {
        expect(resolveSessionRowThinking({
            active: true,
            activeAt: 5000,
            hibernated: false,
            serverThinking: true,
            existing: { thinking: false, thinkingAt: 0 },
            hasNewerLiveSignal: false,
        })).toEqual({ thinking: true, thinkingAt: 5000 });

        expect(resolveSessionRowThinking({
            active: true,
            activeAt: 5000,
            hibernated: false,
            serverThinking: true,
            existing: { thinking: true, thinkingAt: 4200 },
            hasNewerLiveSignal: false,
        })).toEqual({ thinking: true, thinkingAt: 4200 });
    });

    it('falls back to existing state for older servers that omit thinking', () => {
        expect(resolveSessionRowThinking({
            active: true,
            activeAt: 5000,
            hibernated: false,
            serverThinking: undefined,
            existing: { thinking: true, thinkingAt: 4000 },
            hasNewerLiveSignal: false,
        })).toEqual({ thinking: true, thinkingAt: 4000 });
    });
});

describe('reconcileThinkingStatesSnapshot', () => {
    it('clears stale thinking=true after background resume when server snapshot says idle', () => {
        const s1 = makeSession({ id: 's1', thinking: true, thinkingAt: 4000 });
        const s2 = makeSession({ id: 's2', thinking: false, thinkingAt: 0 });

        const res = reconcileThinkingStatesSnapshot(
            { s1, s2 },
            new Set<string>(),
            { now: 10_000 },
        );

        expect(res.changed).toBe(true);
        expect(res.sessions.s1.thinking).toBe(false);
        expect(res.sessions.s1.thinkingAt).toBe(0);
        // Unchanged session keeps object identity
        expect(res.sessions.s2).toBe(s2);
    });

    it('marks sessions as thinking when server reports them running and clears awaitingResponseSince', () => {
        const s1 = makeSession({ id: 's1', thinking: false, awaitingResponseSince: 9000, activeAt: 9500 });

        const res = reconcileThinkingStatesSnapshot(
            { s1 },
            new Set(['s1']),
            { now: 10_000 },
        );

        expect(res.changed).toBe(true);
        expect(res.sessions.s1.thinking).toBe(true);
        expect(res.sessions.s1.thinkingAt).toBe(9500);
        expect(res.sessions.s1.awaitingResponseSince).toBeNull();
    });

    it('skips sessions that received a live WebSocket signal after the HTTP request started', () => {
        const s1 = makeSession({ id: 's1', thinking: true, thinkingAt: 8000 });

        const res = reconcileThinkingStatesSnapshot(
            { s1 },
            new Set<string>(),
            { skipSessionIds: new Set(['s1']) },
        );

        expect(res.changed).toBe(false);
        expect(res.sessions.s1).toBe(s1);
    });

    it('never marks hibernated or offline sessions as thinking even if listed', () => {
        const hib = makeSession({ id: 'hib', active: true, hibernated: true, thinking: true, thinkingAt: 5000 });
        const off = makeSession({ id: 'off', active: false, hibernated: false, thinking: true, thinkingAt: 5000 });

        const res = reconcileThinkingStatesSnapshot(
            { hib, off },
            new Set(['hib', 'off']),
        );

        expect(res.changed).toBe(true);
        expect(res.sessions.hib.thinking).toBe(false);
        expect(res.sessions.hib.thinkingAt).toBe(0);
        expect(res.sessions.off.thinking).toBe(false);
        expect(res.sessions.off.thinkingAt).toBe(0);
    });
});
