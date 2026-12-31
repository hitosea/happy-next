import { noteListScrolling } from '@/utils/listScrollActivity';
import React from 'react';
import { View, Pressable, FlatList, Platform, RefreshControl, NativeScrollEvent, NativeSyntheticEvent, Animated } from 'react-native';
import { Text } from '@/components/StyledText';
import { usePathname } from 'expo-router';
import { SessionListViewItem, storage, useSessionAppearanceLoaded, useSessionHasPendingScheduledTask, useSessionHasDraft, useSessionHasScheduled, useSessionPins, useSocketStatus } from '@/sync/storage';
import { isSubsessionBusy } from './subsessionTree';
import { isSessionNotificationsMuted } from 'happy-wire';
import { useCompactSessionView } from '@/hooks/useCompactSessionView';
import { Ionicons } from '@expo/vector-icons';
import { EditSquareIcon } from './EditSquareIcon';
import { getSessionName, useSessionStatus, getSessionAvatarId, hasUnreadCompletion } from '@/utils/sessionUtils';
import { getSessionProjectCollapseKey } from '@/hooks/useSessionProjectGroups';
import { getSessionJumpPriority, pickNextJumpSession, subscribeToSessionListJump } from './sessionListJump';
import { SessionProjectLabelsContext, useSessionProjectLabel, useSessionProjectLabels } from '@/hooks/useSessionProjectLabel';
import { ProjectLabelText } from './ProjectLabelText';
import { Avatar } from './Avatar';
import { ActiveSessionsGroup } from './ActiveSessionsGroup';
import { ActiveSessionsGroupCompact } from './ActiveSessionsGroupCompact';
import { DisconnectedSessionsHeader } from './DisconnectedSessionsHeader';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useSessionListScope, collectListSessions } from '@/hooks/useSessionListScope';
import {
    getCollapsedSessionsScopeDot,
    isSharingSelection,
    type SessionListSelection,
    type SessionMachineGroup,
    type SessionScopeDot as SessionScopeDotKind,
} from './sessionListScope';
import { SessionScopeDot } from './SessionScopeDot';
import { sortPinnedSessions, splitPinnedListItems, splitPinnedSessions } from './pinnedSessions';
import { useLocalSettingMutable } from '@/sync/storage';
import { useMachineNameMap } from '@/hooks/useMachineNameMap';
import { Typography } from '@/constants/Typography';
import { Session } from '@/sync/storageTypes';
import { StatusDot } from './StatusDot';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useIsTablet } from '@/utils/responsive';
import { requestReview } from '@/utils/requestReview';
import { layout } from './layout';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { t } from '@/text';
import { useRouter } from 'expo-router';
import { Item } from './Item';
import { ItemGroup } from './ItemGroup';
import { sessionLastViewedAt, sync } from '@/sync/sync';
import { SessionContextMenu } from './SessionContextMenu';
import { SessionForkSpinner } from './SessionForkSpinner';
import { useSessionForking } from '@/utils/sessionForkProgress';
import { SessionRowFlash, flashSessionRow } from './SessionRowFlash';
import { PressHighlight } from './PressHighlight';
import { getProjectHeader, getProjectHeaderFlashId, setSessionProjectLocator } from './sessionProjectLocate';
import { SessionMarkerBar } from './SessionColorMarker';
import { SessionsSearchField } from './SessionsSearchField';
import { ensureSessionListWebStyles, makeWebRowActivationProps, useWebTitleRef } from './sessionRowWebStyles';

const stylesheet = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
        flexDirection: 'row',
        justifyContent: 'center',
        alignItems: 'stretch',
        backgroundColor: theme.colors.groupped.background,
    },
    contentContainer: {
        flex: 1,
        maxWidth: layout.maxWidth,
    },
    headerSection: {
        backgroundColor: theme.colors.groupped.background,
        paddingHorizontal: 24,
        paddingTop: 20,
        paddingBottom: 8,
    },
    headerText: {
        fontSize: 14,
        fontWeight: '600',
        color: theme.colors.groupped.sectionTitle,
        letterSpacing: 0.1,
        ...Typography.default('semiBold'),
    },
    projectGroup: {
        paddingHorizontal: 16,
        paddingVertical: 10,
        backgroundColor: theme.colors.surface,
    },
    projectGroupTitle: {
        fontSize: 13,
        fontWeight: '600',
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    projectGroupSubtitle: {
        fontSize: 11,
        color: theme.colors.textSecondary,
        marginTop: 2,
        ...Typography.default(),
    },
    sessionItem: {
        height: 88,
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 16,
        backgroundColor: theme.colors.surface,
    },
    sessionItemCompact: {
        height: 56,
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 16,
        backgroundColor: theme.colors.surface,
    },
    sessionItemContainer: {
        marginHorizontal: 16,
        overflow: Platform.OS === 'web' ? undefined : 'hidden',
    },
    sessionItemFirst: {
        borderTopLeftRadius: 12,
        borderTopRightRadius: 12,
    },
    sessionItemLast: {
        borderBottomLeftRadius: 12,
        borderBottomRightRadius: 12,
    },
    sessionItemSingle: {
        borderRadius: 12,
    },
    sessionItemContainerFirst: {
        borderTopLeftRadius: 12,
        borderTopRightRadius: 12,
    },
    sessionItemContainerLast: {
        borderBottomLeftRadius: 12,
        borderBottomRightRadius: 12,
        marginBottom: 12,
    },
    sessionItemContainerSingle: {
        borderRadius: 12,
        marginBottom: 12,
    },
    sessionItemSelected: {
        backgroundColor: theme.colors.surfaceSelected,
    },
    sessionContent: {
        flex: 1,
        marginLeft: 16,
        justifyContent: 'center',
    },
    sessionTitleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        marginBottom: 2,
    },
    sessionTitle: {
        fontSize: 15,
        fontWeight: '500',
        flex: 1,
        ...Typography.default('semiBold'),
    },
    sessionTitleCompact: {
        fontSize: 15,
        flex: 1,
        ...Typography.default('regular'),
    },
    sessionTitleConnected: {
        color: theme.colors.text,
    },
    sessionTitleDisconnected: {
        color: theme.colors.textSecondary,
    },
    sessionSubtitle: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        marginBottom: 4,
        ...Typography.default(),
    },
    statusRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        minHeight: 20,
    },
    statusDotContainer: {
        alignItems: 'center',
        justifyContent: 'center',
        height: 16,
        marginTop: 2,
        marginRight: 4,
    },
    statusText: {
        fontSize: 12,
        fontWeight: '500',
        lineHeight: 16,
        ...Typography.default(),
    },
    taskStatusContainer: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
    },
    taskStatusText: {
        fontSize: 12,
        fontWeight: '500',
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    statusIndicatorsRight: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    avatarContainer: {
        position: 'relative',
        width: 48,
        height: 48,
    },
    // The marks on the avatar's lower corner, in a row so that the schedule icon and a spinner
    // for a copy in progress sit after the draft icon rather than on it.
    avatarBadges: {
        position: 'absolute',
        bottom: -2,
        right: -2,
        flexDirection: 'row',
        alignItems: 'center',
    },
    draftIconContainer: {
        width: 18,
        height: 18,
        alignItems: 'center',
        justifyContent: 'center',
    },
    // A compact row has no avatar, so the spinner closes the title line instead.
    titleForkSpinner: {
        marginLeft: 8,
    },
    draftIconOverlay: {
        color: theme.colors.textSecondary,
    },
    unreadDot: {
        width: 8,
        height: 8,
        borderRadius: 4,
        backgroundColor: '#007AFF',
        marginRight: 6,
    },
    sessionDivider: {
        height: StyleSheet.hairlineWidth,
        backgroundColor: theme.colors.divider,
        marginLeft: 80, // 16px paddingHorizontal + 48px avatar + 16px gap
    },
    emptyContainer: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 48,
    },
    emptyText: {
        fontSize: 16,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        ...Typography.default(),
    },
    emptyDescription: {
        marginTop: 8,
        fontSize: 13,
        lineHeight: 20,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        ...Typography.default(),
    },
    emptyAction: {
        marginTop: 20,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        paddingHorizontal: 18,
        height: 40,
        borderRadius: 20,
        backgroundColor: theme.colors.button.primary.background,
    },
    emptyActionText: {
        fontSize: 14,
        color: theme.colors.button.primary.tint,
        ...Typography.default('semiBold'),
    },
    // A full-width band per machine, stuck to the top while its sessions scroll under it.
    sectionDividerHeader: {
        width: '100%',
        flexDirection: 'row',
        alignItems: 'center',
        height: 34,
        paddingHorizontal: 16,
        backgroundColor: theme.colors.sessionList.machineBand,
    },
    sectionDividerName: {
        flexShrink: 1,
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default('medium'),
    },
    sectionDividerCount: {
        marginLeft: 6,
        fontSize: 12,
        color: theme.colors.textSecondary,
        opacity: 0.6,
        ...Typography.default(),
    },
    // Pushed to the far end, matching ProjectSectionHeader's right-edge chevron & collapsed dot.
    sectionDividerRight: {
        marginLeft: 'auto',
        flexDirection: 'row',
        alignItems: 'center',
        flexShrink: 0,
    },
    sectionDividerStatusDot: {
        marginLeft: 8,
        marginRight: 2,
        flexShrink: 0,
    },
    // Square so it turns on its own centre; the negative margin puts the glyph, not its box, on the band's padding.
    sectionDividerChevron: {
        marginRight: -4,
        width: 24,
        height: 24,
        alignItems: 'center',
        justifyContent: 'center',
    },
    machineOnlineDot: {
        width: 6,
        height: 6,
        borderRadius: 3,
        marginRight: 8,
    },
    // A machine's projects sit a little below its band, and the next band 24 below them: the
    // projects bring 16 of it themselves.
    machineSessions: {
        paddingTop: 12,
        paddingBottom: 8,
    },
    machineSessionsCollapsed: {
        height: 24,
    },
}));

type SessionTab = SessionListSelection;
type SessionRowRef = View | null;
type RegisterSessionRowRef = (sessionId: string, ref: SessionRowRef) => void;

// A section of the sidebar's "All machines" view: one per machine with sessions, then the shared sessions.
type SessionSection = {
    id: string;
    name: string;
    // Machines only; the shared sections have no online state.
    online?: boolean;
    sessions: Session[];
};

const SHARED_SECTION_ID = 'shared';
const SHARED_BY_ME_SECTION_ID = 'sharedByMe';

function machineSection(group: SessionMachineGroup): SessionSection {
    return {
        id: group.id,
        name: group.unknown ? t('sessionScope.unknownMachine') : group.name,
        online: group.unknown ? undefined : group.online,
        sessions: group.sessions,
    };
}

// The list's rows: the synced list items, plus the sections of the sidebar's "All machines" view.
type ListItem = (
    | SessionListViewItem
    | { type: 'machine-header'; section: SessionSection }
    // The section's sessions split ahead of rendering, so each block keeps a stable array.
    | { type: 'machine-sessions'; section: SessionSection; live: Session[]; disconnected: Session[] }
    | { type: 'shared-sessions'; sessions: Session[] }
    | { type: 'pinned-sessions'; sessions: Session[] }
    // Offline but not ended, under their own header: see isSessionDisconnected.
    | { type: 'disconnected-sessions'; sessions: Session[] }
) & { selected?: boolean };

// A machine's sessions split into the live ones and those its going offline cut off.
function splitDisconnected(sessions: Session[]): { live: Session[]; disconnected: Session[] } {
    const live: Session[] = [];
    const disconnected: Session[] = [];
    for (const session of sessions) (session.active ? live : disconnected).push(session);
    return { live, disconnected };
}

// A list block: the live sessions, then the disconnected ones under their header.
function sessionBlocks(sessions: Session[]): ListItem[] {
    const { live, disconnected } = splitDisconnected(sessions);
    const blocks: ListItem[] = [];
    if (live.length > 0) blocks.push({ type: 'active-sessions', sessions: live });
    if (disconnected.length > 0) blocks.push({ type: 'disconnected-sessions', sessions: disconnected });
    return blocks;
}

// The sessions a row lays out in foldable project groups; null for rows that list them plainly.
function projectGroupedSessions(item: ListItem): Session[] | null {
    switch (item.type) {
        case 'active-sessions':
        case 'shared-sessions':
        case 'disconnected-sessions':
            return item.sessions;
        case 'machine-sessions':
            return item.section.sessions;
        default:
            return null;
    }
}

// The sessions a row lists under the Disconnected header, whose projects fold on their own.
function disconnectedBlockSessions(item: ListItem): Session[] {
    if (item.type === 'disconnected-sessions') return item.sessions;
    if (item.type === 'machine-sessions') return item.disconnected;
    return [];
}

// The sessions a row lays out in project groups outside the Disconnected header.
function liveBlockSessions(item: ListItem): Session[] {
    if (item.type === 'active-sessions' || item.type === 'shared-sessions') return item.sessions;
    if (item.type === 'machine-sessions') return item.live;
    return [];
}

// The keys a project's group can fold under: by path and machine, or by path alone when it spans
// machines.
function projectCollapseKeys(path: string, machineId: string | undefined, disconnected: boolean): string[] {
    return [
        ...(machineId ? [getSessionProjectCollapseKey(path, machineId, disconnected)] : []),
        getSessionProjectCollapseKey(path, undefined, disconnected),
    ];
}

// Every session a row shows.
function listItemSessions(item: ListItem): Session[] {
    if (item.type === 'session') return [item.session];
    if (item.type === 'pinned-sessions') return item.sessions;
    return projectGroupedSessions(item) ?? [];
}

function getSessionIdFromPathname(pathname: string): string | null {
    if (!pathname.startsWith('/session/')) return null;
    return pathname.split('/')[2] || null;
}

function newSessionPath(machineId?: string): '/new' | `/new?${string}` {
    return machineId ? `/new?${new URLSearchParams({ machineId }).toString()}` : '/new';
}

type ViewportInsets = { top: number; bottom: number; height: number };

// Reports the iOS safe area of the list's viewport — the header and tab bar that the list's automatic
// content inset adjustment insets it by. A nested provider measures the safe area of its own native
// view, which fills the viewport, rather than the screen's.
const ViewportInsetsProbe = React.memo(({ onChange }: { onChange: (insets: ViewportInsets) => void }) => {
    const [height, setHeight] = React.useState(0);
    return (
        <View
            pointerEvents="none"
            style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}
            onLayout={event => setHeight(event.nativeEvent.layout.height)}
        >
            <SafeAreaProvider style={{ flex: 1 }}>
                <ViewportInsetsReporter height={height} onChange={onChange} />
            </SafeAreaProvider>
        </View>
    );
});

function ViewportInsetsReporter({ height, onChange }: { height: number; onChange: (insets: ViewportInsets) => void }) {
    const { top, bottom } = useSafeAreaInsets();
    React.useEffect(() => onChange({ top, bottom, height }), [top, bottom, height, onChange]);
    return null;
}

type RevealAlign = 'nearest' | 'roomy' | 'center';

// A row the list jumped to flashes once it holds still this long, or after the longest wait at most.
const FLASH_SETTLE_MS = 100;
const FLASH_MAX_WAIT_MS = 1500;
// How far from the edge a revealed row lands, as a share of the list's height.
const REVEAL_MARGIN_RATIO = 0.25;
// How soon after a press in the list a route change counts as opened from the list.
const LIST_PRESS_NAVIGATION_MS = 1500;
// How long a reveal waits for pins that have not arrived from the cloud.
const PINS_WAIT_MS = 3000;

// Where a session row sits in the window, for telling when a smooth scroll to it has finished.
function measureRowTop(row: View, callback: (top: number) => void) {
    if (Platform.OS === 'web' && typeof (row as any).getBoundingClientRect === 'function') {
        callback((row as any).getBoundingClientRect().top);
        return;
    }
    row.measureInWindow((_x, y) => callback(y));
}

// Pure CSS hover & collapse transitions for machine section headers on web: zero React hover
// re-renders, zero Pressable useHover overhead, and compositor-only opacity + transform.
let sectionHeaderStylesInjected = false;
function ensureSectionHeaderStyles() {
    if (sectionHeaderStylesInjected || Platform.OS !== 'web' || typeof document === 'undefined') return;
    sectionHeaderStylesInjected = true;
    const style = document.createElement('style');
    style.textContent = [
        '[data-sh="true"] { cursor: pointer; user-select: none; -webkit-user-select: none; }',
        '[data-sh-chevron="true"] { visibility: hidden; }',
        '[data-sh="true"]:hover [data-sh-chevron="true"] { visibility: visible; transform: rotate(90deg); }',
        '[data-sh="true"][data-sh-collapsed="true"] [data-sh-chevron="true"] { visibility: visible; transform: none; }',
    ].join('\n');
    document.head.appendChild(style);
}

type SessionSectionHeaderProps = {
    section: SessionSection;
    collapsed: boolean;
    statusDot?: SessionScopeDotKind;
    onToggle: (sectionId: string) => void;
};

// Header of one section in the sidebar's "All machines" view: a divider that stays pinned while its
// sessions scroll by, and folds the whole section when tapped. Its chevron, like a project header's
// on the desktop, shows under the pointer and while the section is folded.
const SessionSectionHeaderWeb = React.memo(({ section, collapsed, statusDot = 'none', onToggle }: SessionSectionHeaderProps) => {
    ensureSectionHeaderStyles();
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const sectionId = section.id;
    const nameTitleRef = useWebTitleRef(section.name);
    const handlePress = React.useCallback(() => onToggle(sectionId), [onToggle, sectionId]);

    return (
        <View
            style={styles.sectionDividerHeader}
            {...({
                dataSet: {
                    sh: 'true',
                    shCollapsed: collapsed ? 'true' : 'false',
                },
                onClick: handlePress,
                role: 'button',
                tabIndex: 0,
                'aria-expanded': !collapsed,
                onKeyDown: (event: any) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        handlePress();
                    }
                },
            } as any)}
        >
            {section.online !== undefined && (
                <View style={[styles.machineOnlineDot, { backgroundColor: section.online ? theme.colors.status.connected : theme.colors.textSecondary }]} />
            )}
            <Text
                style={styles.sectionDividerName}
                numberOfLines={1}
                selectable={false}
                ref={nameTitleRef}
            >
                {section.name}
            </Text>
            <Text style={styles.sectionDividerCount} selectable={false}>{section.sessions.length}</Text>
            <View style={styles.sectionDividerRight}>
                {collapsed && (
                    <SessionScopeDot dot={statusDot} size={7} style={styles.sectionDividerStatusDot} />
                )}
                <View style={styles.sectionDividerChevron} {...({ dataSet: { shChevron: 'true' } } as any)}>
                    <Ionicons name="chevron-forward" size={16} color={theme.colors.textSecondary} />
                </View>
            </View>
        </View>
    );
});

const SessionSectionHeaderNative = React.memo(({ section, collapsed, statusDot = 'none', onToggle }: SessionSectionHeaderProps) => {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const sectionId = section.id;
    const nameTitleRef = useWebTitleRef(section.name);
    const handlePress = React.useCallback(() => onToggle(sectionId), [onToggle, sectionId]);

    const expansion = React.useRef(new Animated.Value(collapsed ? 0 : 1)).current;
    React.useEffect(() => {
        Animated.timing(expansion, { toValue: collapsed ? 0 : 1, duration: 140, useNativeDriver: true }).start();
    }, [collapsed, expansion]);

    return (
        <Pressable
            style={styles.sectionDividerHeader}
            onPress={handlePress}
            accessibilityRole="button"
            accessibilityState={{ expanded: !collapsed }}
        >
            {section.online !== undefined && (
                <View style={[styles.machineOnlineDot, { backgroundColor: section.online ? theme.colors.status.connected : theme.colors.textSecondary }]} />
            )}
            <Text
                style={styles.sectionDividerName}
                numberOfLines={1}
                selectable={false}
            >
                {section.name}
            </Text>
            <Text style={styles.sectionDividerCount} selectable={false}>{section.sessions.length}</Text>
            <View style={styles.sectionDividerRight}>
                {collapsed && (
                    <SessionScopeDot dot={statusDot} size={7} style={styles.sectionDividerStatusDot} />
                )}
                <Animated.View
                    style={[
                        styles.sectionDividerChevron,
                        {
                            transform: [{
                                rotate: expansion.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '90deg'] }),
                            }],
                        },
                    ]}
                >
                    <Ionicons name="chevron-forward" size={16} color={theme.colors.textSecondary} />
                </Animated.View>
            </View>
        </Pressable>
    );
});

const SessionSectionHeader = Platform.OS === 'web'
    ? SessionSectionHeaderWeb
    : SessionSectionHeaderNative;

export function SessionsList() {
    const styles = stylesheet;
    const safeArea = useSafeAreaInsets();
    const scope = useSessionListScope();
    const {
        data,
        sharedData,
        sharedByMeData,
        groups,
        subsessionTree,
        switchable,
        selection: activeTab,
        setSelection: setActiveTab,
        activeSessions: allActiveSessions,
        disconnectedSessions,
        sharedSessions,
        sharedByMeSessions,
    } = scope;
    const machineNames = useMachineNameMap();
    const pins = useSessionPins();
    // Pins arrive from the cloud after the sessions, and the pinned section they add on top moves
    // every row: a reveal waits for them — or a few seconds, if they cannot be had.
    const pinsLoaded = useSessionAppearanceLoaded();
    const [pinsWaitOver, setPinsWaitOver] = React.useState(false);
    React.useEffect(() => {
        if (pinsLoaded) return;
        const timer = setTimeout(() => setPinsWaitOver(true), PINS_WAIT_MS);
        return () => clearTimeout(timer);
    }, [pinsLoaded]);
    const listOrderSettled = pinsLoaded || pinsWaitOver;
    const socketStatus = useSocketStatus();
    // machineId -> name cache, so machine labels survive a restart before machines sync.
    const [machineNameCache, setMachineNameCache] = useLocalSettingMutable('machineNameCache');
    const [pendingSessionNavigationId, setPendingSessionNavigationId] = React.useState<string | null>(null);

    // Machines that can be picked on their own; the unknown-machine group only shows under "All".
    const machineGroups = React.useMemo(() => groups.filter(group => !group.unknown), [groups]);

    // Persist live machine names so they survive app restarts (machines sync lazily).
    React.useEffect(() => {
        let changed = false;
        const next = { ...machineNameCache };
        for (const [id, name] of machineNames) {
            if (next[id] !== name) {
                next[id] = name;
                changed = true;
            }
        }
        if (changed) setMachineNameCache(next);
    }, [machineNames, machineNameCache, setMachineNameCache]);
    const pathname = usePathname();
    const selectedSessionId = React.useMemo(() => getSessionIdFromPathname(pathname), [pathname]);
    const previousSelectedSessionIdRef = React.useRef<string | null>(null);
    React.useEffect(() => {
        if (previousSelectedSessionIdRef.current === selectedSessionId) return;
        previousSelectedSessionIdRef.current = selectedSessionId;
        setPendingSessionNavigationId(selectedSessionId);
    }, [selectedSessionId]);
    const isTablet = useIsTablet();
    // The sidebar (tablet / desktop / wide web) switches machines from the rail at its left edge
    // (see SidebarView); there "All machines" lists every machine with sessions as its own section.
    const groupByMachine = isTablet && switchable && activeTab === 'all';
    // The phone's "All machines" view mixes the machines' projects, so each card names its machine.
    const projectsByMachine = !isTablet && switchable && activeTab === 'all';
    const compactSessionView = useCompactSessionView();
    const router = useRouter();
    const { theme } = useUnistyles();
    const [refreshing, setRefreshing] = React.useState(false);
    const [viewportInsets, setViewportInsets] = React.useState<ViewportInsets | null>(null);
    const handleRefresh = React.useCallback(async () => {
        setRefreshing(true);
        try {
            await sync.refreshSessionsWithReconcile();
        } finally {
            setRefreshing(false);
        }
    }, []);

    // The active sessions shared with me, a section of the "All machines" view.
    const sharedSection = React.useMemo<SessionSection | null>(() => {
        const sharedActive = sharedSessions.filter(session => session.active);
        return sharedActive.length > 0
            ? { id: SHARED_SECTION_ID, name: t('session.sharing.sharedWithMeSessions'), sessions: sharedActive }
            : null;
    }, [sharedSessions]);

    // The "All machines" view's sections: each machine, then the active sessions shared with me and by me.
    const sections = React.useMemo<SessionSection[]>(() => {
        if (!groupByMachine) return [];
        const result = groups.filter(group => group.sessions.length > 0).map(machineSection);
        if (sharedSection) result.push(sharedSection);
        const sharedByMeActive = sharedByMeSessions.filter(session => session.active);
        if (sharedByMeActive.length > 0) {
            result.push({ id: SHARED_BY_ME_SECTION_ID, name: t('session.sharing.sharedByMeSessions'), sessions: sharedByMeActive });
        }
        return result;
    }, [groupByMachine, groups, sharedSection, sharedByMeSessions]);

    const selectedGroup = React.useMemo(
        () => machineGroups.find(group => group.id === activeTab),
        [machineGroups, activeTab],
    );

    const excludeNestedSubsessions = React.useCallback(
        (sessions: Session[]) => sessions.filter((s) => !subsessionTree.nestedIds.has(s.id)),
        [subsessionTree.nestedIds],
    );

    // Every view leads with the pinned sessions it lists, taken out of the projects, machines or
    // dates below them. The sharing views list offline sessions too, so theirs pin as well.
    const tabData = React.useMemo<ListItem[] | null>(() => {
        if (isSharingSelection(activeTab)) {
            const sharingData = activeTab === 'shared' ? sharedData : sharedByMeData;
            if (!sharingData) return sharingData;
            const { pinned, rest } = splitPinnedListItems(sharingData, pins);
            return pinned.length > 0 ? [{ type: 'pinned-sessions', sessions: pinned }, ...rest] : rest;
        }
        const pinned: Session[] = [];
        const unpinned = (sessions: Session[]) => {
            const rootsOnly = excludeNestedSubsessions(sessions);
            const split = splitPinnedSessions(rootsOnly, pins);
            pinned.push(...split.pinned);
            return split.rest;
        };
        // A session I share sits in both its machine's section and the shared-by-me one, yet pins once.
        const withPinned = (items: ListItem[]): ListItem[] => pinned.length > 0
            ? [{ type: 'pinned-sessions', sessions: sortPinnedSessions([...new Map(pinned.map(s => [s.id, s])).values()], pins) }, ...items]
            : items;
        if (activeTab !== 'all') {
            if (!selectedGroup) return data;
            return withPinned(sessionBlocks(unpinned(selectedGroup.sessions)));
        }
        if (!data) return data;
        if (!groupByMachine) {
            // Without the sidebar there are no machine sections, only sessions by project: the ones
            // shared with me are grouped the same way, after my own projects, in place of their list.
            const sharedAt = data.findIndex(item => item.type === 'header' && item.title === 'Shared with me');
            const items: ListItem[] = [];
            for (const item of sharedAt < 0 ? data : data.slice(0, sharedAt)) {
                if (item.type !== 'active-sessions') {
                    items.push(item);
                    continue;
                }
                const rest = unpinned(item.sessions);
                if (rest.length > 0) items.push({ type: 'active-sessions', sessions: rest });
            }
            const disconnected = unpinned(disconnectedSessions);
            if (disconnected.length > 0) items.push({ type: 'disconnected-sessions', sessions: disconnected });
            if (sharedAt >= 0 && sharedSection) {
                const rest = unpinned(sharedSection.sessions);
                if (rest.length > 0) items.push({ type: 'shared-sessions', sessions: rest });
            } else if (sharedAt >= 0) {
                items.push(...data.slice(sharedAt));
            }
            return withPinned(items);
        }
        // A section whose sessions are all pinned has nothing left to list, so it goes like an idle machine.
        return withPinned(sections.flatMap<ListItem>(original => {
            const section = { ...original, sessions: unpinned(original.sessions) };
            return section.sessions.length > 0 ? [
                { type: 'machine-header', section },
                { type: 'machine-sessions', section, ...splitDisconnected(section.sessions) },
            ] : [];
        }));
    }, [activeTab, sharedData, sharedByMeData, data, selectedGroup, groupByMachine, sections, sharedSection, disconnectedSessions, pins, excludeNestedSubsessions]);
    const tabSessions = React.useMemo(() => (tabData ?? []).flatMap(listItemSessions), [tabData]);
    const projectLabel = useSessionProjectLabels(tabSessions);

    // Disconnected sessions are listed on their machine too, so a jump to one goes there as well.
    // Nested subsessions are rendered inside their top-level visible root ancestor's tree, so
    // machine tab routing follows that root's machine rather than the subsession's own machineId.
    const pendingActiveSession = React.useMemo(
        () => {
            if (!pendingSessionNavigationId) return undefined;
            const isPending = (session: Session) => session.id === pendingSessionNavigationId;
            return allActiveSessions.find(isPending) ?? disconnectedSessions.find(isPending);
        },
        [allActiveSessions, disconnectedSessions, pendingSessionNavigationId],
    );
    const pendingSessionRoot = React.useMemo(
        () => pendingActiveSession
            ? (subsessionTree.rootBySessionId.get(pendingActiveSession.id) ?? pendingActiveSession)
            : undefined,
        [pendingActiveSession, subsessionTree.rootBySessionId],
    );
    const pendingSessionTargetTab = React.useMemo<SessionTab | null>(() => {
        if (!pendingSessionNavigationId) return null;
        if (pendingSessionRoot) {
            const machineId = pendingSessionRoot.metadata?.machineId;
            if (switchable && machineId && machineGroups.some(group => group.id === machineId)) {
                return machineId;
            }
            return 'all';
        }
        if (sharedSessions.some(session => session.id === pendingSessionNavigationId)) return 'shared';
        if (sharedByMeSessions.some(session => session.id === pendingSessionNavigationId)) return 'sharedByMe';
        if (collectListSessions(data).some(session => session.id === pendingSessionNavigationId)) return 'all';
        return null;
    }, [pendingSessionNavigationId, pendingSessionRoot, switchable, machineGroups, sharedSessions, sharedByMeSessions, data]);
    const activeTabContainsPendingSession = React.useMemo(() => {
        if (!pendingSessionNavigationId) return false;
        if (activeTab === 'all') return collectListSessions(data).some(session => session.id === pendingSessionNavigationId)
            || disconnectedSessions.some(session => session.id === pendingSessionNavigationId);
        if (activeTab === 'shared') return sharedSessions.some(session => session.id === pendingSessionNavigationId);
        if (activeTab === 'sharedByMe') return sharedByMeSessions.some(session => session.id === pendingSessionNavigationId);
        return selectedGroup?.sessions.some(session =>
            session.id === pendingSessionNavigationId || (!!pendingSessionRoot && session.id === pendingSessionRoot.id)
        ) ?? false;
    }, [pendingSessionNavigationId, pendingSessionRoot, activeTab, data, disconnectedSessions, sharedSessions, sharedByMeSessions, selectedGroup]);

    const selectable = isTablet;
    const dataWithSelected = React.useMemo(() => {
        if (!selectable) return tabData;
        return tabData?.map(item => ({
            ...item,
            selected: selectedSessionId === (item.type === 'session' ? item.session.id : null)
        }));
    }, [selectable, tabData, selectedSessionId]);
    // The machine dividers of the "All machines" view stay pinned while their sessions scroll by.
    const stickyHeaderIndices = React.useMemo(() => {
        if (!groupByMachine || !dataWithSelected) return undefined;
        return dataWithSelected.flatMap((item, index) => item.type === 'machine-header' ? [index] : []);
    }, [groupByMachine, dataWithSelected]);

    const listRef = React.useRef<FlatList<ListItem> | null>(null);
    const webScrollerRef = React.useRef<HTMLDivElement | null>(null);
    const listViewportRef = React.useRef<View | null>(null);
    const sessionRowRefs = React.useRef(new Map<string, View>());
    const scrollOffsetRef = React.useRef(0);
    // What scrolling has to respect: on iOS the header and tab bar overlap the viewport (the
    // automatic content inset), so the visible part excludes them and the top sits at -inset.top.
    const viewportInsetsRef = React.useRef<ViewportInsets | null>(null);
    viewportInsetsRef.current = viewportInsets;
    const contentHeightRef = React.useRef(0);
    const viewportHeightRef = React.useRef(0);
    const getVisibleInsets = React.useCallback(() => {
        const insets = Platform.OS === 'ios' ? viewportInsetsRef.current : null;
        return { top: insets?.top ?? 0, bottom: insets?.bottom ?? 0 };
    }, []);
    const clampScrollOffset = React.useCallback((offset: number) => {
        const { top, bottom } = getVisibleInsets();
        const max = Math.max(-top, contentHeightRef.current + bottom - viewportHeightRef.current);
        return Math.min(Math.max(offset, -top), max);
    }, [getVisibleInsets]);
    // The iOS phone list leads with a search field; the sidebar has its own, and elsewhere the phone
    // header has a search button beside its "+".
    const showsSearchRow = !isTablet && Platform.OS === 'ios';
    // The first row starts 16 down where machines head their sessions with bands — under the sidebar's
    // search field, whose own 8 below it makes 24 — and 12 down in any other list, the phone's "All
    // machines" included. The iOS phone's search field heads the
    // list itself, so padding here would push it down from the header too; it spaces the rows itself.
    const listTopPadding = showsSearchRow ? 0 : (groupByMachine ? 16 : 12);
    const scrollListToTop = React.useCallback(() => {
        if (Platform.OS === 'web') {
            webScrollerRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
            return;
        }
        listRef.current?.scrollToOffset({ offset: -getVisibleInsets().top, animated: true });
    }, [getVisibleInsets]);
    const revealFrameRef = React.useRef<number | null>(null);
    const lastListPressAtRef = React.useRef(0);
    const markListPress = React.useCallback(() => { lastListPressAtRef.current = Date.now(); }, []);
    const registerSessionRowRef = React.useCallback<RegisterSessionRowRef>((sessionId, ref) => {
        if (ref) sessionRowRefs.current.set(sessionId, ref);
        else sessionRowRefs.current.delete(sessionId);
    }, []);
    // 'nearest' scrolls just enough to bring the row into view; 'roomy' brings it a quarter of the
    // view in from the edge it was beyond, rather than flush against it; 'center' puts it mid-view.
    const revealRow = React.useCallback((row: View, align: RevealAlign = 'nearest'): boolean => {
        if (Platform.OS === 'web' && typeof (row as any).scrollIntoView === 'function') {
            const viewportHeight = (listViewportRef.current as unknown as HTMLElement | null)?.clientHeight ?? viewportHeightRef.current;
            const margin = align === 'roomy'
                ? Math.max(8, Math.round(viewportHeight * REVEAL_MARGIN_RATIO))
                : 8;
            (row as any).style.scrollMargin = align === 'roomy' ? `${margin}px 0` : '';
            (row as any).scrollIntoView({ behavior: 'smooth', block: align === 'center' ? 'center' : 'nearest' });
            return true;
        }

        const margin = align === 'roomy'
            ? Math.max(8, Math.round(viewportHeightRef.current * REVEAL_MARGIN_RATIO))
            : 8;

        const viewport = listViewportRef.current;
        if (!viewport) return false;
        row.measureInWindow((_rowX, rowY, _rowWidth, rowHeight) => {
            viewport.measureInWindow((_viewportX, viewportY, _viewportWidth, viewportHeight) => {
                const insets = getVisibleInsets();
                const visibleTop = viewportY + insets.top + margin;
                const visibleBottom = viewportY + viewportHeight - insets.bottom - margin;
                const rowBottom = rowY + rowHeight;
                let delta = 0;
                if (align === 'center') delta = (rowY + rowBottom) / 2 - (visibleTop + visibleBottom) / 2;
                else if (rowY < visibleTop) delta = rowY - visibleTop;
                else if (rowBottom > visibleBottom) delta = rowBottom - visibleBottom;
                if (Math.abs(delta) >= 1) {
                    listRef.current?.scrollToOffset({
                        offset: clampScrollOffset(scrollOffsetRef.current + delta),
                        animated: true,
                    });
                }
            });
        });
        return true;
    }, [getVisibleInsets, clampScrollOffset]);
    const revealSessionRow = React.useCallback((sessionId: string, align: RevealAlign = 'nearest'): boolean => {
        const row = sessionRowRefs.current.get(sessionId);
        return !!row && revealRow(row, align);
    }, [revealRow]);
    // Flashes a row once the smooth scroll to it is over (see SessionRowFlash): when it has held
    // still for a moment, so a far row is not done flashing before it comes into view.
    const flashFrameRef = React.useRef<number | null>(null);
    const flashTokenRef = React.useRef(0);
    const flashRowWhenSettled = React.useCallback((getRow: () => View | null | undefined, flashId: string) => {
        if (flashFrameRef.current !== null) cancelAnimationFrame(flashFrameRef.current);
        const token = ++flashTokenRef.current;
        const startedAt = Date.now();
        let lastTop: number | null = null;
        let stillSince = startedAt;
        const check = () => {
            flashFrameRef.current = null;
            const row = getRow();
            if (!row) return;
            measureRowTop(row, top => {
                if (token !== flashTokenRef.current) return;
                const now = Date.now();
                if (lastTop === null || Math.abs(top - lastTop) >= 1) {
                    lastTop = top;
                    stillSince = now;
                }
                if (now - stillSince >= FLASH_SETTLE_MS || now - startedAt >= FLASH_MAX_WAIT_MS) {
                    flashSessionRow(flashId);
                    return;
                }
                flashFrameRef.current = requestAnimationFrame(check);
            });
        };
        flashFrameRef.current = requestAnimationFrame(check);
    }, []);
    // With `flash`, the row flashes once it is in place.
    const scheduleRevealSelectedSession = React.useCallback((sessionId: string, align: RevealAlign = 'nearest', flash = false) => {
        const anchorSessionId = subsessionTree.rootBySessionId.get(sessionId)?.id ?? sessionId;
        const reveal = () => {
            const revealed = revealSessionRow(sessionId, align);
            if (revealed && flash) flashRowWhenSettled(() => sessionRowRefs.current.get(sessionId), sessionId);
            return revealed;
        };
        const retryReveal = (remainingAttempts: number) => {
            if (reveal() || remainingAttempts <= 0) return;
            revealFrameRef.current = requestAnimationFrame(() => {
                revealFrameRef.current = null;
                retryReveal(remainingAttempts - 1);
            });
        };
        if (revealFrameRef.current !== null) cancelAnimationFrame(revealFrameRef.current);
        revealFrameRef.current = requestAnimationFrame(() => {
            revealFrameRef.current = null;
            if (reveal()) return;

            const topLevelIndex = dataWithSelected?.findIndex(item =>
                listItemSessions(item).some(session => session.id === sessionId || session.id === anchorSessionId)
            ) ?? -1;
            if (topLevelIndex < 0) return;

            listRef.current?.scrollToIndex({ index: topLevelIndex, animated: false, viewPosition: 0.5 });
            revealFrameRef.current = requestAnimationFrame(() => {
                revealFrameRef.current = null;
                retryReveal(3);
            });
        });
    }, [dataWithSelected, revealSessionRow, flashRowWhenSettled, subsessionTree.rootBySessionId]);

    // The folded machine sections of the "All machines" view. Their sessions stay in the list's
    // data, so jumping and locating still find them, and unfold the section on the way.
    const [collapsedMachineSections, setCollapsedMachineSections] = useLocalSettingMutable('collapsedSessionMachineSections');
    const toggleMachineSection = React.useCallback((sectionId: string) => {
        const next = { ...collapsedMachineSections };
        if (next[sectionId]) delete next[sectionId];
        else next[sectionId] = true;
        setCollapsedMachineSections(next);
    }, [collapsedMachineSections, setCollapsedMachineSections]);
    const unfoldMachineSectionOf = React.useCallback((sessionId: string) => {
        const anchorSessionId = subsessionTree.rootBySessionId.get(sessionId)?.id ?? sessionId;
        const section = (tabData ?? []).find(item => item.type === 'machine-sessions'
            && item.section.sessions.some(session => session.id === sessionId || session.id === anchorSessionId));
        if (section?.type !== 'machine-sessions') return false;
        if (collapsedMachineSections[section.section.id]) {
            const next = { ...collapsedMachineSections };
            delete next[section.section.id];
            setCollapsedMachineSections(next);
        }
        return true;
    }, [tabData, collapsedMachineSections, setCollapsedMachineSections, subsessionTree.rootBySessionId]);
    // Opening a session unfolds its section, as it does its project group.
    const lastUnfoldedSessionIdRef = React.useRef<string | null>(null);
    React.useEffect(() => {
        if (!selectedSessionId || lastUnfoldedSessionIdRef.current === selectedSessionId) return;
        // Not listed yet (or not in a section): try again once the list has it.
        if (unfoldMachineSectionOf(selectedSessionId)) lastUnfoldedSessionIdRef.current = selectedSessionId;
    }, [selectedSessionId, unfoldMachineSectionOf]);

    // Double-tapping the sessions tab reveals the next session that wants a look (see
    // sessionListJump), unfolding its project group first if needed; with none, back to the top.
    const [collapsedProjectGroups, setCollapsedProjectGroups] = useLocalSettingMutable('collapsedSessionProjectGroups');
    const lastJumpedSessionIdRef = React.useRef<string | null>(null);
    React.useEffect(() => subscribeToSessionListJump(() => {
        const state = storage.getState();
        const candidates: { id: string; priority: number }[] = [];
        for (const session of tabSessions) {
            const childSubsessions = subsessionTree.childrenByParentId.get(session.id) ?? [];
            const priority = getSessionJumpPriority(session, {
                unread: hasUnreadCompletion(session),
                delegating: childSubsessions.some(isSubsessionBusy),
                hasDraft: !!state.drafts[session.id],
            });
            if (priority !== null) candidates.push({ id: session.id, priority });
        }
        const nextId = pickNextJumpSession(candidates, lastJumpedSessionIdRef.current);
        lastJumpedSessionIdRef.current = nextId;
        if (!nextId) {
            scrollListToTop();
            return;
        }
        // Sessions in the grouped blocks sit in foldable project groups; plain rows do not.
        const inProjectGroup = (tabData ?? []).some(item =>
            projectGroupedSessions(item)?.some(session => session.id === nextId));
        // Its group folds by path and machine, or by path alone when it spans machines: unfold either.
        const metadata = tabSessions.find(session => session.id === nextId)?.metadata;
        const disconnected = (tabData ?? []).some(item =>
            disconnectedBlockSessions(item).some(session => session.id === nextId));
        const collapseKeys = projectCollapseKeys(metadata?.path || '', metadata?.machineId, disconnected)
            .filter(key => collapsedProjectGroups[key]);
        if (inProjectGroup && collapseKeys.length > 0) {
            const next = { ...collapsedProjectGroups };
            for (const key of collapseKeys) delete next[key];
            setCollapsedProjectGroups(next);
        }
        unfoldMachineSectionOf(nextId);
        scheduleRevealSelectedSession(nextId, 'center', true);
    }), [tabSessions, tabData, collapsedProjectGroups, setCollapsedProjectGroups, unfoldMachineSectionOf, scheduleRevealSelectedSession, scrollListToTop]);

    // A pinned session's hover card can show where it would sit in the list: its project's group,
    // on the same machine, among the sessions left unpinned below. It flashes once found.
    // The sharing views list by date, with no project to find.
    const findPinnedSessionProject = React.useCallback((sessionId: string) => {
        if (pins[sessionId] === undefined || isSharingSelection(activeTab)) return null;
        const metadata = tabSessions.find(session => session.id === sessionId)?.metadata;
        if (!metadata?.path) return null;
        const sameProject = (session: Session) => session.metadata?.path === metadata.path
            && session.metadata?.machineId === metadata.machineId;
        // A project can sit in both the live and the disconnected block: prefer the one the pinned
        // session itself would be in.
        const pinnedDisconnected = tabSessions.find(session => session.id === sessionId)?.active === false;
        for (const disconnected of [pinnedDisconnected, !pinnedDisconnected]) {
            const blockSessions = disconnected ? disconnectedBlockSessions : liveBlockSessions;
            const index = (tabData ?? []).findIndex(item => blockSessions(item).some(sameProject));
            if (index >= 0) return { index, collapseKeys: projectCollapseKeys(metadata.path, metadata.machineId, disconnected) };
        }
        return null;
    }, [pins, activeTab, tabSessions, tabData]);
    const locatePinnedSessionProject = React.useCallback((sessionId: string) => {
        const target = findPinnedSessionProject(sessionId);
        if (!target) return;
        unfoldMachineSectionOf(sessionId);
        const reveal = () => {
            const key = target.collapseKeys.find(collapseKey => getProjectHeader(collapseKey));
            const header = key && getProjectHeader(key);
            if (!key || !header || !revealRow(header, 'center')) return false;
            flashRowWhenSettled(() => getProjectHeader(key), getProjectHeaderFlashId(key));
            return true;
        };
        if (revealFrameRef.current !== null) cancelAnimationFrame(revealFrameRef.current);
        revealFrameRef.current = requestAnimationFrame(() => {
            revealFrameRef.current = null;
            if (reveal()) return;
            // Too far down to be rendered yet: bring its block in first.
            listRef.current?.scrollToIndex({ index: target.index, animated: false, viewPosition: 0.5 });
            revealFrameRef.current = requestAnimationFrame(() => {
                revealFrameRef.current = null;
                reveal();
            });
        });
    }, [findPinnedSessionProject, unfoldMachineSectionOf, revealRow, flashRowWhenSettled]);
    React.useEffect(() => {
        setSessionProjectLocator({
            canLocate: sessionId => findPinnedSessionProject(sessionId) !== null,
            locate: locatePinnedSessionProject,
        });
        return () => setSessionProjectLocator(null);
    }, [findPinnedSessionProject, locatePinnedSessionProject]);

    // A manual switch on the rail or the phone switcher, to anywhere but where the pending session
    // lives, takes precedence over revealing it.
    const previousActiveTabRef = React.useRef(activeTab);
    React.useEffect(() => {
        if (previousActiveTabRef.current === activeTab) return;
        previousActiveTabRef.current = activeTab;
        if (pendingSessionNavigationId && activeTab !== pendingSessionTargetTab) setPendingSessionNavigationId(null);
    }, [activeTab, pendingSessionNavigationId, pendingSessionTargetTab]);

    // Process each route-driven session change once. Realtime list updates must not
    // repeatedly reveal the same session after the user has manually scrolled away.
    React.useEffect(() => {
        if (!pendingSessionNavigationId || !pendingSessionTargetTab || !listOrderSettled) return;
        if (!activeTabContainsPendingSession) {
            if (activeTab !== pendingSessionTargetTab) setActiveTab(pendingSessionTargetTab);
            return;
        }
        // A session opened from the list only needs to stay in view; one the route brought up on
        // its own (a reload, a link) gets room around it.
        const openedFromList = Date.now() - lastListPressAtRef.current < LIST_PRESS_NAVIGATION_MS;
        scheduleRevealSelectedSession(pendingSessionNavigationId, openedFromList ? 'nearest' : 'roomy');
        setPendingSessionNavigationId(null);
    }, [pendingSessionNavigationId, pendingSessionTargetTab, listOrderSettled, activeTabContainsPendingSession, activeTab, setActiveTab, scheduleRevealSelectedSession]);

    React.useEffect(() => () => {
        if (revealFrameRef.current !== null) cancelAnimationFrame(revealFrameRef.current);
        if (flashFrameRef.current !== null) cancelAnimationFrame(flashFrameRef.current);
        flashTokenRef.current++;
    }, []);

    // Request review
    React.useEffect(() => {
        if (data && data.length > 0) {
            requestReview();
        }
    }, [data && data.length > 0]);

    const keyExtractor = React.useCallback((item: ListItem, index: number) => {
        switch (item.type) {
            case 'header': return `header-${item.title}-${index}`;
            case 'active-sessions': return 'active-sessions';
            case 'shared-sessions': return 'shared-sessions';
            case 'pinned-sessions': return 'pinned-sessions';
            case 'disconnected-sessions': return 'disconnected-sessions';
            case 'project-group': return `project-group-${item.machine.id}-${item.displayPath}-${index}`;
            case 'session': return `session-${item.session.id}`;
            case 'machine-header': return `machine-header-${item.section.id}`;
            case 'machine-sessions': return `machine-sessions-${item.section.id}`;
        }
    }, []);

    const renderItem = React.useCallback(({ item, index }: { item: ListItem, index: number }) => {
        const ActiveComponent = compactSessionView ? ActiveSessionsGroupCompact : ActiveSessionsGroup;
        const selectedId = isTablet && selectedSessionId ? selectedSessionId : undefined;
        // byMachine follows the live block beside it: set in the merged list only, as a machine
        // section holds one machine already.
        const disconnectedBlock = (sessions: Session[], byMachine?: boolean) => (
            <>
                <DisconnectedSessionsHeader sessions={sessions} />
                <ActiveComponent
                    sessions={sessions}
                    selectedSessionId={selectedId}
                    registerSessionRowRef={registerSessionRowRef}
                    byMachine={byMachine}
                    disconnected
                    subsessionChildrenByParentId={subsessionTree.childrenByParentId}
                />
            </>
        );
        switch (item.type) {
            case 'header':
                return (
                    <View style={styles.headerSection}>
                        <Text style={styles.headerText}>
                            {item.title}
                        </Text>
                    </View>
                );

            case 'active-sessions':
                return (
                    <ActiveComponent
                        sessions={item.sessions}
                        selectedSessionId={selectedId}
                        registerSessionRowRef={registerSessionRowRef}
                        byMachine={projectsByMachine}
                        subsessionChildrenByParentId={subsessionTree.childrenByParentId}
                    />
                );

            case 'shared-sessions':
                return (
                    <ActiveComponent
                        sessions={item.sessions}
                        selectedSessionId={selectedId}
                        registerSessionRowRef={registerSessionRowRef}
                        shared
                    />
                );

            case 'pinned-sessions':
                return (
                    <ActiveComponent
                        sessions={item.sessions}
                        selectedSessionId={selectedId}
                        registerSessionRowRef={registerSessionRowRef}
                        pinned
                        subsessionChildrenByParentId={subsessionTree.childrenByParentId}
                    />
                );

            case 'machine-header': {
                const collapsed = !!collapsedMachineSections[item.section.id];
                const statusDot = collapsed
                    ? getCollapsedSessionsScopeDot(
                        item.section.sessions,
                        subsessionTree.childrenByParentId,
                        (id) => sessionLastViewedAt.get(id) ?? 0,
                    )
                    : 'none';
                return (
                    <SessionSectionHeader
                        section={item.section}
                        collapsed={collapsed}
                        statusDot={statusDot}
                        onToggle={toggleMachineSection}
                    />
                );
            }

            case 'machine-sessions':
                if (collapsedMachineSections[item.section.id]) return <View style={styles.machineSessionsCollapsed} />;
                return (
                    <View
                        style={styles.machineSessions}
                        {...(Platform.OS === 'web' ? ({ dataSet: { srStatic: 'true' } } as any) : null)}
                    >
                        {item.live.length > 0 && (
                            <ActiveComponent
                                sessions={item.live}
                                selectedSessionId={selectedId}
                                registerSessionRowRef={registerSessionRowRef}
                                subsessionChildrenByParentId={subsessionTree.childrenByParentId}
                            />
                        )}
                        {item.disconnected.length > 0 && disconnectedBlock(item.disconnected)}
                    </View>
                );

            case 'disconnected-sessions':
                return <View>{disconnectedBlock(item.sessions, projectsByMachine)}</View>;

            case 'project-group':
                return (
                    <View style={styles.projectGroup}>
                        <Text style={styles.projectGroupTitle}>
                            {item.displayPath}
                        </Text>
                        <Text style={styles.projectGroupSubtitle}>
                            {item.machine.metadata?.displayName || item.machine.metadata?.host || item.machine.id}
                        </Text>
                    </View>
                );

            case 'session':
                // Determine card styling based on position within date group
                const prevItem = index > 0 && dataWithSelected ? dataWithSelected[index - 1] : null;
                const nextItem = index < (dataWithSelected?.length || 0) - 1 && dataWithSelected ? dataWithSelected[index + 1] : null;

                const isFirst = prevItem?.type === 'header';
                const isLast = nextItem?.type === 'header' || nextItem == null || nextItem?.type === 'active-sessions';
                const isSingle = isFirst && isLast;

                return (
                    <SessionItem
                        session={item.session}
                        selected={item.selected}
                        isFirst={isFirst}
                        isLast={isLast}
                        isSingle={isSingle}
                        registerSessionRowRef={registerSessionRowRef}
                    />
                );
        }
    }, [isTablet, selectedSessionId, dataWithSelected, compactSessionView, registerSessionRowRef, collapsedMachineSections, toggleMachineSection, projectsByMachine, subsessionTree.childrenByParentId]);

    const isDisconnected = socketStatus.status === 'disconnected' || socketStatus.status === 'error';
    const canStartAnywhere = !isDisconnected && scope.hasOnlineMachine;
    const EmptyComponent = React.useCallback(() => {
        const machine = selectedGroup;
        const canStart = !isDisconnected && (machine ? machine.online : canStartAnywhere);
        const title = machine ? t('sessionScope.machineNoSessions') : t('components.emptySessions.noActiveSessions');
        const description = machine
            ? (machine.online ? t('sessionScope.machineNoSessionsHint', { name: machine.name }) : t('sessionScope.offlineText'))
            : canStart ? t('components.emptySessions.startOnConnectedMachines') : null;
        return (
            <View style={styles.emptyContainer}>
                <Ionicons name="chatbubbles-outline" size={48} color={theme.colors.textSecondary} style={{ marginBottom: 12, opacity: 0.5 }} />
                <Text style={styles.emptyText}>{title}</Text>
                {description && <Text style={styles.emptyDescription}>{description}</Text>}
                {canStart && !isSharingSelection(activeTab) && (
                    <Pressable
                        onPress={() => router.push(newSessionPath(machine?.id))}
                        style={({ pressed }) => [styles.emptyAction, pressed && { opacity: 0.85 }]}
                        accessibilityRole="button"
                    >
                        <Ionicons name="add" size={16} color={theme.colors.button.primary.tint} />
                        <Text style={styles.emptyActionText}>{t('sessionScope.newSession')}</Text>
                    </Pressable>
                )}
            </View>
        );
    }, [theme.colors.textSecondary, theme.colors.button.primary.tint, selectedGroup, isDisconnected, canStartAnywhere, activeTab, router]);

    const isEmpty = dataWithSelected?.length === 0;
    // The empty state fills exactly the visible part of the viewport, so it centers itself and the
    // list cannot scroll, yet still bounces for pull-to-refresh. On iOS the visible part excludes the
    // header and tab bar insets the system adds around the content; elsewhere there are none.
    const emptyContentStyle = Platform.OS === 'ios' && viewportInsets && viewportInsets.height > 0
        ? { height: viewportInsets.height - viewportInsets.top - viewportInsets.bottom, paddingBottom: 0 }
        : { flexGrow: 1, paddingBottom: safeArea.bottom };

    // On web, isolate the FlatList scroller into its own GPU compositing & containment root and
    // toggle `data-sessions-scrolling="true"` imperatively during active scroll so Safari does
    // not repaint row hovers or promote/demote header transition layers mid-scroll.
    React.useEffect(() => {
        if (Platform.OS !== 'web') return;
        ensureSessionListWebStyles({
            dark: theme.dark,
            rowHover: theme.colors.sessionList.rowHover,
            surfaceSelected: theme.colors.surfaceSelected,
        });
    }, [theme.dark, theme.colors.sessionList.rowHover, theme.colors.surfaceSelected]);

    const hasData = !!data;
    React.useEffect(() => {
        if (Platform.OS !== 'web' || !hasData) return;
        const scroller = webScrollerRef.current;
        if (!scroller) return;
        const SCROLL_IDLE_MS = 260;
        let idleTimer: ReturnType<typeof setTimeout> | null = null;
        let isScrolling = false;
        let lastEventAt = 0;
        const scheduleSettleCheck = (delay: number) => {
            idleTimer = setTimeout(() => {
                idleTimer = null;
                const remaining = SCROLL_IDLE_MS - (Date.now() - lastEventAt);
                if (remaining > 16) {
                    scheduleSettleCheck(remaining);
                    return;
                }
                isScrolling = false;
                scroller.removeAttribute('data-sessions-scrolling');
            }, delay);
        };
        const markScrolling = () => {
            noteListScrolling();
            lastEventAt = Date.now();
            if (!isScrolling) {
                isScrolling = true;
                scroller.setAttribute('data-sessions-scrolling', 'true');
            }
            if (idleTimer === null) {
                scheduleSettleCheck(SCROLL_IDLE_MS);
            }
        };
        scroller.addEventListener('wheel', markScrolling, { passive: true });
        scroller.addEventListener('scroll', markScrolling, { passive: true });
        return () => {
            scroller.removeEventListener('wheel', markScrolling);
            scroller.removeEventListener('scroll', markScrolling);
            if (idleTimer !== null) clearTimeout(idleTimer);
            scroller.removeAttribute('data-sessions-scrolling');
        };
    }, [activeTab, hasData]);

    // Early return if no data yet
    if (!data) {
        return (
            <View style={styles.container} />
        );
    }

    return (
        <View style={styles.container}>
            <View
                ref={listViewportRef}
                style={styles.contentContainer}
                onTouchStart={markListPress}
                {...(Platform.OS === 'web' ? { onPointerDown: markListPress } as any : null)}
            >
                {Platform.OS === 'ios' && <ViewportInsetsProbe onChange={setViewportInsets} />}
                <SessionProjectLabelsContext.Provider value={projectLabel}>
                    {Platform.OS === 'web' ? (
                        // On web, bypass react-native-web's FlatList/VirtualizedList/ScrollViewBase:
                        // `dataWithSelected` only holds a handful of top-level blocks so FlatList
                        // never virtualized individual rows, yet VirtualizedList unconditionally
                        // attached bound scroll listeners, ResizeObservers, and nested CellRenderer
                        // `position: relative; z-index: 0` RenderLayers that choked WebKit scroll.
                        <div
                            key={activeTab}
                            ref={webScrollerRef}
                            data-sessions-scroller="true"
                            style={{
                                flex: 1,
                                minHeight: 0,
                                overflowY: 'auto',
                                overflowX: 'hidden',
                                display: 'flex',
                                flexDirection: 'column',
                            }}
                        >
                            <div
                                style={{
                                    display: 'flex',
                                    flexDirection: 'column',
                                    paddingTop: listTopPadding,
                                    paddingBottom: safeArea.bottom + 128,
                                    maxWidth: layout.maxWidth,
                                    width: '100%',
                                    ...(isEmpty ? { flexGrow: 1 } : null),
                                }}
                            >
                                {isEmpty ? (
                                    <EmptyComponent />
                                ) : (
                                    (dataWithSelected ?? []).map((item, index) => {
                                        const key = keyExtractor(item, index);
                                        const element = renderItem({ item, index });
                                        if (groupByMachine && item.type === 'machine-header') {
                                            return (
                                                <div key={key} data-sr-sticky="true" style={{ display: 'flex', flexDirection: 'column', width: '100%' }}>
                                                    {element}
                                                </div>
                                            );
                                        }
                                        return <React.Fragment key={key}>{element}</React.Fragment>;
                                    })
                                )}
                            </div>
                        </div>
                    ) : (
                        <FlatList
                            // A different machine or sharing view starts from its top. Remounting rather than
                            // scrolling to offset 0: on iOS the top of the list sits at minus the header inset
                            // the system adds, so offset 0 would leave it scrolled under the header.
                            key={activeTab}
                            ref={listRef}
                            contentInsetAdjustmentBehavior={Platform.OS === 'ios' ? 'automatic' : undefined}
                            // iOS clamps programmatic scrolls to -contentInset.top, which leaves out the
                            // automatic inset: the top (-inset.top) would end up under the header. The
                            // offsets are bounded by clampScrollOffset instead.
                            scrollToOverflowEnabled
                            data={dataWithSelected}
                            renderItem={renderItem}
                            keyExtractor={keyExtractor}
                            stickyHeaderIndices={stickyHeaderIndices}
                            contentContainerStyle={[
                                { paddingTop: listTopPadding, paddingBottom: safeArea.bottom + 128, maxWidth: layout.maxWidth },
                                isEmpty && emptyContentStyle,
                            ]}
                            ListHeaderComponent={showsSearchRow ? <SessionsSearchField /> : undefined}
                            ListEmptyComponent={EmptyComponent}
                            // Not on iOS: a row the system's context menu lifts and flies back is taken
                            // out as clipped, and stays blank for a second or two after the menu closes.
                            removeClippedSubviews={Platform.OS !== 'ios'}
                            onLayout={event => {
                                viewportHeightRef.current = event.nativeEvent.layout.height;
                            }}
                            onContentSizeChange={(_width, height) => {
                                contentHeightRef.current = height;
                            }}
                            onScroll={(event: NativeSyntheticEvent<NativeScrollEvent>) => {
                                scrollOffsetRef.current = event.nativeEvent.contentOffset.y;
                            }}
                            scrollEventThrottle={Platform.OS === 'ios' ? 16 : 64}
                            onScrollToIndexFailed={({ index, averageItemLength }) => {
                                listRef.current?.scrollToOffset({
                                    offset: Math.max(0, index * averageItemLength),
                                    animated: false,
                                });
                            }}
                            refreshControl={
                                <RefreshControl
                                    refreshing={refreshing}
                                    onRefresh={handleRefresh}
                                    tintColor={theme.colors.textSecondary}
                                />
                            }
                        />
                    )}
                </SessionProjectLabelsContext.Provider>
            </View>
        </View>
    );
}

// Sub-component that handles session message logic
const SessionItem = React.memo(({ session, selected, isFirst, isLast, isSingle, registerSessionRowRef }: {
    session: Session;
    selected?: boolean;
    isFirst?: boolean;
    isLast?: boolean;
    isSingle?: boolean;
    registerSessionRowRef?: RegisterSessionRowRef;
}) => {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const sessionStatus = useSessionStatus(session);
    const hasDraft = useSessionHasDraft(session.id);
    const hasScheduled = useSessionHasScheduled(session.id);
    const hasPendingScheduledTask = useSessionHasPendingScheduledTask(session.id);
    const isSubsession = Boolean(session.parentSessionId || session.metadata?.subsession?.parentSessionId);
    const showMutedIndicator = !isSubsession && isSessionNotificationsMuted(session);
    const forking = useSessionForking(session.id);
    const sessionName = getSessionName(session);
    const titleRef = useWebTitleRef(sessionName);
    const sessionSubtitle = useSessionProjectLabel(session);
    const compactSessionView = useCompactSessionView();
    const navigateToSession = useNavigateToSession();
    const handlePress = React.useCallback(() => {
        navigateToSession(session.id);
    }, [navigateToSession, session.id]);
    const webRowActivation = React.useMemo(
        () => Platform.OS === 'web' ? makeWebRowActivationProps(handlePress) : null,
        [handlePress],
    );
    const setRowRef = React.useCallback((ref: View | null) => {
        registerSessionRowRef?.(session.id, ref);
    }, [registerSessionRowRef, session.id]);

    const avatarId = React.useMemo(() => {
        return getSessionAvatarId(session);
    }, [session]);

    // The row's corners where it ends a group. The container that clips it rounds at the same
    // radii, so the context-menu ring has to be rounded to match or it gets notched.
    const rowShape = isSingle ? styles.sessionItemSingle :
        isFirst ? styles.sessionItemFirst :
            isLast ? styles.sessionItemLast : {};

    const itemInnerContent = (
        <>
            <SessionRowFlash sessionId={session.id} style={rowShape} />
            {/* The session's colour marker, down the leading edge — out of flow, so an
                unmarked row costs nothing and nothing shifts. See SessionMarkerBar. */}
            <SessionMarkerBar sessionId={session.id} />
            {!compactSessionView && (
                <View
                    style={styles.avatarContainer}
                    {...((hasDraft || showMutedIndicator || hasPendingScheduledTask || hasScheduled || forking)
                        ? ({ dataSet: { srRel: 'true' } } as any)
                        : null)}
                >
                    <Avatar id={avatarId} size={48} monochrome={!sessionStatus.isConnected} flavor={session.metadata?.flavor || 'claude'} sessionIcon={session.metadata?.sessionIcon} />
                    {(hasDraft || showMutedIndicator || hasPendingScheduledTask || hasScheduled || forking) && (
                        <View style={styles.avatarBadges} {...({ dataSet: { srAbs: 'true' } } as any)}>
                            {hasDraft && (
                                <View style={styles.draftIconContainer}>
                                    <EditSquareIcon
                                        size={12}
                                        color={styles.draftIconOverlay.color}
                                    />
                                </View>
                            )}
                            {showMutedIndicator && (
                                <View style={styles.draftIconContainer}>
                                    <Ionicons
                                        name="notifications-off-outline"
                                        size={12}
                                        style={styles.draftIconOverlay}
                                    />
                                </View>
                            )}
                            {hasPendingScheduledTask && (
                                <View style={styles.draftIconContainer}>
                                    <Ionicons
                                        name="alarm-outline"
                                        size={12}
                                        style={styles.draftIconOverlay}
                                    />
                                </View>
                            )}
                            {hasScheduled && (
                                <View style={styles.draftIconContainer}>
                                    <Ionicons
                                        name="time-outline"
                                        size={12}
                                        style={styles.draftIconOverlay}
                                    />
                                </View>
                            )}
                            {forking && <SessionForkSpinner size={12} style={{ margin: 3 }} />}
                        </View>
                    )}
                </View>
            )}
            <View style={[styles.sessionContent, compactSessionView && { marginLeft: 0 }]}>
                {/* Title line */}
                <View style={styles.sessionTitleRow}>
                    {sessionStatus.hasUnreadCompletion && (
                        <View style={styles.unreadDot} />
                    )}
                    <Text style={[
                        compactSessionView ? styles.sessionTitleCompact : styles.sessionTitle,
                        sessionStatus.isConnected ? styles.sessionTitleConnected : styles.sessionTitleDisconnected
                    ]} numberOfLines={1} ref={Platform.OS === 'web' ? titleRef : undefined}>
                        {sessionName}
                    </Text>
                    {compactSessionView && showMutedIndicator && (
                        <Ionicons
                            name="notifications-off-outline"
                            size={13}
                            color={theme.colors.textSecondary}
                            style={styles.titleForkSpinner}
                        />
                    )}
                    {compactSessionView && hasPendingScheduledTask && (
                        <Ionicons
                            name="alarm-outline"
                            size={14}
                            color={theme.colors.textSecondary}
                            style={styles.titleForkSpinner}
                        />
                    )}
                    {compactSessionView && forking && (
                        <SessionForkSpinner size={14} style={styles.titleForkSpinner} />
                    )}
                </View>

                {!compactSessionView && (
                    <>
                        {/* Subtitle line */}
                        <ProjectLabelText label={sessionSubtitle} style={styles.sessionSubtitle} />

                        {/* Status line with dot */}
                        <View style={styles.statusRow}>
                            <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                                <View style={styles.statusDotContainer}>
                                    <StatusDot color={sessionStatus.statusDotColor} isPulsing={sessionStatus.isPulsing} />
                                </View>
                                <Text style={[
                                    styles.statusText,
                                    { color: sessionStatus.statusColor }
                                ]}>
                                    {sessionStatus.statusText}
                                </Text>
                            </View>

                            {(session.ownerProfile || session.isShared) && (
                                <View style={styles.statusIndicatorsRight}>
                                    {/* Shared status indicator */}
                                    {session.ownerProfile ? (
                                        <Avatar id={session.ownerProfile.id} size={20} imageUrl={session.ownerProfile.avatar ?? undefined} />
                                    ) : session.isShared ? (
                                        <View style={styles.taskStatusContainer}>
                                            <Ionicons
                                                name="share-social-outline"
                                                size={15}
                                                color={styles.taskStatusText.color}
                                            />
                                        </View>
                                    ) : null}
                                </View>
                            )}
                        </View>
                    </>
                )}
            </View>
        </>
    );

    const itemContent = (
        <SessionContextMenu session={session} highlightShape={rowShape}>
            {Platform.OS === 'web' ? (
                <View
                    {...(webRowActivation as any)}
                    {...({
                        dataSet: {
                            sr: 'item',
                            ...(selected ? { srSelected: 'true' } : null),
                        },
                    } as any)}
                    style={[
                        compactSessionView ? styles.sessionItemCompact : styles.sessionItem,
                        selected && styles.sessionItemSelected,
                        rowShape,
                    ]}
                >
                    {itemInnerContent}
                </View>
            ) : (
                <Pressable
                    style={({ pressed }: any) => [
                        compactSessionView ? styles.sessionItemCompact : styles.sessionItem,
                        selected && styles.sessionItemSelected,
                        rowShape,
                    ]}
                    android_ripple={Platform.OS === 'android' ? { color: theme.colors.surfaceRipple, borderless: false, foreground: true } : undefined}
                    onPress={handlePress}
                >
                    {({ pressed }) => (
                        <>
                            {pressed && Platform.OS === 'ios' && <PressHighlight style={rowShape} />}
                            {itemInnerContent}
                        </>
                    )}
                </Pressable>
            )}
        </SessionContextMenu>
    );

    const containerStyles = [
        styles.sessionItemContainer,
        isSingle ? styles.sessionItemContainerSingle :
            isFirst ? styles.sessionItemContainerFirst :
                isLast ? styles.sessionItemContainerLast : {}
    ];

    const showDivider = !isLast && !isSingle;
    const dividerStyle = compactSessionView
        ? [styles.sessionDivider, { marginLeft: 16 }]
        : styles.sessionDivider;

    return (
        <View ref={setRowRef} style={containerStyles}>
            {itemContent}
            {showDivider && <View style={dividerStyle} />}
        </View>
    );
});
