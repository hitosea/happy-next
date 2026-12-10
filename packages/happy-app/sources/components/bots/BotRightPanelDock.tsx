import React, { memo, type ReactNode } from 'react';
import { useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { StyleSheet } from 'react-native-unistyles';
import { useBotStore } from '@/sync/bots/botStore';
import { BotPanel } from './BotPanel';

const DESKTOP_BREAKPOINT = 960;
const DESKTOP_PANEL_WIDTH = 340;

const styles = StyleSheet.create((theme) => ({
    row: {
        flex: 1,
        flexDirection: 'row',
        position: 'relative',
    },
    main: {
        flex: 1,
        minWidth: 0,
    },
    desktopPanel: {
        width: DESKTOP_PANEL_WIDTH,
        borderLeftWidth: StyleSheet.hairlineWidth,
        borderLeftColor: theme.colors.divider,
        backgroundColor: theme.colors.surface,
    },
    mobileOverlay: {
        position: 'absolute',
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        zIndex: 1200,
        backgroundColor: theme.colors.surface,
    },
}));

/**
 * Outer full-height Bot right panel dock mounted in `app/(app)/_layout.tsx`
 * alongside `<Stack>` (mirroring `TerminalPanelDock`).
 *
 * - Wide desktop (`>= 960px`): full top-to-bottom column next to the app stack so chat headers,
 *   back buttons, message streams, and `<AgentInput />` stay strictly aligned with zero squeeze jump.
 * - Narrow / phone (`< 960px`): clean full-screen slide overlay.
 */
export const BotRightPanelDock = memo(({ children }: { children: ReactNode }) => {
    const { width } = useWindowDimensions();
    const safeArea = useSafeAreaInsets();
    const open = useBotStore((s) => s.desktopPanelOpen);
    const activeBotId = useBotStore((s) => s.activePanelBotId);
    const bot = useBotStore((s) => (s.activePanelBotId ? s.bots[s.activePanelBotId] ?? null : null));
    const closeBotPanel = useBotStore((s) => s.closeBotPanel);

    const isWide = width >= DESKTOP_BREAKPOINT;
    const visible = Boolean(open && activeBotId && bot);

    return (
        <View style={styles.row}>
            <View style={styles.main}>{children}</View>
            {visible && bot && isWide && (
                <View style={styles.desktopPanel}>
                    <BotPanel bot={bot} onClose={closeBotPanel} />
                </View>
            )}
            {visible && bot && !isWide && (
                <View
                    style={[
                        styles.mobileOverlay,
                        { paddingTop: safeArea.top, paddingBottom: safeArea.bottom },
                    ]}
                >
                    <BotPanel bot={bot} onClose={closeBotPanel} />
                </View>
            )}
        </View>
    );
});
