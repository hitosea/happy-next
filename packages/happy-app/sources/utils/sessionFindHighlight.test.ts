import { describe, expect, it } from 'vitest';
import { clipAndMergeRangeRects } from './sessionFindHighlight.web';

const box = (left: number, top: number, right: number, bottom: number) => ({
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
});

describe('sessionFindHighlight geometric clipping & merging', () => {
    it('discards ranges clipped completely past a single-line overflow:hidden container', () => {
        // e.g. `numberOfLines={1}` tool subtitle box [600..1250], while match is at [1820..1836]
        const rects = clipAndMergeRangeRects(
            [box(1820, 420, 1836, 438)],
            [
                {
                    clipsX: true,
                    clipsY: true,
                    rect: { left: 600, top: 416, right: 1250, bottom: 442 },
                },
            ],
        );
        expect(rects).toEqual([]);
    });

    it('clamps partially clipped ranges cleanly to the container boundary', () => {
        const rects = clipAndMergeRangeRects(
            [box(1235, 420, 1270, 438)],
            [
                {
                    clipsX: true,
                    clipsY: false,
                    rect: { left: 600, top: 416, right: 1250, bottom: 442 },
                },
            ],
        );
        expect(rects).toEqual([{ left: 1235, top: 420, right: 1250, bottom: 438 }]);
    });

    it('merges collinear adjacent sub-rects across inline syntax-highlighted spans into one seamless pill', () => {
        const rects = clipAndMergeRangeRects(
            [
                box(100, 200, 132, 218),
                box(132.5, 200, 168, 218),
                // Wrapped second line stays separate
                box(100, 222, 145, 240),
            ],
            [],
        );
        expect(rects).toEqual([
            { left: 100, top: 200, right: 168, bottom: 218 },
            { left: 100, top: 222, right: 145, bottom: 240 },
        ]);
    });

    it('discards ranges inside display:none or visibility:hidden ancestors', () => {
        const rects = clipAndMergeRangeRects(
            [box(100, 200, 140, 218)],
            [
                {
                    clipsX: false,
                    clipsY: false,
                    hidden: true,
                    rect: { left: 0, top: 0, right: 500, bottom: 500 },
                },
            ],
        );
        expect(rects).toEqual([]);
    });
});
