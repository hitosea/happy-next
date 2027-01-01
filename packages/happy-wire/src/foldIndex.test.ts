import { describe, expect, it } from 'vitest';
import {
    FOLD_INDEX_SCHEMA_VERSION,
    FoldSummaryPayloadSchema,
    foldIndexEntryId,
    isSeqHiddenByFold,
    normalizeVisibleSeqs,
    validateFoldIndexEntries,
} from './foldIndex';

describe('foldIndex', () => {
    it('builds deterministic ids and normalizes visibleSeqs', () => {
        expect(foldIndexEntryId(10, 42)).toBe('10-42');
        expect(normalizeVisibleSeqs(10, 20, [20, 12, 12, 9, 21, 15])).toEqual([12, 15, 20]);
    });

    it('validates non-overlapping entries and sorts them by fromSeq', () => {
        const result = validateFoldIndexEntries([
            {
                fromSeq: 50,
                toSeq: 80,
                anchorSeq: 50,
                visibleSeqs: [80, 60, 60],
                schemaVersion: FOLD_INDEX_SCHEMA_VERSION,
                summaryCiphertext: 'cipher-2',
            },
            {
                fromSeq: 10,
                toSeq: 40,
                anchorSeq: 10,
                visibleSeqs: [40],
                schemaVersion: FOLD_INDEX_SCHEMA_VERSION,
                summaryCiphertext: 'cipher-1',
            },
        ]);

        expect(result.ok).toBe(true);
        if (result.ok) {
            expect(result.entries.map((e) => e.fromSeq)).toEqual([10, 50]);
            expect(result.entries[1].visibleSeqs).toEqual([60, 80]);
        }
    });

    it('rejects invalid bounds, out-of-range visibleSeqs, and overlapping ranges', () => {
        expect(validateFoldIndexEntries([{
            fromSeq: 20,
            toSeq: 10,
            anchorSeq: 15,
            visibleSeqs: [],
            schemaVersion: 1,
            summaryCiphertext: 'x',
        }]).ok).toBe(false);

        expect(validateFoldIndexEntries([{
            fromSeq: 10,
            toSeq: 20,
            anchorSeq: 25,
            visibleSeqs: [],
            schemaVersion: 1,
            summaryCiphertext: 'x',
        }]).ok).toBe(false);

        expect(validateFoldIndexEntries([{
            fromSeq: 10,
            toSeq: 20,
            anchorSeq: 10,
            visibleSeqs: [21],
            schemaVersion: 1,
            summaryCiphertext: 'x',
        }]).ok).toBe(false);

        expect(validateFoldIndexEntries([
            {
                fromSeq: 10,
                toSeq: 20,
                anchorSeq: 10,
                visibleSeqs: [20],
                schemaVersion: 1,
                summaryCiphertext: 'a',
            },
            {
                fromSeq: 20,
                toSeq: 30,
                anchorSeq: 20,
                visibleSeqs: [30],
                schemaVersion: 1,
                summaryCiphertext: 'b',
            },
        ]).ok).toBe(false);
    });

    it('computes hidden status for a seq inside or outside a fold', () => {
        const fold = { fromSeq: 10, toSeq: 20, visibleSeqs: [15, 20] };
        expect(isSeqHiddenByFold(fold, 9)).toBe(false);
        expect(isSeqHiddenByFold(fold, 10)).toBe(true);
        expect(isSeqHiddenByFold(fold, 15)).toBe(false);
        expect(isSeqHiddenByFold(fold, 19)).toBe(true);
        expect(isSeqHiddenByFold(fold, 20)).toBe(false);
        expect(isSeqHiddenByFold(fold, 21)).toBe(false);
    });

    it('validates encrypted summary payload schema', () => {
        const parsed = FoldSummaryPayloadSchema.safeParse({
            v: FOLD_INDEX_SCHEMA_VERSION,
            steps: 5,
            startedAt: 1000,
            completedAt: 9000,
            anchorCreatedAt: 1200,
            hasAnswer: true,
            hasVisibleRows: true,
            delegatedTasks: [{ id: 'run-1', title: 'Audit API' }],
        });
        expect(parsed.success).toBe(true);
    });
});
