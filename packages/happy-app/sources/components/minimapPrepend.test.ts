import { describe, it, expect } from 'vitest';
import { computePrependScrollOffset, remapIndexById, remapRangeById } from './minimapPrepend';

describe('minimapPrepend', () => {
    const ids = (from: number, to: number) =>
        Array.from({ length: to - from + 1 }, (_, i) => `m-${from + i}`);

    describe('remapIndexById', () => {
        it('shifts indices forward by K when K older landmarks are prepended', () => {
            const prev = ids(51, 100);
            const next = ids(1, 100);
            expect(remapIndexById(prev, next, 0)).toBe(50);
            expect(remapIndexById(prev, next, 12)).toBe(62);
            expect(remapIndexById(prev, next, 49)).toBe(99);
            expect(remapIndexById(prev, next, null)).toBeNull();
        });

        it('keeps the exact same item when items are interleaved between categories', () => {
            const prev = ['q-10', 'p-50', 'p-51'];
            const next = ['q-10', 'p-20', 'p-30', 'p-50', 'p-51'];
            expect(remapIndexById(prev, next, 0)).toBe(0);
            expect(remapIndexById(prev, next, 1)).toBe(3);
            expect(remapIndexById(prev, next, 2)).toBe(4);
        });

        it('returns null when switching to a disjoint session list', () => {
            expect(remapIndexById(['a-1', 'a-2'], ['b-1', 'b-2'], 0)).toBeNull();
        });
    });

    describe('remapRangeById', () => {
        it('translates card visible range by K on prepend', () => {
            const prev = ids(51, 100);
            const next = ids(1, 100);
            expect(remapRangeById(prev, next, { first: 0, last: 10 })).toEqual({ first: 50, last: 60 });
            expect(remapRangeById(prev, next, null)).toBeNull();
        });
    });

    describe('computePrependScrollOffset', () => {
        const ROW = 36;
        const PAD = 6;
        const LOAD_MORE = 28;

        it('shifts scrollY by K * 36px when scrolled to top and more pages remain', () => {
            const prev = ids(51, 100);
            const next = ids(1, 100);
            const header = PAD + LOAD_MORE;
            const nextContentHeight = PAD * 2 + LOAD_MORE + next.length * ROW;

            const result = computePrependScrollOffset({
                prevIds: prev,
                nextIds: next,
                prevScrollY: 0,
                prevHeaderOffset: header,
                nextHeaderOffset: header,
                rowHeight: ROW,
                viewportHeight: 400,
                nextContentHeight,
            });
            expect(result).toEqual({
                nextScrollY: 50 * ROW,
                deltaRows: 50,
                deltaY: 50 * ROW,
            });
        });

        it('compensates for the load-more header disappearing on the final page', () => {
            const prev = ids(51, 100);
            const next = ids(1, 100);
            const nextContentHeight = PAD * 2 + next.length * ROW;

            const result = computePrependScrollOffset({
                prevIds: prev,
                nextIds: next,
                prevScrollY: 0,
                prevHeaderOffset: PAD + LOAD_MORE,
                nextHeaderOffset: PAD,
                rowHeight: ROW,
                viewportHeight: 400,
                nextContentHeight,
            });
            expect(result).toEqual({
                nextScrollY: 50 * ROW - LOAD_MORE,
                deltaRows: 50,
                deltaY: 50 * ROW - LOAD_MORE,
            });
        });

        it('returns null when only newer items are appended at the bottom', () => {
            const prev = ids(1, 50);
            const next = ids(1, 51);
            const header = PAD + LOAD_MORE;
            const result = computePrependScrollOffset({
                prevIds: prev,
                nextIds: next,
                prevScrollY: 180,
                prevHeaderOffset: header,
                nextHeaderOffset: header,
                rowHeight: ROW,
                viewportHeight: 400,
                nextContentHeight: PAD * 2 + LOAD_MORE + next.length * ROW,
            });
            expect(result).toBeNull();
        });

        it('returns null when session changes (anchor id absent)', () => {
            const result = computePrependScrollOffset({
                prevIds: ['s1-1', 's1-2'],
                nextIds: ['s2-1', 's2-2', 's2-3'],
                prevScrollY: 0,
                prevHeaderOffset: PAD + LOAD_MORE,
                nextHeaderOffset: PAD + LOAD_MORE,
                rowHeight: ROW,
                viewportHeight: 400,
                nextContentHeight: 500,
            });
            expect(result).toBeNull();
        });
    });
});
