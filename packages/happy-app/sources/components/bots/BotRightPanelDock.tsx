import React, { memo, type ReactNode } from 'react';
import { Platform, useWindowDimensions, View } from 'react-native';
import { usePathname, useRouter } from 'expo-router';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useLocalSettingMutable } from '@/sync/storage';
import { findBotByHomeSessionId, useBotStore } from '@/sync/bots/botStore';
import { BotPanel } from './BotPanel';

const DESKTOP_BREAKPOINT = 960;
const DEFAULT_DESKTOP_PANEL_WIDTH = 360;
const MIN_WEB_BOT_PANEL_WIDTH = 320;
const MAX_WEB_BOT_PANEL_WIDTH = 720;
const MIN_WEB_MAIN_WIDTH = 440;

function clampBotPanelWidth(width: number, windowWidth: number): number {
    const maxWidth = Math.min(
        MAX_WEB_BOT_PANEL_WIDTH,
        Math.max(MIN_WEB_BOT_PANEL_WIDTH, windowWidth - MIN_WEB_MAIN_WIDTH),
    );
    return Math.min(Math.max(Math.round(width), MIN_WEB_BOT_PANEL_WIDTH), maxWidth);
}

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
        position: 'relative',
        borderLeftWidth: StyleSheet.hairlineWidth,
        borderLeftColor: theme.colors.divider,
        backgroundColor: theme.colors.groupped.background,
    },
}));

/**
 * Outer full-height Bot right panel dock mounted in `app/(app)/_layout.tsx`
 * alongside `<Stack>` (mirroring `TerminalPanelDock` and `SidebarNavigator` resize behavior).
 *
 * - Wide desktop (`>= 960px`): full top-to-bottom column next to the app stack with a draggable
 *   left-edge resize handle on Web (persisted to `webBotPanelWidth`).
 * - Narrow / phone (`< 960px`): pushes the native Expo Router page `/bot/[id]/panel` so users get
 *   native iOS edge-swipe back navigation and standard stack transitions.
 */
export const BotRightPanelDock = memo(({ children }: { children: ReactNode }) => {
    const router = useRouter();
    const pathname = usePathname();
    const { theme } = useUnistyles();
    const { width: windowWidth } = useWindowDimensions();
    const isWeb = Platform.OS === 'web';

    const open = useBotStore((s) => s.desktopPanelOpen);
    const activeBotId = useBotStore((s) => s.activePanelBotId);
    const activePanelTab = useBotStore((s) => s.activePanelTab);
    const activeWorkSubTab = useBotStore((s) => s.activeWorkSubTab);
    const activeMemorySubTab = useBotStore((s) => s.activeMemorySubTab);
    const bots = useBotStore((s) => s.bots);
    const bot = activeBotId ? bots[activeBotId] ?? null : null;
    const openBotPanel = useBotStore((s) => s.openBotPanel);
    const closeBotPanel = useBotStore((s) => s.closeBotPanel);

    const [persistedWidth, setPersistedWidth] = useLocalSettingMutable('webBotPanelWidth');
    const [liveWidth, setLiveWidth] = React.useState<number | null>(null);
    const [isHoveringHandle, setIsHoveringHandle] = React.useState(false);
    const [isDragging, setIsDragging] = React.useState(false);

    const panelWidth = React.useMemo(() => {
        if (!isWeb) return DEFAULT_DESKTOP_PANEL_WIDTH;
        return clampBotPanelWidth(liveWidth ?? persistedWidth ?? DEFAULT_DESKTOP_PANEL_WIDTH, windowWidth);
    }, [isWeb, liveWidth, persistedWidth, windowWidth]);

    const panelWidthRef = React.useRef<number>(panelWidth);
    const dragStartWidthRef = React.useRef<number | null>(null);
    const dragStartXRef = React.useRef<number | null>(null);
    const isResizingRef = React.useRef(false);

    React.useEffect(() => {
        panelWidthRef.current = panelWidth;
    }, [panelWidth]);

    const startWebResize = React.useCallback((clientX: number) => {
        if (!isWeb || isResizingRef.current) {
            return;
        }
        isResizingRef.current = true;
        setIsDragging(true);
        dragStartWidthRef.current = panelWidthRef.current;
        dragStartXRef.current = clientX;

        const handleMove = (event: PointerEvent | MouseEvent) => {
            const startWidth = dragStartWidthRef.current;
            const startX = dragStartXRef.current;
            if (startWidth === null || startX === null) return;
            // Right-docked panel: dragging left (smaller clientX) widens the panel.
            setLiveWidth(clampBotPanelWidth(startWidth - (event.clientX - startX), windowWidth));
        };

        const handleEnd = (event: PointerEvent | MouseEvent) => {
            const startWidth = dragStartWidthRef.current;
            const startX = dragStartXRef.current;
            if (startWidth !== null && startX !== null) {
                setPersistedWidth(clampBotPanelWidth(startWidth - (event.clientX - startX), windowWidth));
            }
            setLiveWidth(null);
            setIsDragging(false);
            dragStartWidthRef.current = null;
            dragStartXRef.current = null;
            isResizingRef.current = false;

            window.removeEventListener('pointermove', handleMove);
            window.removeEventListener('pointerup', handleEnd);
            window.removeEventListener('mousemove', handleMove);
            window.removeEventListener('mouseup', handleEnd);
            document.body.style.cursor = '';
            document.body.style.userSelect = '';
        };

        window.addEventListener('pointermove', handleMove);
        window.addEventListener('pointerup', handleEnd, { once: true });
        window.addEventListener('mousemove', handleMove);
        window.addEventListener('mouseup', handleEnd, { once: true });
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
    }, [isWeb, setPersistedWidth, windowWidth]);

    React.useEffect(() => {
        return () => {
            if (Platform.OS === 'web') {
                document.body.style.cursor = '';
                document.body.style.userSelect = '';
            }
            isResizingRef.current = false;
        };
    }, []);

    const isWide = windowWidth >= DESKTOP_BREAKPOINT;
    const visible = Boolean(open && activeBotId && bot);

    // Narrow / mobile: push native stack page for edge-swipe back navigation.
    React.useEffect(() => {
        if (!visible || isWide || !activeBotId) return;
        closeBotPanel();
        const sub = activePanelTab === 'memory'
            ? activeMemorySubTab
            : activePanelTab === 'watches'
                ? activeWorkSubTab
                : '';
        const subQuery = sub ? `&sub=${encodeURIComponent(sub)}` : '';
        router.push(`/bot/${encodeURIComponent(activeBotId)}/panel?tab=${encodeURIComponent(activePanelTab)}${subQuery}`);
    }, [visible, isWide, activeBotId, activePanelTab, activeWorkSubTab, activeMemorySubTab, closeBotPanel, router]);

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
                <View testID="bot-right-panel" style={[styles.desktopPanel, { width: panelWidth }]}>
                    {isWeb && (
                        <View
                            testID="bot-panel-resize-handle"
                            {...({
                                onPointerDown: (event: React.PointerEvent) => {
                                    event.preventDefault();
                                    startWebResize(event.clientX);
                                },
                                onMouseDown: (event: React.MouseEvent) => {
                                    event.preventDefault();
                                    startWebResize(event.clientX);
                                },
                                onMouseEnter: () => setIsHoveringHandle(true),
                                onMouseLeave: () => setIsHoveringHandle(false),
                            } as any)}
                            style={{
                                position: 'absolute',
                                top: 0,
                                left: -4,
                                bottom: 0,
                                width: 8,
                                cursor: 'col-resize',
                                zIndex: 20,
                                alignItems: 'center',
                            } as any}
                        >
                            {(isHoveringHandle || isDragging) && (
                                <View
                                    style={{
                                        width: 2,
                                        height: '100%',
                                        backgroundColor: theme.colors.textLink,
                                        opacity: isDragging ? 0.85 : 0.45,
                                    }}
                                />
                            )}
                        </View>
                    )}
                    <BotPanel bot={bot} onClose={closeBotPanel} />
                </View>
            )}
        </View>
    );
});
