import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/storage/db', () => ({
    db: {
        $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({}),
    },
}));

import { collectUnhandledRejections } from '@/utils/testing/collectUnhandledRejections';
import { afterTx, inTx } from './inTx';

describe('inTx afterTx callbacks', () => {
    beforeEach(() => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('ignores a rejected async callback, still running the others and returning the result', async () => {
        const failure = new Error("Can't reach database server");
        const laterCallback = vi.fn();
        let result: string | undefined;

        const unhandled = await collectUnhandledRejections(async () => {
            result = await inTx(async (tx) => {
                afterTx(tx, async () => {
                    throw failure;
                });
                afterTx(tx, laterCallback);
                return 'committed';
            });
        });

        expect(unhandled).toEqual([]);
        expect(result).toBe('committed');
        expect(laterCallback).toHaveBeenCalledTimes(1);
        expect(console.error).toHaveBeenCalledWith(failure);
    });

    it('ignores a callback that throws synchronously', async () => {
        const failure = new Error('sync failure');
        const laterCallback = vi.fn();

        const result = await inTx(async (tx) => {
            afterTx(tx, () => {
                throw failure;
            });
            afterTx(tx, laterCallback);
            return 'committed';
        });

        expect(result).toBe('committed');
        expect(laterCallback).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith(failure));
    });
});
