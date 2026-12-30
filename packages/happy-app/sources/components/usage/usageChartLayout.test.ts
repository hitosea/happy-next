import { describe, expect, it } from 'vitest';
import {
    COMPACT_SLOT_WIDTH,
    computeUsageChartLayout,
    selectVisibleTickIndices,
} from './usageChartLayout';

describe('usageChartLayout', () => {
    it('keeps original compact fixed-width layout when bars are few and fit naturally', () => {
        const mobile7d = computeUsageChartLayout(7, 343);
        expect(mobile7d.mode).toBe('compact');
        expect(mobile7d.slotWidth).toBe(COMPACT_SLOT_WIDTH);
        expect(mobile7d.visibleTickIndices).toEqual([0, 1, 2, 3, 4, 5, 6]);

        const desktop7d = computeUsageChartLayout(7, 768);
        expect(desktop7d.mode).toBe('compact');
        expect(desktop7d.slotWidth).toBe(COMPACT_SLOT_WIDTH);

        const desktop3h = computeUsageChartLayout(3, 768);
        expect(desktop3h.mode).toBe('compact');
    });

    it('switches to adaptive one-screen layout for 30 days and always includes first and latest (today) ticks', () => {
        const mobile = computeUsageChartLayout(30, 343);
        expect(mobile.mode).toBe('adaptive');
        expect(mobile.barGap).toBe(2);
        expect(mobile.visibleTickIndices[0]).toBe(0);
        expect(mobile.visibleTickIndices[mobile.visibleTickIndices.length - 1]).toBe(29);
        expect(mobile.tickLayouts[0]).toMatchObject({ left: 0, textAlign: 'left' });
        const lastMobileTick = mobile.tickLayouts[mobile.tickLayouts.length - 1];
        expect(lastMobileTick.left + lastMobileTick.width).toBeLessThanOrEqual(343);
        expect(lastMobileTick.textAlign).toBe('right');

        const desktop = computeUsageChartLayout(30, 768);
        expect(desktop.mode).toBe('adaptive');
        expect(desktop.visibleTickIndices[0]).toBe(0);
        expect(desktop.visibleTickIndices[desktop.visibleTickIndices.length - 1]).toBe(29);
        for (let i = 1; i < desktop.tickLayouts.length; i++) {
            const prev = desktop.tickLayouts[i - 1];
            const curr = desktop.tickLayouts[i];
            expect(curr.left).toBeGreaterThanOrEqual(prev.left + prev.width);
        }
    });

    it('handles edge counts cleanly', () => {
        expect(selectVisibleTickIndices(0, 500)).toEqual([]);
        expect(selectVisibleTickIndices(1, 500)).toEqual([0]);
        expect(selectVisibleTickIndices(2, 500)).toEqual([0, 1]);
        expect(selectVisibleTickIndices(30, 100)).toEqual([0, 29]);
    });
});
