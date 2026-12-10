import React from 'react';
import { View, Pressable, Platform, Animated } from 'react-native';
import { Text } from '@/components/StyledText';
import { router, useRouter } from 'expo-router';
import { Session } from '@/sync/storageTypes';
import { Ionicons } from '@expo/vector-icons';
import { getSessionName, useSessionStatus, getSessionAvatarId } from '@/utils/sessionUtils';
import { Avatar } from './Avatar';
import { Typography } from '@/constants/Typography';
import { StatusDot } from './StatusDot';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useOrchestratorRunningTaskCount, useSessionHasBoundScheduledTask, useSessionHasDraft, useSessionHasScheduled, useSessionMarkerColor } from '@/sync/storage';
import { t } from '@/text';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { ProjectGitStatus } from './ProjectGitStatus';
import { SessionContextMenu } from './SessionContextMenu';
import { SessionForkSpinner } from './SessionForkSpinner';
import { useSessionForking } from '@/utils/sessionForkProgress';
import { SessionRowFlash } from './SessionRowFlash';
import { PressHighlight } from './PressHighlight';
import { getProjectHeaderFlashId, registerProjectHeader } from './sessionProjectLocate';
import { ProjectLabelText } from './ProjectLabelText';
import { SESSION_MARKER_COLOR_VALUES, SESSION_SELECTION_BAR_GRAY, sessionMarkerTint } from './SessionColorMarker';
import { SessionProjectGroup, useCollapsedSessionProjectGroups, useSessionProjectGroups } from '@/hooks/useSessionProjectGroups';
import { getPrimaryWatchForSession, useBotStore } from '@/sync/bots/botStore';
import { SessionBotBadge } from './bots/BotVisuals';

// The list sits flat on the background: no cards, just headers and rows. A row is inset from the
// list's edges and rounded, so its hover and selection read as a pill.
const ROW_INSET = 8;
const ROW_RADIUS = 6;
const SESSION_ROW_HEIGHT = 42;
// The colour marker is a short pill, centred on the row: a tag, not a selection.
const MARKER_HEIGHT = 20;
const MARKER_INSET = (SESSION_ROW_HEIGHT - MARKER_HEIGHT) / 2;

// Tree-guide compact alignment: the 24px rail column sits at `left: 16` (exact same horizontal
// frame as the 24px project header icon and 24px dot slot) using flex `alignItems: 'center'`
// so the 1pt rail shares the exact centering geometry of the dot slot.
const PROJECT_HEADER_INSET = 16;
const PROJECT_AVATAR_SIZE = 24;
const TREE_RAIL_WIDTH = 1;

const stylesheet = StyleSheet.create((theme) => ({
    // Projects stand 16 apart; the first one starts where its group does.
    projectSection: {
        marginBottom: 16,
    },
    pinnedSection: {
        marginBottom: 16,
    },
    // The pinned group's title, laid out like a project's header.
    sectionHeader: {
        height: 44,
        paddingHorizontal: PROJECT_HEADER_INSET,
        marginBottom: 2,
        flexDirection: 'row',
        alignItems: 'center',
    },
    projectHeader: {
        height: 44,
        paddingHorizontal: PROJECT_HEADER_INSET,
        marginBottom: 2,
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
    },
    sectionHeaderRight: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'flex-end',
        gap: 8,
        maxWidth: '52%',
    },
    // Square and centred like the + beside it, so the turn pivots on the icon itself.
    sectionHeaderChevronRight: {
        width: 24,
        height: 24,
        alignItems: 'center',
        justifyContent: 'center',
    },
    sectionHeaderLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        flex: 1,
        marginRight: 8,
    },
    sectionHeaderAvatar: {
        marginRight: 8,
    },
    // As wide as the avatar it stands in for.
    sectionHeaderSharedIcon: {
        width: PROJECT_AVATAR_SIZE,
        height: PROJECT_AVATAR_SIZE,
        alignItems: 'center',
        justifyContent: 'center',
    },
    // The project's name in the text colour; its path follows in the section-title grey.
    projectHeaderName: {
        ...Typography.default('medium'),
        color: theme.colors.sessionList.text,
        fontSize: 16,
        lineHeight: 22,
        flexShrink: 1,
    },
    projectHeaderDetail: {
        ...Typography.default(),
        color: theme.colors.sessionList.projectDetail,
        fontSize: 13,
        opacity: 1,
    },
    sectionHeaderPath: {
        ...Typography.default('regular'),
        color: theme.colors.groupped.sectionTitle,
        fontSize: Platform.select({ ios: 13, default: 14 }),
        lineHeight: Platform.select({ ios: 18, default: 20 }),
        letterSpacing: Platform.select({ ios: -0.08, default: 0.1 }),
        fontWeight: Platform.select({ ios: 'normal', default: '500' }),
        flexShrink: 1,
    },
    sectionHeaderMachine: {
        ...Typography.default('regular'),
        color: theme.colors.groupped.sectionTitle,
        fontSize: Platform.select({ ios: 12, default: 13 }),
        lineHeight: Platform.select({ ios: 16, default: 18 }),
        letterSpacing: Platform.select({ ios: -0.08, default: 0.1 }),
        fontWeight: Platform.select({ ios: 'normal', default: '500' }),
        maxWidth: 140,
        textAlign: 'right',
    },
    newSessionHeaderButton: {
        width: 24,
        height: 24,
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 6,
    },
    sectionHeaderActionSlot: {
        position: 'relative',
        minWidth: 24,
        minHeight: 24,
        alignItems: 'flex-end',
        justifyContent: 'center',
    },
    // The + fades in over the git status, right-aligned in the slot.
    sectionHeaderNewSessionLayer: {
        position: 'absolute',
        right: 0,
        top: 0,
        bottom: 0,
        justifyContent: 'center',
    },
    // Opens from nothing so an expanded project's git status keeps the right edge. The negative
    // margin takes back the row's gap, which would otherwise stand where the hidden chevron is.
    sectionHeaderChevronReveal: {
        height: 24,
        marginLeft: -8,
        overflow: 'hidden',
        alignItems: 'flex-end',
    },
    // Puts the chevron's glyph, not its box, on the header's padding.
    sectionHeaderChevronEdge: {
        marginRight: -4,
    },
    // Full width, so the selection's bar can stand at the list's edge beside the inset row.
    sessionRowOuter: {
        position: 'relative',
    },
    // Per-row tree rail container matching the exact 24px column at x = 16..40 (`alignItems: 'center'`),
    // pausing symmetrically at y = 14..28 around the dot center (y = 21) so no line cuts through the dot.
    treeRailColumn: {
        position: 'absolute',
        left: PROJECT_HEADER_INSET,
        width: PROJECT_AVATAR_SIZE,
        top: 0,
        bottom: 0,
        alignItems: 'center',
    },
    treeRailTop: {
        position: 'absolute',
        top: 0,
        height: 14,
        width: TREE_RAIL_WIDTH,
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.13)' : 'rgba(15, 23, 42, 0.13)',
    },
    treeRailBottom: {
        position: 'absolute',
        top: 28,
        bottom: 0,
        width: TREE_RAIL_WIDTH,
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.13)' : 'rgba(15, 23, 42, 0.13)',
    },
    sessionRowFrame: {
        marginHorizontal: ROW_INSET,
        marginBottom: 2,
    },
    rowShape: {
        borderRadius: ROW_RADIUS,
    },
    sessionRow: {
        height: SESSION_ROW_HEIGHT,
        flexDirection: 'row',
        alignItems: 'center',
        borderRadius: ROW_RADIUS,
        overflow: 'hidden',
        paddingRight: PROJECT_HEADER_INSET - ROW_INSET,
        paddingLeft: PROJECT_HEADER_INSET - ROW_INSET,
    },
    // Exact 24px slot centered on `TREE_GUIDE_X` (x = 28) + 8px gap -> title starts at x = 48,
    // strictly left-aligned with the project directory title above.
    compactDotSlot: {
        width: PROJECT_AVATAR_SIZE,
        height: PROJECT_AVATAR_SIZE,
        marginRight: 8,
        alignItems: 'center',
        justifyContent: 'center',
    },
    compactIdleDot: {
        width: 6,
        height: 6,
        borderRadius: 3,
    },
    // Not under a project header (the pinned group): the title starts where a header's would.
    sessionRowUnindented: {
        paddingLeft: PROJECT_HEADER_INSET - ROW_INSET,
    },
    sessionRowHovered: {
        backgroundColor: theme.colors.sessionList.rowHover,
    },
    sessionRowSelected: {
        backgroundColor: theme.colors.surfaceSelected,
    },
    sessionRowBotLinked: {
        backgroundColor: theme.dark ? 'rgba(59, 130, 246, 0.14)' : 'rgba(37, 99, 235, 0.075)',
    },
    // The selected row's bar, at the list's own edge rather than the row's: in the row's colour, or
    // grey when it has none. The row's bottom margin is under the wrapper too, hence the 2.
    selectionBar: {
        position: 'absolute',
        left: 0,
        top: MARKER_INSET,
        bottom: MARKER_INSET + 2,
        width: 3,
        borderRadius: 1.5,
    },
    sessionContent: {
        flex: 1,
        justifyContent: 'center',
    },
    sessionTitleRow: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    sessionTitle: {
        fontSize: 16,
        flex: 1,
        ...Typography.default('regular'),
    },
    sessionTitleConnected: {
        color: theme.colors.sessionList.text,
    },
    sessionTitleDisconnected: {
        color: theme.colors.textSecondary,
    },
    // Finished while you were away: the one right-hand mark that is not a session state.
    unreadDot: {
        width: 8,
        height: 8,
        borderRadius: 4,
        backgroundColor: '#007AFF',
    },
    // Gap between the title and the right-hand status mark.
    statusMark: {
        marginLeft: 8,
    },
    // Delegated tasks still running under this session. Sits beside the status mark rather than
    // competing for its slot: it is a fact about the session, not one of its states.
    taskMark: {
        flexDirection: 'row',
        alignItems: 'center',
        marginLeft: 8,
    },
    taskMarkIcon: {
        lineHeight: 14,
    },
    taskMarkText: {
        fontSize: 11,
        lineHeight: 14,
        marginLeft: 2,
        color: theme.colors.textSecondary,
        ...Typography.default('semiBold'),
    },
}));

interface ActiveSessionsGroupProps {
    sessions: Session[];
    selectedSessionId?: string;
    registerSessionRowRef?: (sessionId: string, ref: View | null) => void;
    // Sessions shared with me: their projects are marked as such rather than by a session's avatar.
    shared?: boolean;
    // The pinned sessions: one group, in the order given.
    pinned?: boolean;
    // The phone's "All machines" view: a project on each machine is a group of its own, naming it.
    byMachine?: boolean;
    // Sessions cut off by their machine: their projects fold apart from the same live ones.
    disconnected?: boolean;
}

function PinnedSessionsHeader() {
    const styles = stylesheet;
    return (
        <View style={styles.sectionHeader}>
            <View style={styles.sectionHeaderLeft}>
                <Text style={styles.sectionHeaderPath} numberOfLines={1}>{t('sessionScope.pinnedSessions')}</Text>
            </View>
        </View>
    );
}

function ProjectSectionHeader({
    projectGroup,
    collapsed,
    onToggle,
    onNewSession,
    avatar,
    rightContent,
}: {
    projectGroup: SessionProjectGroup;
    collapsed: boolean;
    onToggle: () => void;
    onNewSession?: () => void;
    avatar: React.ReactNode;
    rightContent: React.ReactNode;
}) {
    const styles = stylesheet;
    const [hovered, setHovered] = React.useState(false);
    const hoverHandlers = Platform.OS === 'web' ? {
        onPointerEnter: () => setHovered(true),
        onPointerLeave: () => setHovered(false),
    } : {};
    const expansion = React.useRef(new Animated.Value(collapsed ? 0 : 1)).current;
    React.useEffect(() => {
        Animated.timing(expansion, {
            toValue: collapsed ? 0 : 1,
            duration: 140,
            useNativeDriver: true,
        }).start();
    }, [collapsed, expansion]);
    // The chevron sits on the right, after the git status. In the app it always shows. On the
    // desktop it shows under the pointer, opening out beside the + that fades in over the git
    // status, and while the project is collapsed, so it still reads as collapsed.
    const isWeb = Platform.OS === 'web';
    const hover = React.useRef(new Animated.Value(0)).current;
    const chevronReveal = React.useRef(new Animated.Value(collapsed ? 1 : 0)).current;
    React.useEffect(() => {
        if (!isWeb) return;
        // Width can't run on the native driver, so neither value does.
        Animated.parallel([
            Animated.timing(hover, { toValue: hovered ? 1 : 0, duration: 150, useNativeDriver: false }),
            Animated.timing(chevronReveal, { toValue: hovered || collapsed ? 1 : 0, duration: 150, useNativeDriver: false }),
        ]).start();
    }, [isWeb, hovered, collapsed, hover, chevronReveal]);
    const chevron = (
        <Animated.View
            style={[
                styles.sectionHeaderChevronRight,
                {
                    transform: [{
                        rotate: expansion.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '90deg'] }),
                    }],
                },
            ]}
        >
            <Ionicons name="chevron-forward" size={16} color={styles.sectionHeaderPath.color} />
        </Animated.View>
    );
    const collapseKey = projectGroup.collapseKey;
    const headerRef = React.useCallback((node: View | null) => registerProjectHeader(collapseKey, node), [collapseKey]);

    return (
        <View ref={headerRef} {...(hoverHandlers as any)}>
            <SessionRowFlash sessionId={getProjectHeaderFlashId(collapseKey)} />
            <Pressable
                style={styles.projectHeader}
                onPress={onToggle}
                accessibilityRole={isWeb && onNewSession ? undefined : 'button'}
                accessibilityState={{ expanded: !collapsed }}
                accessibilityLabel={`${collapsed ? t('duplicate.expandText') : t('duplicate.collapseText')} ${[projectGroup.label.name, projectGroup.label.detail].filter(Boolean).join(', ')}`}
            >
            <View style={styles.sectionHeaderLeft}>
                {avatar && <View style={styles.sectionHeaderAvatar}>{avatar}</View>}
                <ProjectLabelText
                    label={projectGroup.label}
                    fullPath={projectGroup.path}
                    style={styles.projectHeaderName}
                    detailStyle={styles.projectHeaderDetail}
                />
            </View>
                <View style={styles.sectionHeaderRight}>
                    {isWeb ? (
                        <>
                            <View style={styles.sectionHeaderActionSlot}>
                                <Animated.View style={{ opacity: hover.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }) }}>
                                    {rightContent}
                                </Animated.View>
                                {onNewSession && (
                                    <Animated.View
                                        pointerEvents={hovered ? 'auto' : 'none'}
                                        style={[styles.sectionHeaderNewSessionLayer, { opacity: hover }]}
                                    >
                                        <Pressable
                                            style={({ pressed }) => [
                                                styles.newSessionHeaderButton,
                                                pressed && { backgroundColor: '#00000012' },
                                            ]}
                                            onPress={(event) => {
                                                event.stopPropagation?.();
                                                onNewSession();
                                            }}
                                            accessibilityRole="button"
                                            accessibilityLabel={t('newSession.startNewSessionInFolder')}
                                        >
                                            <Ionicons name="add" size={18} color={styles.sectionHeaderPath.color} />
                                        </Pressable>
                                    </Animated.View>
                                )}
                            </View>
                            <Animated.View
                                style={[
                                    styles.sectionHeaderChevronReveal,
                                    {
                                        width: chevronReveal.interpolate({ inputRange: [0, 1], outputRange: [0, 24] }),
                                        marginRight: chevronReveal.interpolate({ inputRange: [0, 1], outputRange: [0, styles.sectionHeaderChevronEdge.marginRight] }),
                                        opacity: chevronReveal,
                                    },
                                ]}
                            >
                                {chevron}
                            </Animated.View>
                        </>
                    ) : (
                        <>
                            <View style={styles.sectionHeaderActionSlot}>
                                {rightContent}
                            </View>
                            <View style={[styles.sectionHeaderChevronReveal, styles.sectionHeaderChevronEdge, { width: 24 }]}>
                                {chevron}
                            </View>
                        </>
                    )}
                </View>
            </Pressable>
        </View>
    );
}


export function ActiveSessionsGroupCompact({ sessions, selectedSessionId, registerSessionRowRef, shared, pinned, byMachine, disconnected }: ActiveSessionsGroupProps) {
    const styles = stylesheet;
    const projectGroups = useSessionProjectGroups(sessions, { byMachine, disconnected });
    const { collapsedGroups, toggleGroup } = useCollapsedSessionProjectGroups(projectGroups, selectedSessionId);
    // Stable, so folding one project does not re-render the others.
    const toggleGroupRef = React.useRef(toggleGroup);
    toggleGroupRef.current = toggleGroup;
    const handleToggleGroup = React.useCallback((collapseKey: string) => toggleGroupRef.current(collapseKey), []);

    if (pinned) {
        return (
            <View style={styles.pinnedSection}>
                <PinnedSessionsHeader />
                {sessions.map((session) => (
                    <CompactSessionRow
                        key={session.id}
                        session={session}
                        selected={selectedSessionId === session.id}
                        registerSessionRowRef={registerSessionRowRef}
                        unindented
                    />
                ))}
            </View>
        );
    }

    return (
        <View>
            {projectGroups.map((projectGroup) => (
                <ProjectSection
                    key={projectGroup.collapseKey}
                    projectGroup={projectGroup}
                    collapsed={!!collapsedGroups[projectGroup.collapseKey]}
                    onToggle={handleToggleGroup}
                    selectedSessionId={selectedSessionId}
                    registerSessionRowRef={registerSessionRowRef}
                    shared={shared}
                />
            ))}
        </View>
    );
}

type ProjectSectionProps = {
    projectGroup: SessionProjectGroup;
    collapsed: boolean;
    onToggle: (collapseKey: string) => void;
    selectedSessionId?: string;
    registerSessionRowRef?: ActiveSessionsGroupProps['registerSessionRowRef'];
    shared?: boolean;
};

// One project's header and card. The groups are rebuilt whenever any listed session changes, so
// a project re-renders only when its own sessions, machines or label do — see `sameProjectSection`.
const ProjectSection = React.memo(function ProjectSection({ projectGroup, collapsed, onToggle, selectedSessionId, registerSessionRowRef, shared }: ProjectSectionProps) {
    const styles = stylesheet;
    const router = useRouter();
    const collapseKey = projectGroup.collapseKey;
    const handleToggle = React.useCallback(() => onToggle(collapseKey), [onToggle, collapseKey]);
    const projectPath = projectGroup.path;
    const machineEntries = Array.from(projectGroup.machines.entries());
    // Every machine in the project lists under the one header, in name order.
    const cardMachines = [...machineEntries]
        .sort(([, machineA], [, machineB]) => machineA.machineName.localeCompare(machineB.machineName));
    const firstSession = machineEntries[0]?.[1]?.sessions[0];
    const avatarId = firstSession ? getSessionAvatarId(firstSession) : undefined;
    const singleMachineEntry = machineEntries.length === 1 ? machineEntries[0] : null;
    const singleMachineId = singleMachineEntry?.[0];
    const newSessionSource = projectGroup.sessions[0];
    const newSessionMetadata = newSessionSource?.metadata;
    // The + opens /new pre-filled with this directory, which only works on a machine of
    // my own — a session shared with me points at the owner's machine and directory —
    // and only while that machine is online to start it.
    const newSessionMachineOnline = !!newSessionMetadata?.machineId
        && !!projectGroup.machines.get(newSessionMetadata.machineId)?.machine;
    const handleNewSession = newSessionMetadata?.path && newSessionSource && !newSessionSource.accessLevel && newSessionMachineOnline ? () => {
        const params = new URLSearchParams();
        if (newSessionMetadata.machineId) params.set('machineId', newSessionMetadata.machineId);
        params.set('path', newSessionMetadata.path);
        router.push(`/new?${params.toString()}`);
    } : undefined;

    return (
        <View style={styles.projectSection}>
            <ProjectSectionHeader
                projectGroup={projectGroup}
                collapsed={collapsed}
                onToggle={handleToggle}
                onNewSession={handleNewSession}
                avatar={shared ? (
                    <View style={styles.sectionHeaderSharedIcon}>
                        <Ionicons name="people-outline" size={18} color={styles.sectionHeaderPath.color} />
                    </View>
                ) : avatarId && firstSession ? (
                    // No flavor badge here: the header marks a directory, and the vendor of
                    // whichever session happens to sort first is not the directory's identity.
                    <Avatar id={avatarId} size={PROJECT_AVATAR_SIZE} hideFlavorBadge sessionIcon={firstSession.metadata?.sessionIcon} />
                ) : null}
                rightContent={(
                    <>
                        {singleMachineId && firstSession?.metadata?.path ? (
                            <ProjectGitStatus
                                machineId={singleMachineId}
                                path={firstSession.metadata.path}
                                sessionId={firstSession.id}
                            />
                        ) : null}
                        {!singleMachineEntry && (
                            <Text style={styles.sectionHeaderMachine} numberOfLines={1}>
                                {t('sessionScope.machineCount', { count: projectGroup.machines.size })}
                            </Text>
                        )}
                    </>
                )}
            />

            {/* Sessions grouped by machine under the header, with per-row tree rail ending at the last dot */}
            {!collapsed && (() => {
                const flatSessions = cardMachines.flatMap(([, machineGroup]) => machineGroup.sessions);
                return (
                    <View>
                        {flatSessions.map((session, index) => (
                            <CompactSessionRow
                                key={session.id}
                                session={session}
                                selected={selectedSessionId === session.id}
                                registerSessionRowRef={registerSessionRowRef}
                                isLastInProject={index === flatSessions.length - 1}
                            />
                        ))}
                    </View>
                );
            })()}
        </View>
    );
}, sameProjectSection);

function sameSessions(a: Session[], b: Session[]): boolean {
    return a.length === b.length && a.every((session, index) => session === b[index]);
}

function sameProjectGroup(a: SessionProjectGroup, b: SessionProjectGroup): boolean {
    if (a === b) return true;
    if (a.path !== b.path || a.collapseKey !== b.collapseKey
        || a.label.name !== b.label.name || a.label.detail !== b.label.detail
        || !sameSessions(a.sessions, b.sessions) || a.machines.size !== b.machines.size) {
        return false;
    }
    for (const [machineId, machineGroup] of a.machines) {
        const other = b.machines.get(machineId);
        if (!other || other.machine !== machineGroup.machine || other.machineName !== machineGroup.machineName
            || !sameSessions(other.sessions, machineGroup.sessions)) {
            return false;
        }
    }
    return true;
}

function sameProjectSection(prev: ProjectSectionProps, next: ProjectSectionProps): boolean {
    // The selection only matters to the projects it leaves or enters.
    const selectionMoved = prev.selectedSessionId !== next.selectedSessionId
        && [prev.selectedSessionId, next.selectedSessionId].some(id => id && next.projectGroup.sessions.some(session => session.id === id));
    return !selectionMoved
        && prev.collapsed === next.collapsed
        && prev.onToggle === next.onToggle
        && prev.registerSessionRowRef === next.registerSessionRowRef
        && prev.shared === next.shared
        && sameProjectGroup(prev.projectGroup, next.projectGroup);
}

// Compact session row component with status line
const CompactSessionRow = React.memo(({ session, selected, registerSessionRowRef, unindented, isLastInProject }: {
    session: Session;
    selected?: boolean;
    // Not under a project header (the pinned group), so not indented under one.
    unindented?: boolean;
    isLastInProject?: boolean;
    registerSessionRowRef?: (sessionId: string, ref: View | null) => void;
}) => {
    const styles = stylesheet;
    const rowShape = styles.rowShape;
    const sessionStatus = useSessionStatus(session);
    const { theme } = useUnistyles();
    const hasDraft = useSessionHasDraft(session.id);
    const hasScheduled = useSessionHasScheduled(session.id);
    const hasBoundScheduledTask = useSessionHasBoundScheduledTask(session.id);
    const isScheduledTask = Boolean(session.metadata?.scheduledTask) || hasBoundScheduledTask;
    const forking = useSessionForking(session.id);
    const markerColor = useSessionMarkerColor(session.id);
    const runningTaskCount = useOrchestratorRunningTaskCount(session.id);
    const sessionName = getSessionName(session);
    const navigateToSession = useNavigateToSession();
    const watchesBySessionId = useBotStore((s) => s.watchesBySessionId);
    const bots = useBotStore((s) => s.bots);
    const hasAnyBot = useBotStore((s) => s.botOrder.length > 0);
    const highlightedBotId = useBotStore((s) => s.highlightedBotId);
    const primaryWatch = getPrimaryWatchForSession(watchesBySessionId, session.id) ?? session.botWatch ?? null;
    const primaryWatchBotName = primaryWatch
        ? (bots[primaryWatch.botId]?.config?.name ?? ('botSlug' in primaryWatch ? primaryWatch.botSlug : bots[primaryWatch.botId]?.slug) ?? null)
        : null;
    const isLinkedToHighlightedBot = Boolean(
        highlightedBotId &&
        (watchesBySessionId[session.id]?.some((w) => w.botId === highlightedBotId) || session.botWatch?.botId === highlightedBotId),
    );
    const isPrivateSession = hasAnyBot && !session.accessLevel && session.botDataKey === null;
    const setRowRef = React.useCallback((ref: View | null) => {
        registerSessionRowRef?.(session.id, ref);
    }, [registerSessionRowRef, session.id]);

    const itemContent = (
        <View style={styles.sessionRowFrame}>
        <SessionContextMenu session={session} highlightShape={rowShape}>
            <Pressable
                // On web a row lights under the pointer, and the selected one stays lit. In the app a
                // press tints the row like an Item (inbox, settings) does: an overlay on iOS, a ripple
                // on Android.
                style={({ hovered, pressed }: any) => [
                styles.sessionRow,
                unindented && styles.sessionRowUnindented,
                // A marked row is tinted with its colour, deeper under the pointer and while selected.
                markerColor
                    ? { backgroundColor: sessionMarkerTint(markerColor, selected ? 'selected' : Platform.OS === 'web' && (hovered || pressed) ? 'hover' : 'rest', theme.dark) }
                    : [
                        isLinkedToHighlightedBot && styles.sessionRowBotLinked,
                        Platform.OS === 'web' && (hovered || pressed) && styles.sessionRowHovered,
                        selected && styles.sessionRowSelected,
                    ],
            ]}
            android_ripple={Platform.OS === 'android' ? { color: theme.colors.surfaceRipple, borderless: false, foreground: true } : undefined}
            onPress={() => {
                navigateToSession(session.id);
            }}
        >
            {({ pressed }) => (<>
            {pressed && Platform.OS === 'ios' && <PressHighlight style={rowShape} />}
            <SessionRowFlash sessionId={session.id} style={rowShape} />
            {!unindented && (
                <View style={styles.compactDotSlot}>
                    {sessionStatus.hasUnreadCompletion ? (
                        <View style={styles.unreadDot} />
                    ) : sessionStatus.state === 'permission_required' || sessionStatus.state === 'thinking'
                        || sessionStatus.state === 'syncing' || sessionStatus.state === 'awaiting' ? (
                        <StatusDot
                            color={sessionStatus.statusDotColor}
                            isPulsing={sessionStatus.isPulsing}
                        />
                    ) : (
                        <View
                            style={[
                                styles.compactIdleDot,
                                {
                                    backgroundColor: sessionStatus.isConnected
                                        ? theme.colors.status.connected
                                        : theme.colors.textSecondary,
                                    opacity: sessionStatus.isConnected ? 0.85 : 0.35,
                                },
                            ]}
                        />
                    )}
                </View>
            )}
            <View style={styles.sessionContent}>
                {/* Title line with status */}
                <View style={styles.sessionTitleRow}>
                    <Text
                        style={[
                            styles.sessionTitle,
                            sessionStatus.isConnected ? styles.sessionTitleConnected : styles.sessionTitleDisconnected
                        ]}
                        numberOfLines={1}
                        ref={(el: any) => {
                            if (Platform.OS === 'web' && el) {
                                el.title = sessionName;
                            }
                        }}
                    >
                        {sessionName}
                    </Text>
                    {primaryWatch && (
                        <View style={{ marginLeft: 6 }}>
                            <SessionBotBadge
                                compact
                                watch={primaryWatch}
                                botName={primaryWatchBotName}
                            />
                        </View>
                    )}
                    {/* Delegated tasks running under this session, before the status mark. */}
                    {runningTaskCount > 0 && (
                        <View style={styles.taskMark}>
                            <Ionicons name="layers-outline" size={12} color={theme.colors.textSecondary} style={styles.taskMarkIcon} />
                            <Text style={styles.taskMarkText}>
                                {runningTaskCount > 99 ? '99+' : runningTaskCount}
                            </Text>
                        </View>
                    )}
                    {/* Right-hand status indicators:
                        - Unindented (pinned) rows keep all marks here (unread dot, active dot, draft).
                        - Project-grouped rows moved unread/busy dots onto the left tree rail, while
                          preserving right-hand secondary marks like draft (`create-outline`). */}
                    {(() => {
                        if (unindented) {
                            if (sessionStatus.hasUnreadCompletion) {
                                return <View style={[styles.unreadDot, styles.statusMark]} />;
                            }
                            if (sessionStatus.state === 'permission_required' || sessionStatus.state === 'thinking'
                                || sessionStatus.state === 'syncing' || sessionStatus.state === 'awaiting') {
                                return (
                                    <StatusDot
                                        color={sessionStatus.statusDotColor}
                                        isPulsing={sessionStatus.isPulsing}
                                        style={styles.statusMark}
                                    />
                                );
                            }
                        }
                        if (hasDraft) {
                            return (
                                <Ionicons
                                    name="create-outline"
                                    size={14}
                                    color={theme.colors.textSecondary}
                                    style={[styles.statusMark, { marginLeft: 8, marginRight: -3 }]}
                                />
                            );
                        }
                        return null;
                    })()}
                    {/* Session created by a scheduled task */}
                    {isScheduledTask && (
                        <Ionicons
                            name="alarm-outline"
                            size={14}
                            color={theme.colors.textSecondary}
                            style={[styles.statusMark, { marginLeft: 8, marginRight: -3 }]}
                        />
                    )}
                    {/* Scheduled messages waiting to go out: after whatever mark the row has, so
                        after the draft icon, and shown whatever state the session is in. */}
                    {hasScheduled && (
                        <Ionicons
                            name="time-outline"
                            size={14}
                            color={theme.colors.textSecondary}
                            style={[styles.statusMark, { marginLeft: 8, marginRight: -3 }]}
                        />
                    )}
                    {/* Being copied or resumed: after whatever mark the row has, so after the
                        draft icon, and shown whatever state the session is in. */}
                    {forking && <SessionForkSpinner size={12} style={styles.statusMark} />}
                </View>
            </View>
            </>)}
            </Pressable>
        </SessionContextMenu>
        </View>
    );
    const selectionBar = selected ? (
        <View
            pointerEvents="none"
            style={[styles.selectionBar, { backgroundColor: markerColor ? SESSION_MARKER_COLOR_VALUES[markerColor] : SESSION_SELECTION_BAR_GRAY }]}
        />
    ) : null;

    return (
        <View ref={setRowRef} style={styles.sessionRowOuter}>
            {itemContent}
            {!unindented && (
                <View pointerEvents="none" style={styles.treeRailColumn}>
                    <View style={styles.treeRailTop} />
                    {!isLastInProject && <View style={styles.treeRailBottom} />}
                </View>
            )}
            {selectionBar}
        </View>
    );
});
