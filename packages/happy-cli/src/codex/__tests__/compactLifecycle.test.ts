import { describe, expect, it, vi } from 'vitest';
import { executeCodexSlashCommand } from '../runCodex';

function createMockBackend() {
    return {
        compactThread: vi.fn(async () => undefined),
        startReview: vi.fn(async () => undefined),
        getGoal: vi.fn(async () => ({ goal: null })),
        clearGoal: vi.fn(async () => undefined),
        setGoal: vi.fn(async () => undefined),
    };
}

describe('executeCodexSlashCommand', () => {
    it('emits Compaction started, triggers compactThread, and requests waitForTurn for /compact', async () => {
        const backend = createMockBackend();
        const events: string[] = [];
        const onCompactionStart = vi.fn();

        const result = await executeCodexSlashCommand(
            { type: 'compact' },
            backend,
            {
                emitStatus: (text) => events.push(text),
                onCompactionStart,
            },
        );

        expect(onCompactionStart).toHaveBeenCalledTimes(1);
        expect(backend.compactThread).toHaveBeenCalledTimes(1);
        expect(events).toEqual(['Compaction started']);
        expect(result).toEqual({ waitForTurn: true });
    });

    it('propagates compactThread errors without returning waitForTurn', async () => {
        const backend = createMockBackend();
        backend.compactThread.mockRejectedValueOnce(new Error('compact rpc failed'));
        const events: string[] = [];

        await expect(
            executeCodexSlashCommand(
                { type: 'compact' },
                backend,
                { emitStatus: (text) => events.push(text) },
            ),
        ).rejects.toThrow('compact rpc failed');

        expect(events).toEqual(['Compaction started']);
    });

    it('keeps waitForTurn behavior for /review and immediate return for /goal', async () => {
        const backend = createMockBackend();
        const events: string[] = [];

        const reviewResult = await executeCodexSlashCommand(
            { type: 'review', target: { type: 'uncommittedChanges' } },
            backend,
            { emitStatus: (text) => events.push(text) },
        );
        expect(reviewResult).toEqual({ waitForTurn: true });
        expect(backend.startReview).toHaveBeenCalledTimes(1);

        const goalResult = await executeCodexSlashCommand(
            { type: 'goal', action: 'get' },
            backend,
            { emitStatus: (text) => events.push(text) },
        );
        expect(goalResult).toEqual({});
        expect(events).toContain('No goal is currently set.');
    });
});
