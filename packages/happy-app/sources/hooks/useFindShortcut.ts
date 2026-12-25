import { useEffect, useRef } from 'react';

export type FindShortcutHandler = () => void;

const activeHandlers: FindShortcutHandler[] = [];

/**
 * Registers a LIFO local `Find` (⌘F / Ctrl+F) handler for the currently focused screen
 * (e.g. `SessionView`'s floating in-session find bar). Returns an unregister callback.
 */
export function registerFindShortcutHandler(handler: FindShortcutHandler): () => void {
    activeHandlers.push(handler);
    return () => {
        const index = activeHandlers.lastIndexOf(handler);
        if (index !== -1) {
            activeHandlers.splice(index, 1);
        }
    };
}

export function hasFindShortcutHandler(): boolean {
    return activeHandlers.length > 0;
}

/** Invokes the topmost registered local find handler, returning true if one handled the shortcut. */
export function invokeFindShortcut(): boolean {
    const top = activeHandlers[activeHandlers.length - 1];
    if (!top) return false;
    top();
    return true;
}

/**
 * Reads any non-empty single-line text selection in the current web document so pressing ⌘F
 * after selecting an identifier or error code pre-fills the Find Bar (matching VS Code / Chrome).
 */
export function readSelectedFindSeedText(maxLength = 120): string | null {
    if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return null;
    const raw = window.getSelection()?.toString() ?? '';
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > maxLength || /[\r\n]/.test(trimmed)) return null;
    return trimmed;
}

export function useRegisterFindShortcut(handler: FindShortcutHandler, enabled: boolean): void {
    const handlerRef = useRef(handler);
    handlerRef.current = handler;

    useEffect(() => {
        if (!enabled) return;
        return registerFindShortcutHandler(() => handlerRef.current());
    }, [enabled]);
}
