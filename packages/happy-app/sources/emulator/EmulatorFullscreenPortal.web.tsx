import { useLayoutEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { View } from 'react-native';
import type { EmulatorFullscreenPortalProps } from './EmulatorFullscreenPortal';

const FULLSCREEN_HOST_STYLE: Partial<CSSStyleDeclaration> = {
    position: 'fixed',
    top: '0',
    left: '0',
    right: '0',
    bottom: '0',
    width: '100vw',
    height: '100vh',
    zIndex: '9000',
    display: 'flex',
    flexDirection: 'column',
};

const DOCKED_HOST_STYLE: Partial<CSSStyleDeclaration> = {
    position: '',
    top: '',
    left: '',
    right: '',
    bottom: '',
    width: '100%',
    height: '100%',
    zIndex: '',
    display: 'flex',
    flexDirection: 'column',
};

/**
 * Keeps the emulator/remote-desktop panel mounted inside one stable DOM host so toggling
 * fullscreen can promote it directly onto `document.body` — escaping Drawer transforms and
 * DesktopWindowFrame clipping — without unmounting React or interrupting active streams.
 */
export function EmulatorFullscreenPortal({
    fullscreen,
    width,
    children,
}: EmulatorFullscreenPortalProps) {
    const slotRef = useRef<any>(null);
    const hostEl = useMemo(
        () => (typeof document !== 'undefined' ? document.createElement('div') : null),
        [],
    );

    useLayoutEffect(() => {
        if (!hostEl || typeof document === 'undefined') return;
        if (fullscreen) {
            Object.assign(hostEl.style, FULLSCREEN_HOST_STYLE);
            if (hostEl.parentNode !== document.body) {
                document.body.appendChild(hostEl);
            }
            return;
        }

        Object.assign(hostEl.style, DOCKED_HOST_STYLE);
        const slot = slotRef.current as HTMLElement | null;
        if (slot && hostEl.parentNode !== slot) {
            slot.appendChild(hostEl);
        }
    }, [fullscreen, hostEl]);

    useLayoutEffect(() => {
        if (!hostEl) return;
        return () => {
            hostEl.remove();
        };
    }, [hostEl]);

    return (
        <>
            <View
                ref={slotRef}
                style={{
                    width: fullscreen ? 0 : width,
                    height: '100%',
                    flexShrink: 0,
                }}
            />
            {hostEl ? createPortal(children, hostEl) : children}
        </>
    );
}
