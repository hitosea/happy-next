import * as React from 'react';

/** Native pass-through; modals on native mount their own ToastHost inside their modal window. */
export function ToastPortal({ children }: { children: React.ReactNode }) {
    return <>{children}</>;
}
