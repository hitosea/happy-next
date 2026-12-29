import { beforeEach, describe, expect, it, vi } from 'vitest';

const { openDatabaseAsyncMock } = vi.hoisted(() => ({
    openDatabaseAsyncMock: vi.fn(),
}));

vi.mock('expo-sqlite', () => ({
    openDatabaseAsync: openDatabaseAsyncMock,
}));

function makeFakeDb() {
    const txn = {
        execAsync: vi.fn(async () => {}),
        runAsync: vi.fn(async () => {}),
        getFirstAsync: vi.fn(async () => null),
        getAllAsync: vi.fn(async () => []),
    };
    const db = {
        execAsync: vi.fn(async () => {}),
        runAsync: vi.fn(async () => {}),
        getFirstAsync: vi.fn(async () => null),
        getAllAsync: vi.fn(async () => []),
        withTransactionAsync: vi.fn(async () => {
            throw new Error('should not use non-exclusive withTransactionAsync');
        }),
        withExclusiveTransactionAsync: vi.fn(async (task: (t: typeof txn) => Promise<void>) => {
            await task(txn);
        }),
    };
    return { db, txn };
}

describe('SQLiteMessageRepository (native Android/iOS hardening)', () => {
    beforeEach(() => {
        vi.resetModules();
        openDatabaseAsyncMock.mockReset();
    });

    it('recovers when initial database open fails instead of caching a rejected promise forever', async () => {
        const { db } = makeFakeDb();
        openDatabaseAsyncMock
            .mockRejectedValueOnce(new Error('SQLITE_BUSY on startup'))
            .mockResolvedValueOnce(db);

        const { messageRepository } = await import('./messageRepository.native');

        await expect(messageRepository.getSessionState('acct', 'sess-1')).rejects.toThrow('SQLITE_BUSY on startup');

        // Second call retries opening and succeeds
        const state = await messageRepository.getSessionState('acct', 'sess-1');
        expect(state).toBeNull();
        expect(openDatabaseAsyncMock).toHaveBeenCalledTimes(2);
        expect(db.execAsync).toHaveBeenCalledWith(expect.stringContaining('PRAGMA busy_timeout = 5000'));
    });

    it('uses withExclusiveTransactionAsync with busy_timeout for writes so concurrent reads cannot collide', async () => {
        const { db, txn } = makeFakeDb();
        openDatabaseAsyncMock.mockResolvedValue(db);

        const { messageRepository } = await import('./messageRepository.native');

        await messageRepository.clearSession('acct', 'sess-1');

        expect(db.withExclusiveTransactionAsync).toHaveBeenCalledTimes(1);
        expect(db.withTransactionAsync).not.toHaveBeenCalled();
        expect(txn.execAsync).toHaveBeenCalledWith('PRAGMA busy_timeout = 5000;');
        expect(txn.runAsync).toHaveBeenCalledTimes(3);
    });

    it('unblocks writeQueue via timeout if a native write hangs, allowing subsequent writes to succeed', async () => {
        vi.useFakeTimers();
        try {
            const { db, txn } = makeFakeDb();
            db.withExclusiveTransactionAsync
                .mockImplementationOnce(() => new Promise(() => {})) // hung native write
                .mockImplementationOnce(async (task: (t: typeof txn) => Promise<void>) => {
                    await task(txn);
                });
            openDatabaseAsyncMock.mockResolvedValue(db);

            const { messageRepository } = await import('./messageRepository.native');

            const firstWrite = messageRepository.clearSession('acct', 'sess-hung');
            const firstAssertion = expect(firstWrite).rejects.toThrow(/timed out/);
            const secondWrite = messageRepository.clearSession('acct', 'sess-next');

            await vi.advanceTimersByTimeAsync(15_000);
            await firstAssertion;
            await expect(secondWrite).resolves.toBeUndefined();
            expect(db.withExclusiveTransactionAsync).toHaveBeenCalledTimes(2);
        } finally {
            vi.useRealTimers();
        }
    });
});
