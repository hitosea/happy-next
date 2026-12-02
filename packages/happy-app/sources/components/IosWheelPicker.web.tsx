import * as React from 'react';
import { useUnistyles } from 'react-native-unistyles';
import type { IosWheelPickerProps, IosWheelTimePickerProps } from './IosWheelPicker';
import './IosWheelPicker.web.css';

const DEFAULT_ITEM_HEIGHT = 30;
// Container height matches the 3D cylinder diameter (~6 * itemHeight = 180px) so outer rows
// fill cleanly to the top/bottom edges with zero dead whitespace.
const WHEEL_HEIGHT_RATIO = 6;
const LOOP_COUNT = 15;
const MID_LOOP = Math.floor(LOOP_COUNT / 2);

const HOURS = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'));
const MINUTES = Array.from({ length: 60 }, (_, i) => String(i).padStart(2, '0'));

function positiveMod(n: number, mod: number): number {
    return ((n % mod) + mod) % mod;
}

interface WheelItemsListProps {
    items: readonly string[];
    totalLength: number;
    itemHeight: number;
    fontSize: number;
    textColor: string;
    itemRefs: React.MutableRefObject<Array<HTMLDivElement | null>>;
}

/**
 * Memoized static list of wheel rows so React never reconciles or touches their DOM styles
 * while `applyVisuals` animates transforms/opacity directly on the DOM at 60/120fps.
 */
const WheelItemsList = React.memo(function WheelItemsList({
    items,
    totalLength,
    itemHeight,
    fontSize,
    textColor,
    itemRefs,
}: WheelItemsListProps) {
    const count = items.length;
    const virtualIndices = React.useMemo(
        () => Array.from({ length: totalLength }, (_, i) => i),
        [totalLength],
    );

    return (
        <>
            {virtualIndices.map((idx) => (
                <div
                    key={idx}
                    ref={(node) => { itemRefs.current[idx] = node; }}
                    className="ios-wheel-item"
                    role="option"
                    style={{
                        height: itemHeight,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        fontFamily: 'inherit',
                        fontSize,
                        fontWeight: 500,
                        fontVariantNumeric: 'tabular-nums',
                        color: textColor,
                        willChange: 'transform, opacity',
                        pointerEvents: 'none',
                    }}
                >
                    {items[positiveMod(idx, count)]}
                </div>
            ))}
        </>
    );
});

/**
 * Web iOS-style 3D cylinder wheel picker powered by native browser scroll-snap physics
 * (`scroll-snap-type: y mandatory`) and direct DOM rAF transforms so scrolling has zero
 * React re-renders, zero overshoot, and zero stop-jitter.
 */
export const IosWheelPicker = React.memo(function IosWheelPicker({
    items,
    selectedIndex,
    onSelectIndex,
    circular = true,
    itemHeight = DEFAULT_ITEM_HEIGHT,
    width = 50,
    fontSize = 14,
    isItemDisabled,
}: IosWheelPickerProps) {
    const { theme } = useUnistyles();
    const count = items.length;
    const totalLength = circular ? count * LOOP_COUNT : count;
    const baseOffsetIndex = circular ? MID_LOOP * count : 0;

    const scrollerRef = React.useRef<HTMLDivElement>(null);
    const itemRefs = React.useRef<Array<HTMLDivElement | null>>([]);
    const onSelectRef = React.useRef(onSelectIndex);
    onSelectRef.current = onSelectIndex;
    const selectedIndexRef = React.useRef(selectedIndex);
    selectedIndexRef.current = selectedIndex;
    const isItemDisabledRef = React.useRef(isItemDisabled);
    isItemDisabledRef.current = isItemDisabled;

    const lastEmittedRef = React.useRef(positiveMod(selectedIndex, count));
    const lastPropRef = React.useRef(selectedIndex);
    const isScrollingRef = React.useRef(false);
    const rafRef = React.useRef<number | null>(null);
    const settleTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const lastStyledCenterRef = React.useRef<number>(-1);

    const dragRef = React.useRef<{
        active: boolean;
        pointerId: number;
        startY: number;
        startScrollTop: number;
        moved: boolean;
    } | null>(null);

    const applyVisuals = React.useCallback(() => {
        const el = scrollerRef.current;
        if (!el) return;
        const pos = el.scrollTop / itemHeight;
        const centerIdx = Math.round(pos);

        // Update a generous window around the current and previous center so no stale row stays styled
        const prevCenter = lastStyledCenterRef.current;
        const minIdx = Math.max(0, Math.min(centerIdx, prevCenter >= 0 ? prevCenter : centerIdx) - 5);
        const maxIdx = Math.min(totalLength - 1, Math.max(centerIdx, prevCenter >= 0 ? prevCenter : centerIdx) + 5);
        lastStyledCenterRef.current = centerIdx;

        const stepRad = (22 * Math.PI) / 180;
        const radius = itemHeight / stepRad;

        for (let i = minIdx; i <= maxIdx; i++) {
            const node = itemRefs.current[i];
            if (!node) continue;
            const offset = i - pos;
            const absOffset = Math.abs(offset);
            if (absOffset >= 3.8) {
                node.style.opacity = '0';
                continue;
            }
            // True cylindrical drum projection: rows curve inward toward center and vanish
            // cleanly right at the cylinder horizon edge.
            const clampedAngleRad = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, offset * stepRad));
            const cylinderY = radius * Math.sin(clampedAngleRad);
            const linearY = offset * itemHeight;
            const translateY = cylinderY - linearY;

            const angleDeg = Math.max(-64, Math.min(64, -offset * 21));
            const scale = 1 - Math.min(absOffset, 3.8) * 0.05;
            const disabled = isItemDisabledRef.current ? isItemDisabledRef.current(positiveMod(i, count)) : false;
            const opacity = Math.max(0, 1 - absOffset * 0.27) * (disabled ? 0.35 : 1);
            // Keep translate3d on every row including center so GPU layer promotion never flips on stop
            node.style.opacity = opacity.toFixed(3);
            node.style.transform = `translate3d(0, ${translateY.toFixed(2)}px, 0) perspective(460px) rotateX(${angleDeg.toFixed(2)}deg) scale(${scale.toFixed(3)})`;
        }
    }, [count, itemHeight, totalLength]);

    const recenterIfNeeded = React.useCallback(() => {
        if (!circular) return;
        const el = scrollerRef.current;
        if (!el) return;
        const snapped = Math.max(0, Math.min(totalLength - 1, Math.round(el.scrollTop / itemHeight)));
        if (Math.abs(snapped - baseOffsetIndex) > count * 4) {
            const recentered = baseOffsetIndex + positiveMod(snapped, count);
            el.scrollTop = recentered * itemHeight;
            applyVisuals();
        }
    }, [circular, totalLength, itemHeight, baseOffsetIndex, count, applyVisuals]);

    // Place initial scroll position synchronously before first paint
    React.useLayoutEffect(() => {
        const el = scrollerRef.current;
        if (!el) return;
        const initialIdx = baseOffsetIndex + positiveMod(selectedIndex, count);
        el.scrollTop = initialIdx * itemHeight;
        lastEmittedRef.current = positiveMod(selectedIndex, count);
        lastPropRef.current = selectedIndex;
        applyVisuals();
    }, [baseOffsetIndex, count, itemHeight, applyVisuals]);

    // Re-apply visuals whenever disabled state predicate updates (e.g. switching calendar day)
    React.useEffect(() => {
        applyVisuals();
    }, [isItemDisabled, applyVisuals]);

    // Sync only genuine external prop changes (never overwrite user scrolling with stale props)
    React.useEffect(() => {
        if (selectedIndex === lastPropRef.current) return;
        lastPropRef.current = selectedIndex;
        const targetMod = positiveMod(selectedIndex, count);
        if (targetMod === lastEmittedRef.current || isScrollingRef.current) return;
        const el = scrollerRef.current;
        if (!el) return;
        const targetIdx = baseOffsetIndex + targetMod;
        lastEmittedRef.current = targetMod;
        el.scrollTop = targetIdx * itemHeight;
        applyVisuals();
    }, [selectedIndex, count, baseOffsetIndex, itemHeight, applyVisuals]);

    React.useEffect(() => () => {
        if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
        if (settleTimerRef.current !== null) clearTimeout(settleTimerRef.current);
    }, []);

    const handleScroll = React.useCallback(() => {
        isScrollingRef.current = true;
        if (rafRef.current === null) {
            rafRef.current = requestAnimationFrame(() => {
                rafRef.current = null;
                applyVisuals();
                const el = scrollerRef.current;
                if (!el) return;
                const snapped = Math.max(0, Math.min(totalLength - 1, Math.round(el.scrollTop / itemHeight)));
                const mod = positiveMod(snapped, count);
                if (mod !== lastEmittedRef.current) {
                    lastEmittedRef.current = mod;
                    onSelectRef.current(mod);
                }
            });
        }

        if (settleTimerRef.current !== null) clearTimeout(settleTimerRef.current);
        settleTimerRef.current = setTimeout(() => {
            settleTimerRef.current = null;
            isScrollingRef.current = false;
            applyVisuals();
            recenterIfNeeded();

            // Only roll back if the caller enforces disabled/clamped slots (e.g. DatePicker minDate).
            if (!isItemDisabledRef.current) return;
            const el = scrollerRef.current;
            if (!el) return;
            const snapped = Math.max(0, Math.min(totalLength - 1, Math.round(el.scrollTop / itemHeight)));
            const currentMod = positiveMod(snapped, count);
            const allowedMod = positiveMod(selectedIndexRef.current, count);
            if (currentMod !== allowedMod) {
                let delta = allowedMod - currentMod;
                if (circular && delta > count / 2) delta -= count;
                if (circular && delta < -count / 2) delta += count;
                const targetIdx = Math.max(0, Math.min(totalLength - 1, snapped + delta));
                lastEmittedRef.current = allowedMod;
                el.scrollTo({ top: targetIdx * itemHeight, behavior: 'smooth' });
            }
        }, 140);
    }, [applyVisuals, circular, count, itemHeight, recenterIfNeeded, totalLength]);

    const handlePointerDown = React.useCallback((event: React.PointerEvent<HTMLDivElement>) => {
        if (event.button !== 0 || event.pointerType !== 'mouse') return;
        const el = scrollerRef.current;
        if (!el) return;
        el.setPointerCapture(event.pointerId);
        dragRef.current = {
            active: true,
            pointerId: event.pointerId,
            startY: event.clientY,
            startScrollTop: el.scrollTop,
            moved: false,
        };
        // Temporarily disable snap while mouse-dragging so it tracks the cursor 1:1
        el.style.scrollSnapType = 'none';
    }, []);

    const handlePointerMove = React.useCallback((event: React.PointerEvent<HTMLDivElement>) => {
        const drag = dragRef.current;
        const el = scrollerRef.current;
        if (!drag || !drag.active || drag.pointerId !== event.pointerId || !el) return;
        const dy = event.clientY - drag.startY;
        if (Math.abs(dy) > 4) drag.moved = true;
        el.scrollTop = drag.startScrollTop - dy;
    }, []);

    const finishDrag = React.useCallback((event: React.PointerEvent<HTMLDivElement>) => {
        const drag = dragRef.current;
        const el = scrollerRef.current;
        if (!drag || !drag.active || drag.pointerId !== event.pointerId || !el) return;
        dragRef.current = null;
        if (el.hasPointerCapture(event.pointerId)) {
            el.releasePointerCapture(event.pointerId);
        }
        el.style.scrollSnapType = 'y mandatory';

        if (!drag.moved) {
            const rect = el.getBoundingClientRect();
            const centerY = rect.top + rect.height / 2;
            const rowOffset = Math.round((event.clientY - centerY) / itemHeight);
            const currentIdx = Math.round(el.scrollTop / itemHeight);
            const targetIdx = Math.max(0, Math.min(totalLength - 1, currentIdx + rowOffset));
            el.scrollTo({ top: targetIdx * itemHeight, behavior: 'smooth' });
        } else {
            const targetIdx = Math.max(0, Math.min(totalLength - 1, Math.round(el.scrollTop / itemHeight)));
            el.scrollTo({ top: targetIdx * itemHeight, behavior: 'smooth' });
        }
    }, [itemHeight, totalLength]);

    const handleKeyDown = React.useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
        const el = scrollerRef.current;
        if (!el) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const dir = event.key === 'ArrowDown' ? 1 : -1;
            const currentIdx = Math.round(el.scrollTop / itemHeight);
            const targetIdx = Math.max(0, Math.min(totalLength - 1, currentIdx + dir));
            el.scrollTo({ top: targetIdx * itemHeight, behavior: 'smooth' });
        }
    }, [itemHeight, totalLength]);

    const wheelHeight = itemHeight * WHEEL_HEIGHT_RATIO;
    const padY = (wheelHeight - itemHeight) / 2;

    return (
        <div
            ref={scrollerRef}
            className="ios-wheel-col"
            role="listbox"
            tabIndex={0}
            onScroll={handleScroll}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={finishDrag}
            onPointerCancel={finishDrag}
            onKeyDown={handleKeyDown}
            style={{
                position: 'relative',
                width,
                height: wheelHeight,
                paddingTop: padY,
                paddingBottom: padY,
                boxSizing: 'border-box',
                cursor: 'grab',
                userSelect: 'none',
                outline: 'none',
                WebkitMaskImage: 'linear-gradient(to bottom, transparent 0%, black 16%, black 84%, transparent 100%)',
                maskImage: 'linear-gradient(to bottom, transparent 0%, black 16%, black 84%, transparent 100%)',
            }}
        >
            <WheelItemsList
                items={items}
                totalLength={totalLength}
                itemHeight={itemHeight}
                fontSize={fontSize}
                textColor={theme.colors.text}
                itemRefs={itemRefs}
            />
        </div>
    );
});

/**
 * Dual-column Web iOS-style circular hour/minute wheel with a shared rounded center selection bar.
 */
export const IosWheelTimePicker = React.memo(function IosWheelTimePicker({
    hour,
    minute,
    onChange,
    circular = true,
    itemHeight = DEFAULT_ITEM_HEIGHT,
    fontSize = 14,
    columnWidth = 48,
    isHourDisabled,
    isMinuteDisabled,
}: IosWheelTimePickerProps) {
    const { theme } = useUnistyles();
    const hourRef = React.useRef(hour);
    const minuteRef = React.useRef(minute);
    hourRef.current = hour;
    minuteRef.current = minute;

    const handleHourSelect = React.useCallback((nextHour: number) => {
        if (nextHour === hourRef.current) return;
        hourRef.current = nextHour;
        onChange(nextHour, minuteRef.current);
    }, [onChange]);

    const handleMinuteSelect = React.useCallback((nextMinute: number) => {
        if (nextMinute === minuteRef.current) return;
        minuteRef.current = nextMinute;
        onChange(hourRef.current, nextMinute);
    }, [onChange]);

    const wheelHeight = itemHeight * WHEEL_HEIGHT_RATIO;
    const centerTop = (wheelHeight - itemHeight) / 2;
    const highlightBg = theme.dark ? 'rgba(255, 255, 255, 0.11)' : 'rgba(120, 120, 128, 0.12)';

    return (
        <div
            style={{
                position: 'relative',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                height: wheelHeight,
                padding: '0 4px',
                userSelect: 'none',
            }}
        >
            <div
                style={{
                    position: 'absolute',
                    top: centerTop,
                    left: 0,
                    right: 0,
                    height: itemHeight,
                    borderRadius: 7,
                    backgroundColor: highlightBg,
                    pointerEvents: 'none',
                }}
            />
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, position: 'relative' }}>
                <IosWheelPicker
                    items={HOURS}
                    selectedIndex={hour}
                    onSelectIndex={handleHourSelect}
                    circular={circular}
                    itemHeight={itemHeight}
                    width={columnWidth}
                    fontSize={fontSize}
                    isItemDisabled={isHourDisabled}
                />
                <IosWheelPicker
                    items={MINUTES}
                    selectedIndex={minute}
                    onSelectIndex={handleMinuteSelect}
                    circular={circular}
                    itemHeight={itemHeight}
                    width={columnWidth}
                    fontSize={fontSize}
                    isItemDisabled={isMinuteDisabled}
                />
            </div>
        </div>
    );
});
