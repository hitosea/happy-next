export interface TickLabelLayout {
    index: number;
    left: number;
    width: number;
    textAlign: 'left' | 'center' | 'right';
}

export interface UsageChartLayout {
    /**
     * `compact`: bars fit naturally at their fixed 40px width (e.g. 7-day or few-hour views),
     * preserving the original tight left-aligned look without sparse gaps.
     * `adaptive`: too many bars to fit at 40px each (e.g. 30-day view), so bars scale to fill
     * 100% of the available width in a single viewport with thinned X-axis ticks.
     */
    mode: 'compact' | 'adaptive';
    innerWidth: number;
    slotWidth: number;
    barGap: number;
    barRadius: number;
    visibleTickIndices: number[];
    tickLayouts: TickLabelLayout[];
}

export const COMPACT_BAR_WIDTH = 40;
export const COMPACT_BAR_MARGIN_HORIZONTAL = 2;
export const COMPACT_SLOT_WIDTH = COMPACT_BAR_WIDTH + COMPACT_BAR_MARGIN_HORIZONTAL * 2;

const THINNED_TICK_SPACING = 70;
const TICK_LABEL_WIDTH = 46;

/**
 * Selects evenly distributed X-axis tick indices that always include the first and last
 * data point while preventing overlapping labels across mobile and desktop widths.
 */
export function selectVisibleTickIndices(count: number, innerWidth: number): number[] {
    if (count <= 0) {
        return [];
    }
    if (count === 1) {
        return [0];
    }

    const safeWidth = Math.max(innerWidth, 0);
    const slotWidth = safeWidth / count;

    if (slotWidth >= COMPACT_SLOT_WIDTH) {
        return Array.from({ length: count }, (_, index) => index);
    }

    const intervals = Math.max(1, Math.min(count - 1, Math.floor(safeWidth / THINNED_TICK_SPACING)));
    const indices: number[] = [];
    for (let k = 0; k <= intervals; k++) {
        const index = Math.round((k * (count - 1)) / intervals);
        if (indices.length === 0 || indices[indices.length - 1] !== index) {
            indices.push(index);
        }
    }
    if (indices[indices.length - 1] !== count - 1) {
        indices.push(count - 1);
    }
    return indices;
}

/**
 * Computes chart layout mode and bar/tick geometry:
 * - Uses fixed-width `compact` mode whenever all bars naturally fit within `innerWidth`.
 * - Switches to `adaptive` full-width fit mode when bars would otherwise overflow (such as 30 days).
 */
export function computeUsageChartLayout(count: number, innerWidth: number): UsageChartLayout {
    const safeWidth = Math.max(innerWidth, 0);
    const naturalWidth = count * COMPACT_SLOT_WIDTH;
    const mode: 'compact' | 'adaptive' = count > 0 && naturalWidth > safeWidth ? 'adaptive' : 'compact';

    if (mode === 'compact') {
        return {
            mode: 'compact',
            innerWidth: safeWidth,
            slotWidth: COMPACT_SLOT_WIDTH,
            barGap: COMPACT_BAR_MARGIN_HORIZONTAL * 2,
            barRadius: 4,
            visibleTickIndices: Array.from({ length: count }, (_, index) => index),
            tickLayouts: [],
        };
    }

    const slotWidth = count > 0 && safeWidth > 0 ? safeWidth / count : 0;
    const barGap = slotWidth < 14 ? 2 : slotWidth < 28 ? 3 : 4;
    const barRadius = slotWidth < 14 ? 2 : slotWidth < 28 ? 3 : 4;
    const visibleTickIndices = selectVisibleTickIndices(count, safeWidth);

    const tickLayouts: TickLabelLayout[] = visibleTickIndices.map((index) => {
        const centerX = (index + 0.5) * slotWidth;
        const rawLeft = centerX - TICK_LABEL_WIDTH / 2;

        if (rawLeft <= 0) {
            return {
                index,
                left: 0,
                width: TICK_LABEL_WIDTH,
                textAlign: 'left',
            };
        }

        if (rawLeft + TICK_LABEL_WIDTH >= safeWidth) {
            return {
                index,
                left: Math.max(0, safeWidth - TICK_LABEL_WIDTH),
                width: TICK_LABEL_WIDTH,
                textAlign: 'right',
            };
        }

        return {
            index,
            left: rawLeft,
            width: TICK_LABEL_WIDTH,
            textAlign: 'center',
        };
    });

    return {
        mode: 'adaptive',
        innerWidth: safeWidth,
        slotWidth,
        barGap,
        barRadius,
        visibleTickIndices,
        tickLayouts,
    };
}
