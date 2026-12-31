import { useSocketStatus, useFriendRequests } from '@/sync/storage';
import * as React from 'react';
import { Text, View, useWindowDimensions, Dimensions, Platform } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { usePathname, useRouter } from 'expo-router';
import { useHeaderHeight } from '@/utils/responsive';
import { isRunningOnMac } from '@/utils/platform';
import { Typography } from '@/constants/Typography';
import { StatusDot } from './StatusDot';
import { MachineRail, MACHINE_RAIL_BUTTON_SIZE, MACHINE_RAIL_WIDTH } from './MachineRail';
import { SidebarSearchRow } from './SidebarSearchRow';
import { useSettingMutable, useScheduledTasksDot } from '@/sync/storage';
import { sync } from '@/sync/sync';
import { MainView } from './MainView';
import { Image } from 'expo-image';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { t } from '@/text';
import { useInboxHasContent } from '@/hooks/useInboxHasContent';
import { useDootaskProfile, useProfile } from '@/sync/storage';
import { getDesktopPlatform } from '@/desktop/desktopWindowUtils';
import { useSessionListScope } from '@/hooks/useSessionListScope';
import type { SessionListSelection, SessionMachineGroup } from './sessionListScope';
import {
    getUnreadSessionIdsForSelection,
    hasUnreadInboxItems,
    hasUnreadScheduledTasks,
    markAllInboxReadWithFeedback,
    markAllScheduledTasksReadWithFeedback,
    markScopeReadWithFeedback,
} from '@/hooks/useMarkAllRead';
import { useOpenTerminal } from '@/hooks/useOpenTerminal';
import { WorkbenchPanelButtons } from './WorkbenchPanelButtons';
import { mergeMachineOrder } from '@/utils/machineOrder';

const stylesheet = StyleSheet.create((theme, runtime) => ({
    container: {
        flex: 1,
        flexDirection: 'row',
        borderStyle: 'solid',
        backgroundColor: theme.colors.groupped.background,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
    },
    // Inside the desktop's rounded panel only the edge toward the content stays.
    containerDesktop: {
        borderWidth: 0,
        borderRightWidth: StyleSheet.hairlineWidth,
    },
    listColumn: {
        flex: 1,
        minWidth: 0,
        ...(Platform.OS === 'web' ? ({ isolation: 'isolate', contain: 'layout style paint' } as any) : null),
    },
    railLogoCell: {
        width: MACHINE_RAIL_WIDTH,
        alignItems: 'center',
        justifyContent: 'center',
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 16,
        backgroundColor: theme.colors.groupped.background,
        position: 'relative',
    },
    titleContainerLeft: {
        flex: 1,
        minWidth: 0,
        flexDirection: 'column',
        alignItems: 'flex-start',
        justifyContent: 'center',
    },
    titleText: {
        maxWidth: '100%',
        fontSize: 17,
        fontWeight: '500',
        color: theme.colors.header.tint,
        whiteSpace: Platform.select({ web: 'nowrap', default: undefined }),
        ...Typography.default('semiBold'),
    },
    statusContainer: {
        flexDirection: 'row',
        alignItems: 'center',
        marginTop: -2,
    },
    statusDot: {
        marginRight: 4,
    },
    statusText: {
        flexShrink: 1,
        fontSize: 11,
        fontWeight: '500',
        lineHeight: 16,
        ...Typography.default(),
    },
    // Status colors
    statusConnected: {
        color: theme.colors.status.connected,
    },
    statusConnecting: {
        color: theme.colors.status.connecting,
    },
    statusDisconnected: {
        color: theme.colors.status.disconnected,
    },
    statusError: {
        color: theme.colors.status.error,
    },
    statusDefault: {
        color: theme.colors.status.default,
    },
}));

type SidebarViewProps = {
    sidebarWidth?: number;
};

// The machine rail down the sidebar's left edge, always shown in the sidebar layout.
const SidebarMachineRail = React.memo(({
    header,
    allMachinesIcon,
    topPadding,
}: {
    header?: React.ReactNode;
    allMachinesIcon?: React.ReactNode;
    topPadding?: number;
}) => {
    const scope = useSessionListScope();
    const scopeRef = React.useRef(scope);
    scopeRef.current = scope;
    const router = useRouter();
    const pathname = usePathname();
    const { openMachine: openMachineTerminal } = useOpenTerminal();
    const friendRequests = useFriendRequests();
    const inboxHasContent = useInboxHasContent();
    const dootaskProfile = useDootaskProfile();
    const profile = useProfile();
    const [hideIdleMachines, setHideIdleMachines] = useSettingMutable('hideIdleMachines');
    const [machineOrder, setMachineOrder] = useSettingMutable('machineOrder');
    // The saved order as reordering began, put back if it is cancelled.
    const orderBeforeReordering = React.useRef<string[] | null>(null);
    const machineOrderRef = React.useRef(machineOrder);
    machineOrderRef.current = machineOrder;
    const groups = useStableRailGroups(scope.groups);
    const scheduledTasksDot = useScheduledTasksDot();
    React.useEffect(() => {
        void sync.refreshScheduledTasks();
    }, []);
    const handleInbox = React.useCallback(() => router.navigate('/(app)/inbox'), [router]);
    const handleDootask = React.useCallback(() => router.navigate('/(app)/dootask'), [router]);
    const handleGithub = React.useCallback(() => router.navigate('/(app)/github'), [router]);
    const handleScheduledTasks = React.useCallback(() => router.navigate('/scheduled-tasks'), [router]);
    const handleSettings = React.useCallback(() => router.navigate('/settings'), [router]);
    const handleMachineDetails = React.useCallback((machineId: string) => router.navigate(`/machine/${machineId}`), [router]);
    const handleNewSession = React.useCallback((machineId: string) => router.push({ pathname: '/new', params: { machineId } }), [router]);
    const handleOpenTerminal = React.useCallback((machineId: string) => openMachineTerminal(machineId), [openMachineTerminal]);
    const hasUnreadInSelection = React.useCallback((selection: SessionListSelection) => {
        return getUnreadSessionIdsForSelection(scopeRef.current, selection).length > 0;
    }, []);
    const handleMarkScopeRead = React.useCallback((selection: SessionListSelection) => {
        markScopeReadWithFeedback(scopeRef.current, selection);
    }, []);
    const handleReorderMachines = React.useCallback((machineIds: string[]) => {
        setMachineOrder(mergeMachineOrder(machineOrderRef.current, machineIds));
    }, [setMachineOrder]);
    const handleReorderingChange = React.useCallback((change: 'start' | 'done' | 'cancel') => {
        const current = machineOrderRef.current;
        if (change === 'start') orderBeforeReordering.current = current;
        else if (change === 'cancel') {
            const before = orderBeforeReordering.current;
            if (before && (before.length !== current.length || before.some((id, i) => id !== current[i]))) {
                setMachineOrder(before);
            }
        }
        if (change !== 'start') orderBeforeReordering.current = null;
    }, [setMachineOrder]);
    return (
        <MachineRail
            groups={groups}
            selection={scope.selection}
            onSelect={scope.setSelection}
            hasShared={scope.hasShared}
            hasSharedByMe={scope.hasSharedByMe}
            sharedDot={scope.sharedDot}
            sharedByMeDot={scope.sharedByMeDot}
            sessionCount={scope.activeSessions.length}
            inboxActive={pathname.startsWith('/inbox')}
            inboxBadgeCount={friendRequests.length}
            inboxHasContent={inboxHasContent}
            onInbox={handleInbox}
            dootaskActive={pathname.startsWith('/dootask')}
            onDootask={dootaskProfile ? handleDootask : undefined}
            githubActive={pathname.startsWith('/github')}
            onGithub={profile.github ? handleGithub : undefined}
            scheduledTasksActive={pathname.startsWith('/scheduled-tasks')}
            scheduledTasksDot={scheduledTasksDot}
            onScheduledTasks={handleScheduledTasks}
            settingsActive={pathname.startsWith('/settings')}
            onSettings={handleSettings}
            onMachineDetails={handleMachineDetails}
            onNewSession={handleNewSession}
            onOpenTerminal={handleOpenTerminal}
            hasUnreadInSelection={hasUnreadInSelection}
            onMarkScopeRead={handleMarkScopeRead}
            hasUnreadInbox={hasUnreadInboxItems}
            onMarkInboxRead={markAllInboxReadWithFeedback}
            hasUnreadScheduledTasks={hasUnreadScheduledTasks}
            onMarkScheduledTasksRead={markAllScheduledTasksReadWithFeedback}
            hideIdleMachines={hideIdleMachines}
            onHideIdleMachinesChange={setHideIdleMachines}
            onReorderMachines={handleReorderMachines}
            onReorderingChange={handleReorderingChange}
            header={header}
            allMachinesIcon={allMachinesIcon}
            topPadding={topPadding}
        />
    );
});

/**
 * The rail shows each machine's name, presence, dot and session count, never the sessions
 * themselves — but every streamed message replaces a session, and with it the groups. The
 * previous groups are kept while nothing the rail shows has changed, so it doesn't re-render.
 */
function useStableRailGroups(groups: SessionMachineGroup[]): SessionMachineGroup[] {
    const previous = React.useRef(groups);
    const same = previous.current.length === groups.length && previous.current.every((group, i) => {
        const next = groups[i];
        return group.id === next.id
            && group.name === next.name
            && group.online === next.online
            && group.unknown === next.unknown
            && group.dot === next.dot
            && group.sessions.length === next.sessions.length;
    });
    if (!same) previous.current = groups;
    return previous.current;
}

export const SidebarView = React.memo((props: SidebarViewProps) => {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const safeArea = useSafeAreaInsets();
    const headerHeight = useHeaderHeight();
    const socketStatus = useSocketStatus();
    // The desktop shells draw the app title, status and workbench controls in their own title bar
    // (see DesktopWindowFrame), and frame the sidebar in a rounded panel below it.
    const isDesktop = getDesktopPlatform() !== null;
    // Compute connection status once per render (theme-reactive, no stale memoization)
    const connectionStatus = (() => {
        const { status } = socketStatus;
        switch (status) {
            case 'connected':
                return {
                    color: styles.statusConnected.color,
                    isPulsing: false,
                    text: t('status.connected'),
                    textColor: styles.statusConnected.color
                };
            case 'connecting':
                return {
                    color: styles.statusConnecting.color,
                    isPulsing: true,
                    text: t('status.connecting'),
                    textColor: styles.statusConnecting.color
                };
            case 'disconnected':
                return {
                    color: styles.statusDisconnected.color,
                    isPulsing: false,
                    text: t('status.disconnected'),
                    textColor: styles.statusDisconnected.color
                };
            case 'error':
                return {
                    color: styles.statusError.color,
                    isPulsing: false,
                    text: t('status.error'),
                    textColor: styles.statusError.color
                };
            default:
                return {
                    color: styles.statusDefault.color,
                    isPulsing: false,
                    text: '',
                    textColor: styles.statusDefault.color
                };
        }
    })();

    const { width: windowWidth, height: windowHeight } = useWindowDimensions();

    // iPad Stage Manager / Mac Catalyst draws window controls (traffic lights)
    // at the top-left, OUTSIDE of safeAreaInsets — system chrome that overlays
    // the app's content. Detect the most common cases via heuristic and reserve
    // ~60px so the logo/title clear them. (A real fix would need a native module
    // calling iOS 26's window control APIs.)
    const screenWidth = Dimensions.get('screen').width;
    const screenHeight = Dimensions.get('screen').height;
    const isWindowedIos = Platform.OS === 'ios' && (windowWidth < screenWidth - 1 || windowHeight < screenHeight - 1);
    const hasWindowControls = isWindowedIos || isRunningOnMac();

    // Where the system draws window controls over the top-left corner (iPad Stage Manager / Catalyst),
    // reserve a blank header cell so the top rail button clears them. Otherwise the browser web rail
    // places the app logo directly inside the top "All machines" button and aligns it with the header row.
    const railHeader = !isDesktop && hasWindowControls ? (
        <View style={[styles.railLogoCell, { height: headerHeight }]} />
    ) : undefined;
    const railAllMachinesIcon = !isDesktop ? (
        <Image
            source={theme.dark ? require('@/assets/images/logo-white.svg') : require('@/assets/images/logo-black.svg')}
            contentFit="contain"
            style={{ width: 18, height: 18 }}
        />
    ) : undefined;
    const railTopPadding = !isDesktop && !hasWindowControls
        ? Math.max(10, Math.round((headerHeight - MACHINE_RAIL_BUTTON_SIZE) / 2))
        : undefined;

    return (
        <View style={[styles.container, isDesktop && styles.containerDesktop, { paddingTop: safeArea.top }]}>
            <SidebarMachineRail
                header={railHeader}
                allMachinesIcon={railAllMachinesIcon}
                topPadding={railTopPadding}
            />
            <View style={styles.listColumn}>
                {!isDesktop && (
                    <View style={[styles.header, { height: headerHeight }]}>
                        <View style={styles.titleContainerLeft}>
                            <Text
                                style={styles.titleText}
                                numberOfLines={1}
                                ref={(el: any) => {
                                    if (Platform.OS === 'web' && el) {
                                        el.title = t('sidebar.sessionsTitle');
                                    }
                                }}
                            >
                                {t('sidebar.sessionsTitle')}
                            </Text>
                            {connectionStatus.text && (
                                <View style={styles.statusContainer}>
                                    <StatusDot
                                        color={connectionStatus.color}
                                        isPulsing={connectionStatus.isPulsing}
                                        size={6}
                                        style={styles.statusDot}
                                    />
                                    <Text numberOfLines={1} style={[styles.statusText, { color: connectionStatus.textColor }]}>
                                        {connectionStatus.text}
                                    </Text>
                                </View>
                            )}
                        </View>
                        <WorkbenchPanelButtons variant="sidebar" />
                    </View>
                )}
                <SidebarSearchRow />
                <MainView variant="sidebar" />
            </View>
        </View>
    );
});
