import { describe, expect, it } from 'vitest';
import { createReducer, reducer } from './reducer';
import type { NormalizedMessage } from '../typesRaw';

function usageMessage(
    id: string,
    createdAt: number,
    inputTokens: number,
    opts?: { seq?: number | null; contextWindowSize?: number; outputTokens?: number },
): NormalizedMessage {
    return {
        id,
        localId: null,
        createdAt,
        seq: opts?.seq,
        role: 'agent',
        isSidechain: false,
        content: [],
        usage: {
            input_tokens: inputTokens,
            output_tokens: opts?.outputTokens ?? 0,
        },
        ...(opts?.contextWindowSize ? { contextWindowSize: opts.contextWindowSize } : {}),
    };
}

function eventMessage(id: string, message: string, createdAt: number, seq?: number | null): NormalizedMessage {
    return {
        id,
        localId: null,
        createdAt,
        seq,
        role: 'event',
        isSidechain: false,
        content: {
            type: 'message',
            message,
        },
    };
}

describe('reducer usage ordering and same-millisecond handling', () => {
    it('accepts a later same-millisecond usage update with higher seq', () => {
        const state = createReducer();

        reducer(state, [
            usageMessage('u-1', 1000, 1200, { seq: 10, contextWindowSize: 100000 }),
            usageMessage('u-2', 1000, 2600, { seq: 11, contextWindowSize: 100000 }),
        ]);

        expect(state.latestUsage).toEqual({
            inputTokens: 2600,
            outputTokens: 0,
            cacheCreation: 0,
            cacheRead: 0,
            contextSize: 2600,
            contextWindowSize: 100000,
            timestamp: 1000,
        });
    });

    it('rejects an out-of-order same-millisecond usage update with lower seq', () => {
        const state = createReducer();

        reducer(state, [usageMessage('u-2', 1000, 2600, { seq: 11, contextWindowSize: 100000 })]);
        reducer(state, [usageMessage('u-1', 1000, 1200, { seq: 10, contextWindowSize: 100000 })]);

        expect(state.latestUsage?.contextSize).toBe(2600);
        expect(state.latestUsage?.timestamp).toBe(1000);
    });

    it('rejects out-of-order older timestamp messages even if they arrive later with higher seq', () => {
        const state = createReducer();

        reducer(state, [usageMessage('u-new', 2000, 5000, { seq: 20 })]);
        reducer(state, [usageMessage('u-old', 1500, 900, { seq: 99 })]);

        expect(state.latestUsage?.contextSize).toBe(5000);
        expect(state.latestUsage?.timestamp).toBe(2000);
    });

    it('accepts consecutive same-millisecond usage updates when seq is absent', () => {
        const state = createReducer();

        reducer(state, [usageMessage('u-1', 1000, 1200)]);
        reducer(state, [usageMessage('u-2', 1000, 3400)]);

        expect(state.latestUsage?.contextSize).toBe(3400);
        expect(state.latestUsage?.timestamp).toBe(1000);
    });

    it('accepts post-compaction token_count arriving in the same millisecond after Compaction completed', () => {
        const state = createReducer();

        reducer(state, [usageMessage('u-pre', 1000, 80000, { seq: 40, contextWindowSize: 128000 })]);
        reducer(state, [
            eventMessage('e-compact', 'Compaction completed', 2000, 50),
            usageMessage('u-post', 2000, 4500, { seq: 51, contextWindowSize: 128000 }),
        ]);

        expect(state.latestUsage).toEqual({
            inputTokens: 4500,
            outputTokens: 0,
            cacheCreation: 0,
            cacheRead: 0,
            contextSize: 4500,
            contextWindowSize: 128000,
            timestamp: 2000,
        });
    });

    it('prevents same-millisecond pre-compaction token_count from overriding Compaction completed', () => {
        const state = createReducer();

        reducer(state, [
            usageMessage('u-pre', 2000, 80000, { seq: 49, contextWindowSize: 128000 }),
            eventMessage('e-compact', 'Compaction completed', 2000, 50),
        ]);

        expect(state.latestUsage).toEqual({
            inputTokens: 0,
            outputTokens: 0,
            cacheCreation: 0,
            cacheRead: 0,
            contextSize: 0,
            timestamp: 2000,
        });
    });

    it('does not let older paginated Compaction completed or Context was reset wipe newer usage', () => {
        const state = createReducer();

        reducer(state, [usageMessage('u-latest', 3000, 9000, { seq: 60, contextWindowSize: 128000 })]);
        reducer(state, [
            eventMessage('e-old-compact', 'Compaction completed', 2000, 50),
            eventMessage('e-old-reset', 'Context was reset', 1000, 20),
            eventMessage('e-same-ms-earlier', 'Compaction completed', 3000, 59),
        ]);

        expect(state.latestUsage?.contextSize).toBe(9000);
        expect(state.latestUsage?.timestamp).toBe(3000);
    });

    it('clears stale seq when a newer timestamp update arrives without seq', () => {
        const state = createReducer();

        reducer(state, [usageMessage('u-1', 1000, 1000, { seq: 100 })]);
        reducer(state, [usageMessage('u-2', 2000, 2000)]);
        reducer(state, [usageMessage('u-3', 2000, 3000, { seq: 5 })]);

        expect(state.latestUsage?.contextSize).toBe(3000);
        expect(state.latestUsage?.timestamp).toBe(2000);
    });
});
