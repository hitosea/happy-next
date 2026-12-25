import { useEffect } from 'react';
import { Platform } from 'react-native';

import { getDesktopPlatform } from '@/desktop/desktopWindowUtils';
import { desktopKeyboardShortcutAction, type DesktopKeyboardShortcutAction } from '@/desktop/desktopKeyboardShortcuts';
import { isTauriDesktop } from '@/utils/tauri';

type KeyboardShortcutHandlers = {
    enabled: boolean;
    onSearch: () => void;
    /** Returns true when a focused local screen handled ⌘F / Ctrl+F; false lets regular browsers keep native find. */
    onFind: (source: 'browser' | 'desktop') => boolean;
    onNewSession: () => void;
    onSettings: () => void;
    onSessions: () => void;
    onInbox: () => void;
    onDootask: () => void;
    onBack: () => void;
    onForward: () => void;
    onEscape?: () => void;
};

export function useGlobalKeyboard(handlers: KeyboardShortcutHandlers) {
    useEffect(() => {
        if (Platform.OS !== 'web') {
            return;
        }

        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.defaultPrevented || event.isComposing) {
                return;
            }

            const desktop = isTauriDesktop();
            const key = event.key.toLowerCase();

            // Keep the command-palette shortcut (and custom in-session find when a virtualized chat
            // screen is focused) available in regular browsers. The remaining shortcuts are desktop-app only.
            if (!desktop) {
                if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
                    if (key === 'k') {
                        event.preventDefault();
                        event.stopPropagation();
                        handlers.onSearch();
                        return;
                    }
                    if (key === 'f' && handlers.enabled && handlers.onFind('browser')) {
                        event.preventDefault();
                        event.stopPropagation();
                        return;
                    }
                }
                return;
            }

            if (event.key === 'Escape' && handlers.onEscape) {
                event.preventDefault();
                event.stopPropagation();
                handlers.onEscape();
                return;
            }

            if (!handlers.enabled) {
                return;
            }

            const desktopPlatform = getDesktopPlatform();
            if (!desktopPlatform) {
                return;
            }
            const shortcut = desktopKeyboardShortcutAction(event, desktopPlatform);
            if (!shortcut) {
                return;
            }

            const actions: Record<DesktopKeyboardShortcutAction, () => void> = {
                search: handlers.onSearch,
                find: () => { handlers.onFind('desktop'); },
                newSession: handlers.onNewSession,
                settings: handlers.onSettings,
                sessions: handlers.onSessions,
                inbox: handlers.onInbox,
                dootask: handlers.onDootask,
                back: handlers.onBack,
                forward: handlers.onForward,
            };

            event.preventDefault();
            event.stopPropagation();
            actions[shortcut]();
        };

        window.addEventListener('keydown', handleKeyDown, { capture: true });
        return () => window.removeEventListener('keydown', handleKeyDown, { capture: true });
    }, [handlers]);

    useEffect(() => {
        if (!isTauriDesktop()) {
            return;
        }

        let unlisten: (() => void) | undefined;
        let cancelled = false;
        void import('@tauri-apps/api/event').then(async ({ listen }) => {
            const dispose = await listen<{ action: DesktopKeyboardShortcutAction }>('desktop-menu-action', ({ payload }) => {
                if (!handlers.enabled) {
                    return;
                }
                const actions: Record<DesktopKeyboardShortcutAction, () => void> = {
                    search: handlers.onSearch,
                    find: () => { handlers.onFind('desktop'); },
                    newSession: handlers.onNewSession,
                    settings: handlers.onSettings,
                    sessions: handlers.onSessions,
                    inbox: handlers.onInbox,
                    dootask: handlers.onDootask,
                    back: handlers.onBack,
                    forward: handlers.onForward,
                };
                actions[payload.action]?.();
            });
            if (cancelled) {
                dispose();
            } else {
                unlisten = dispose;
            }
        }).catch((error) => console.warn('Failed to register desktop menu listener:', error));

        return () => {
            cancelled = true;
            unlisten?.();
        };
    }, [handlers]);
}
