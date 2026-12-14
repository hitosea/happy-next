import { describe, expect, it } from 'vitest';
import { createReducer, reducer } from './reducer';
import type { NormalizedMessage } from '../typesRaw';

function eventMessage(id: string, message: string, createdAt: number): NormalizedMessage {
    return {
        id,
        localId: null,
        createdAt,
        role: 'event',
        isSidechain: false,
        content: {
            type: 'message',
            message,
        },
    };
}

describe('reducer compaction usage reset', () => {
    it('resets latestUsage on Compaction completed', () => {
        const state = createReducer();
        state.latestUsage = {
            inputTokens: 12000,
            outputTokens: 3000,
            cacheCreation: 100,
            cacheRead: 500,
            contextSize: 12600,
            timestamp: 1000,
        };

        reducer(state, [eventMessage('e-1', 'Compaction completed', 2000)]);

        expect(state.latestUsage).toEqual({
            inputTokens: 0,
            outputTokens: 0,
            cacheCreation: 0,
            cacheRead: 0,
            contextSize: 0,
            timestamp: 2000,
        });
    });

    it('resets latestUsage on legacy Context compacted event from older Codex CLIs', () => {
        const state = createReducer();
        state.latestUsage = {
            inputTokens: 25000,
            outputTokens: 4000,
            cacheCreation: 0,
            cacheRead: 1000,
            contextSize: 26000,
            timestamp: 1000,
        };

        reducer(state, [eventMessage('e-legacy', 'Context compacted', 3000)]);

        expect(state.latestUsage).toEqual({
            inputTokens: 0,
            outputTokens: 0,
            cacheCreation: 0,
            cacheRead: 0,
            contextSize: 0,
            timestamp: 3000,
        });
    });

    it('does not reset latestUsage on Compaction started or Compaction failed', () => {
        const state = createReducer();
        const initialUsage = {
            inputTokens: 8000,
            outputTokens: 1200,
            cacheCreation: 0,
            cacheRead: 0,
            contextSize: 8000,
            timestamp: 1000,
        };
        state.latestUsage = { ...initialUsage };

        reducer(state, [
            eventMessage('e-start', 'Compaction started', 2000),
            eventMessage('e-fail', 'Compaction failed', 2500),
        ]);

        expect(state.latestUsage).toEqual(initialUsage);
    });
});
