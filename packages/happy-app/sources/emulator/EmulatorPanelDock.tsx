import { memo, useEffect, useState, type ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';
import { isTauriDesktop } from '@/utils/tauri';
import { EmulatorPanel } from './EmulatorPanel';
import {
    toggleEmulatorPanel,
    useEmulatorPanelOpen,
} from './emulatorPanelState';
import { isEmulatorToggleShortcut } from './emulatorTypes';
import { useEmulatorPanelAvailable } from './useEmulatorPanelAvailable';

/**
 * Wraps the main column with the unified right-side remote devices workbench (mobile devices
 * and computer desktops, web and desktop only). The workbench is independent of the left-hand
 * session/project navigation so switching sessions, projects, or machines never interrupts
 * an active stream.
 *
 * Toggle shortcut: Control+Shift+M on macOS web (also Cmd+Shift+M on macOS desktop), Ctrl+Shift+M on Windows/Linux.
 */
export const EmulatorPanelDock = memo(({ children }: { children: ReactNode }) => {
    const available = useEmulatorPanelAvailable();
    const open = useEmulatorPanelOpen();
    const [containerWidth, setContainerWidth] = useState(0);
    const [hasOpened, setHasOpened] = useState(open);

    if (open && !hasOpened) {
        setHasOpened(true);
    }

    // Global toggle shortcut (platform-aware).
    useEffect(() => {
        if (!available) return;
        const desktop = isTauriDesktop();
        const handleKeyDown = (event: KeyboardEvent) => {
            if (!isEmulatorToggleShortcut(event, { isDesktop: desktop })) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            toggleEmulatorPanel();
        };
        window.addEventListener('keydown', handleKeyDown, { capture: true });
        return () => window.removeEventListener('keydown', handleKeyDown, { capture: true });
    }, [available]);

    return (
        <View
            style={styles.row}
            onLayout={(event) => setContainerWidth(event.nativeEvent.layout.width)}
        >
            <View style={styles.main}>
                {children}
            </View>
            {available && hasOpened ? <EmulatorPanel containerWidth={containerWidth} open={open} /> : null}
        </View>
    );
});

const styles = StyleSheet.create({
    row: {
        flex: 1,
        flexDirection: 'row',
    },
    main: {
        flex: 1,
        flexBasis: 0,
        minWidth: 0,
    },
});
