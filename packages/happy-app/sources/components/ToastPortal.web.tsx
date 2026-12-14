import * as React from 'react';
import { createPortal } from 'react-dom';

/**
 * Renders the toast directly on document.body above RNW modals (zIndex 9999)
 * and tooltips (zIndex 10000), so toasts remain visible over fullscreen viewers.
 */
export function ToastPortal({ children }: { children: React.ReactNode }) {
    if (typeof document === 'undefined') return <>{children}</>;

    return createPortal(
        <div
            style={{
                position: 'fixed',
                inset: 0,
                zIndex: 100000,
                pointerEvents: 'none',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
            }}
        >
            {children}
        </div>,
        document.body,
    );
}
