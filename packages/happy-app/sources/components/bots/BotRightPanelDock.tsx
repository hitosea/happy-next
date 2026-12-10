import React, { memo, type ReactNode } from 'react';
import { useWindowDimensions, View } from 'react-native';
import { usePathname, useRouter } from 'expo-router';
import { StyleSheet } from 'react-native-unistyles';
import { findBotByHomeSessionId, useBotStore } from '@/sync/bots/botStore';
import { BotPanel } from './BotPanel';

const DESKTOP_BREAKPOINT = 960;
const DESKTOP_PANEL_WIDTH = 340;

function extractSessionIdFromPathname(pathname: string): string | null {
    const match = pathname.match(/^\/session\/([^/]+)/);
    return match ? decodeURIComponent(match[1]) : null;
}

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
        backgroundColor: theme.colors.groupped.background,
    },
}));

/**
 * Outer full-height Bot right panel dock mounted in `app/(app)/_layout.tsx`
 * alongside `<Stack>` (mirroring `TerminalPanelDock`).
 *
 * - Wide desktop (`>= 960px`): full top-to-bottom column next to the app stack so chat headers,
 *   back buttons, message streams, and `<AgentInput />` stay strictly aligned with zero squeeze jump.
 *   Automatically switches to the newly selected Bot when switching between Bot sessions, and closes
 *   when navigating to a regular session or non-session page.
 * - Narrow / phone (`< 960px`): pushes the native Expo Router page `/bot/[id]/panel` so users get
 *   native iOS edge-swipe back navigation and standard stack transitions.
 */
export const BotRightPanelDock = memo(({ children }: { children: ReactNode }) => {
    const router = useRouter();
    const pathname = usePathname();
    const { width } = useWindowDimensions();
    const open = useBotStore((s) => s.desktopPanelOpen);
    const activeBotId = useBotStore((s) => s.activePanelBotId);
    const activePanelTab = useBotStore((s) => s.activePanelTab);
    const bots = useBotStore((s) => s.bots);
    const bot = activeBotId ? bots[activeBotId] ?? null : null;
    const openBotPanel = useBotStore((s) => s.openBotPanel);
    const closeBotPanel = useBotStore((s) => s.closeBotPanel);

    const isWide = width >= DESKTOP_BREAKPOINT;
    const visible = Boolean(open && activeBotId && bot);

    // Narrow / mobile: push native stack page for edge-swipe back navigation.
    React.useEffect(() => {
        if (!visible || isWide || !activeBotId) return;
        closeBotPanel();
        router.push(`/bot/${encodeURIComponent(activeBotId)}/panel?tab=${encodeURIComponent(activePanelTab)}`);
    }, [visible, isWide, activeBotId, activePanelTab, closeBotPanel, router]);

    // Wide desktop: when the user navigates to another session while the panel is open,
    // follow to the new Bot if it's a Bot home session, or close if it's a regular session / other page.
    const prevPathnameRef = React.useRef(pathname);
    React.useEffect(() => {
        if (prevPathnameRef.current === pathname) return;
        prevPathnameRef.current = pathname;

        if (!isWide || !open) return;

        const nextSessionId = extractSessionIdFromPathname(pathname);
        if (!nextSessionId) {
            closeBotPanel();
            return;
        }
        const targetBot = findBotByHomeSessionId(bots, nextSessionId);
        if (targetBot) {
            if (targetBot.id !== activeBotId) {
                openBotPanel(targetBot.id, activePanelTab);
            }
        } else {
            closeBotPanel();
        }
    }, [pathname, isWide, open, bots, activeBotId, activePanelTab, openBotPanel, closeBotPanel]);

    return (
        <View style={styles.row}>
            <View style={styles.main}>{children}</View>
            {visible && bot && isWide && (
                <View style={styles.desktopPanel}>
                    <BotPanel bot={bot} onClose={closeBotPanel} />
                </View>
            )}
        </View>
    );
});
