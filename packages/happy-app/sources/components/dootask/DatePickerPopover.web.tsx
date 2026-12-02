import * as React from 'react';
import { createPortal } from 'react-dom';
import { useUnistyles } from 'react-native-unistyles';
import { DatePicker } from './DatePicker';
import type { DatePickerPopoverProps } from './DatePickerPopover';

const VIEWPORT_EDGE = 8;
const ANCHOR_GAP = 8;

/**
 * Web: floats the picker directly above its anchor element via a document.body portal so it sits
 * above navigation headers and is never clipped or squished by narrow button containers. A click
 * anywhere outside closes it, as does Escape. Outside the anchor the click or key is not passed on,
 * so an enclosing sheet or modal stays open; on the anchor's own controls the click goes through.
 */
export function DatePickerPopover({ visible, onClose, ...pickerProps }: DatePickerPopoverProps) {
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
            // Keep the top edge inside the viewport if the window is short.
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
        // Re-measure once after the portal panel mounts so panelWidth/panelHeight clamping applies.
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
            // This press only dismisses the picker: what is under the pointer (the sheet's
            // backdrop, say) must not also react to the click that follows it. React takes
            // clicks at the root, below `document`, so stopping it in the capture phase is enough.
            const swallowClick = (clickEvent: MouseEvent) => {
                clickEvent.stopPropagation();
                clickEvent.preventDefault();
            };
            document.addEventListener('click', swallowClick, true);
            // The click comes right after the release; if there is none (a drag), do not keep
            // swallowing the user's next one.
            document.addEventListener('pointerup', () => {
                setTimeout(() => document.removeEventListener('click', swallowClick, true), 0);
            }, { once: true, capture: true });
        };
        // A click on the anchor, outside the picker, closes it as well, but is passed on: it may be
        // the toggle or another option. Closing is deferred until that handler has run; closing
        // first would let the toggle reopen the picker it was meant to close.
        const onClick = (event: MouseEvent) => {
            const target = event.target as Node;
            if (anchor?.contains(target) && !panelRef.current?.contains(target)) setTimeout(onClose, 0);
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            // Capture and stop it: otherwise the enclosing modal would close the whole sheet. RN
            // Web's Modal closes on the keyup, which arrives after this listener is gone, so that
            // one is swallowed here too.
            event.stopPropagation();
            document.addEventListener('keyup', (keyUpEvent) => {
                if (keyUpEvent.key === 'Escape') keyUpEvent.stopPropagation();
            }, { once: true, capture: true });
            onClose();
        };
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('click', onClick, true);
        document.addEventListener('keydown', onKeyDown, true);
        return () => {
            document.removeEventListener('pointerdown', onPointerDown, true);
            document.removeEventListener('click', onClick, true);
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
                        width: 'max-content',
                        maxWidth: `calc(100vw - ${VIEWPORT_EDGE * 2}px)`,
                        maxHeight: `calc(100vh - ${VIEWPORT_EDGE * 2}px)`,
                        overflow: 'auto',
                        boxSizing: 'border-box',
                        backgroundColor: theme.colors.surface,
                        border: `1px solid ${theme.colors.divider}`,
                        borderRadius: 12,
                        boxShadow: '0 8px 24px rgba(0, 0, 0, 0.25)',
                    }}
                >
                    <DatePicker {...pickerProps} />
                </div>,
                document.body,
            )}
        </>
    );
}
