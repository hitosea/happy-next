import * as React from 'react';
import { createPortal } from 'react-dom';
import { useUnistyles } from 'react-native-unistyles';
import { IosWheelTimePicker } from '@/components/IosWheelPicker';
import type { ScheduleTimePickerProps } from './ScheduleTimePicker';

const VIEWPORT_EDGE = 8;
const ANCHOR_GAP = 8;

/**
 * Web: floats an iOS-style circular wheel time picker directly above its anchor button via a
 * document.body portal (high z-index, never covered by navigation headers).
 */
export const ScheduleTimePicker = React.memo(function ScheduleTimePicker({
    visible,
    hour,
    minute,
    onChange,
    onClose,
}: ScheduleTimePickerProps) {
    const { theme } = useUnistyles();
    const markerRef = React.useRef<HTMLSpanElement>(null);
    const panelRef = React.useRef<HTMLDivElement>(null);
    const [pos, setPos] = React.useState<{ left: number; bottom: number } | null>(null);

    const updatePosition = React.useCallback(() => {
        const anchor = markerRef.current?.parentElement;
        if (!anchor) return;
        const rect = anchor.getBoundingClientRect();
        const panelWidth = panelRef.current?.offsetWidth ?? 0;
        const panelHeight = panelRef.current?.offsetHeight ?? 0;

        let left = rect.left;
        if (panelWidth > 0) {
            left = Math.min(left, window.innerWidth - panelWidth - VIEWPORT_EDGE);
        }
        left = Math.max(VIEWPORT_EDGE, left);

        let bottom = window.innerHeight - rect.top + ANCHOR_GAP;
        if (panelHeight > 0) {
            const maxBottom = Math.max(VIEWPORT_EDGE, window.innerHeight - panelHeight - VIEWPORT_EDGE);
            bottom = Math.min(bottom, maxBottom);
        }
        bottom = Math.max(VIEWPORT_EDGE, bottom);

        setPos((prev) => (prev && prev.left === left && prev.bottom === bottom ? prev : { left, bottom }));
    }, []);

    React.useLayoutEffect(() => {
        if (!visible) {
            setPos(null);
            return;
        }
        updatePosition();
        const raf = requestAnimationFrame(updatePosition);
        window.addEventListener('resize', updatePosition);
        window.addEventListener('scroll', updatePosition, true);
        return () => {
            cancelAnimationFrame(raf);
            window.removeEventListener('resize', updatePosition);
            window.removeEventListener('scroll', updatePosition, true);
        };
    }, [visible, updatePosition]);

    React.useEffect(() => {
        if (!visible) return;
        const anchor = markerRef.current?.parentElement;
        const onPointerDown = (event: PointerEvent) => {
            const target = event.target as Node;
            if (panelRef.current?.contains(target) || anchor?.contains(target)) return;
            onClose();
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            event.stopPropagation();
            onClose();
        };
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('keydown', onKeyDown, true);
        return () => {
            document.removeEventListener('pointerdown', onPointerDown, true);
            document.removeEventListener('keydown', onKeyDown, true);
        };
    }, [visible, onClose]);

    if (!visible) return null;

    return (
        <>
            <span ref={markerRef} style={{ display: 'none' }} />
            {typeof document !== 'undefined' && createPortal(
                <div
                    ref={panelRef}
                    style={{
                        position: 'fixed',
                        bottom: pos ? pos.bottom : -9999,
                        left: pos ? pos.left : -9999,
                        opacity: pos ? 1 : 0,
                        zIndex: 10000,
                        padding: '8px 6px',
                        backgroundColor: theme.colors.surface,
                        border: `1px solid ${theme.colors.divider}`,
                        borderRadius: 12,
                        boxShadow: '0 10px 28px rgba(0, 0, 0, 0.28)',
                        userSelect: 'none',
                    }}
                >
                    <IosWheelTimePicker
                        hour={hour}
                        minute={minute}
                        onChange={onChange}
                        circular
                    />
                </div>,
                document.body,
            )}
        </>
    );
});
