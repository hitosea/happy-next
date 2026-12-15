import React from 'react';
import { View, Pressable, Platform, Animated } from 'react-native';
import { Text } from '@/components/StyledText';
import { useRouter } from 'expo-router';
import { Session } from '@/sync/storageTypes';
import { isSessionNotificationsMuted } from 'happy-wire';
import { Ionicons } from '@expo/vector-icons';
import { getSessionName, useSessionStatus, getSessionAvatarId, formatLastSeen } from '@/utils/sessionUtils';
import { useMinuteTick } from '@/hooks/useMinuteTick';
import { Avatar } from './Avatar';
import { Typography } from '@/constants/Typography';
import { StatusDot } from './StatusDot';
import { useSetting, useSessionHasBoundScheduledTask, useSessionHasDraft, useSessionHasScheduled, useSessionMarkerColor } from '@/sync/storage';
import { SubsessionTreeBranch } from './SubsessionTreeBranch';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { isMachineOnline } from '@/utils/machineUtils';
import { machineSpawnNewSession } from '@/sync/ops';
import { ProjectGitStatus } from './ProjectGitStatus';
import { t } from '@/text';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { SessionContextMenu } from './SessionContextMenu';
import { SessionForkSpinner } from './SessionForkSpinner';
import { useSessionForking } from '@/utils/sessionForkProgress';
import { sessionLastMessageAt } from '@/utils/sessionLastMessageAt';
import { SessionRowFlash } from './SessionRowFlash';
import { PressHighlight } from './PressHighlight';
import { getProjectHeaderFlashId, registerProjectHeader } from './sessionProjectLocate';
import { ProjectLabelText } from './ProjectLabelText';
import { SESSION_MARKER_COLOR_VALUES, SESSION_SELECTION_BAR_GRAY, sessionMarkerTint } from './SessionColorMarker';
import { SessionProjectGroup, useCollapsedSessionProjectGroups, useSessionProjectGroups } from '@/hooks/useSessionProjectGroups';
import { SessionAgentCircleIcon } from './SessionAvatar';
import { ActionMenuModal } from './ActionMenuModal';
import type { ActionMenuItem } from './ActionMenu';
import { hapticsLight } from './haptics';
import { buildProjectSettingsHref } from '@/utils/projectSettings';

// The list sits flat on the background: no cards, just headers and rows. A row is inset from the
// list's edges and rounded, so its hover and selection read as a pill.
const ROW_INSET = 8;
const ROW_RADIUS = 6;
const LIST_INSET = 16;
const PROJECT_AVATAR_SIZE = 24;
const SESSION_ROW_HEIGHT = Platform.OS === 'web' ? 60 : 64;
// Two-line rows stand further apart than the compact ones, so tinted rows don't run together.
const SESSION_ROW_GAP = 4;
const SESSION_AVATAR_SIZE = Platform.OS === 'web' ? 34 : 40;
// The colour marker is a short pill, centred on the row: a tag, not a selection.
const MARKER_HEIGHT = 20;
const MARKER_INSET = (SESSION_ROW_HEIGHT - MARKER_HEIGHT) / 2;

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
        paddingHorizontal: LIST_INSET,
        marginBottom: 2,
        flexDirection: 'row',
        alignItems: 'center',
    },
    projectHeader: {
        height: 44,
        paddingHorizontal: LIST_INSET,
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
        maxWidth: '55%',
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
    sectionHeaderSharedIcon: {
        width: PROJECT_AVATAR_SIZE,
        height: PROJECT_AVATAR_SIZE,
        alignItems: 'center',
        justifyContent: 'center',
        marginRight: 8,
    },
    sectionHeaderAvatar: {
        marginRight: 8,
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
        fontSize: Platform.select({ ios: 13, default: 14 }),
        lineHeight: Platform.select({ ios: 18, default: 20 }),
        letterSpacing: Platform.select({ ios: -0.08, default: 0.1 }),
        fontWeight: Platform.select({ ios: 'normal', default: '500' }),
        maxWidth: 150,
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
    // The hover actions fade in over the git status, right-aligned in the slot.
    sectionHeaderNewSessionLayer: {
        position: 'absolute',
        right: 0,
        top: 0,
        bottom: 0,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 2,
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
    sessionRowFrame: {
        marginHorizontal: ROW_INSET,
        marginBottom: SESSION_ROW_GAP,
    },
    rowShape: {
        borderRadius: ROW_RADIUS,
    },
    // The avatar starts where the project's name does.
    sessionRow: {
        height: SESSION_ROW_HEIGHT,
        flexDirection: 'row',
        alignItems: 'center',
        borderRadius: ROW_RADIUS,
        overflow: 'hidden',
        paddingHorizontal: LIST_INSET - ROW_INSET,
    },
    sessionRowHovered: {
        backgroundColor: theme.colors.sessionList.rowHover,
    },
    sessionRowSelected: {
        backgroundColor: theme.colors.surfaceSelected,
    },
    // The selected row's bar, at the list's own edge rather than the row's: in the row's colour, or
    // grey when it has none. The row's bottom margin is under the wrapper too.
    selectionBar: {
        position: 'absolute',
        left: 0,
        top: MARKER_INSET,
        bottom: MARKER_INSET + SESSION_ROW_GAP,
        width: 3,
        borderRadius: 1.5,
    },
    sessionContent: {
        flex: 1,
        marginLeft: 12,
        justifyContent: 'center',
    },
    sessionTitleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        marginBottom: 2,
    },
    sessionTitle: {
        fontSize: 16,
        flex: 1,
        ...Typography.default('medium'),
    },
    sessionTitleConnected: {
        color: theme.colors.sessionList.text,
    },
    sessionTitleDisconnected: {
        color: theme.colors.textSecondary,
    },
    statusRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        minHeight: 20,
    },
    // As tall as the dot and status text it stands in for.
    lastActivity: {
        height: 18,
        justifyContent: 'center',
    },
    lastActivityText: {
        fontSize: 13,
        lineHeight: 16,
        color: theme.colors.textSecondary,
        ...Typography.default(),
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
    statusIndicatorsRight: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    avatarContainer: {
        position: 'relative',
        width: SESSION_AVATAR_SIZE,
        height: SESSION_AVATAR_SIZE,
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
    unreadDot: {
        width: 8,
        height: 8,
        borderRadius: 4,
        backgroundColor: '#007AFF',
        marginRight: 6,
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
    // First-class subsession tree lookup (always expanded under each parent row).
    subsessionChildrenByParentId?: ReadonlyMap<string, Session[]>;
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
    onProjectSettings,
    shared,
    avatar,
    rightContent,
}: {
    projectGroup: SessionProjectGroup;
    collapsed: boolean;
    onToggle: () => void;
    onNewSession?: () => void;
    onProjectSettings?: () => void;
    shared?: boolean;
    avatar?: React.ReactNode;
    rightContent: React.ReactNode;
}) {
    const styles = stylesheet;
    const [hovered, setHovered] = React.useState(false);
    const [menuVisible, setMenuVisible] = React.useState(false);
    const hoverHandlers = Platform.OS === 'web' ? {
        onPointerEnter: () => setHovered(true),
        onPointerLeave: () => setHovered(false),
    } : {};
    const hasActions = Boolean(onNewSession || onProjectSettings);
    const actionMenuItems = React.useMemo<ActionMenuItem[]>(() => {
        const items: ActionMenuItem[] = [];
        if (onProjectSettings) {
            items.push({
                label: t('projectSettings.title'),
                icon: { ionicon: 'settings-outline', sfSymbol: 'gearshape' },
                onPress: () => {
                    setMenuVisible(false);
                    onProjectSettings();
                },
            });
        }
        if (onNewSession) {
            items.push({
                label: t('newSession.startNewSessionInFolder'),
                icon: { ionicon: 'add-circle-outline', sfSymbol: 'plus.circle' },
                onPress: () => {
                    setMenuVisible(false);
                    onNewSession();
                },
            });
        }
        return items;
    }, [onProjectSettings, onNewSession]);
    const expansion = React.useRef(new Animated.Value(collapsed ? 0 : 1)).current;
    React.useEffect(() => {
        Animated.timing(expansion, {
            toValue: collapsed ? 0 : 1,
            duration: 140,
            useNativeDriver: true,
        }).start();
    }, [collapsed, expansion]);
    // The chevron sits on the right, after the git status. In the app it always shows. On the
    // desktop it shows under the pointer, opening out beside the actions that fade in over the git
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
                onLongPress={!isWeb && hasActions ? () => {
                    hapticsLight();
                    setMenuVisible(true);
                } : undefined}
                accessibilityRole={isWeb && hasActions ? undefined : 'button'}
                accessibilityState={{ expanded: !collapsed }}
                accessibilityLabel={`${collapsed ? t('duplicate.expandText') : t('duplicate.collapseText')} ${[projectGroup.label.name, projectGroup.label.detail].filter(Boolean).join(', ')}`}
            >
            <View style={styles.sectionHeaderLeft}>
                {avatar ? (
                    <View style={styles.sectionHeaderAvatar}>{avatar}</View>
                ) : shared ? (
                    <View style={styles.sectionHeaderSharedIcon}>
                        <Ionicons name="people-outline" size={16} color={styles.sectionHeaderPath.color} />
                    </View>
                ) : null}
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
                                <Animated.View style={hasActions ? { opacity: hover.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }) } : undefined}>
                                    {rightContent}
                                </Animated.View>
                                {hasActions && (
                                    <Animated.View
                                        pointerEvents={hovered ? 'auto' : 'none'}
                                        style={[styles.sectionHeaderNewSessionLayer, { opacity: hover }]}
                                    >
                                        {onProjectSettings && (
                                            <Pressable
                                                style={({ pressed }) => [
                                                    styles.newSessionHeaderButton,
                                                    pressed && { backgroundColor: '#00000012' },
                                                ]}
                                                onPress={(event) => {
                                                    event.stopPropagation?.();
                                                    onProjectSettings();
                                                }}
                                                accessibilityRole="button"
                                                accessibilityLabel={t('projectSettings.title')}
                                            >
                                                <Ionicons name="settings-outline" size={15} color={styles.sectionHeaderPath.color} />
                                            </Pressable>
                                        )}
                                        {onNewSession && (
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
                                        )}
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
            {!isWeb && hasActions && (
                <ActionMenuModal
                    visible={menuVisible}
                    title={projectGroup.label.name}
                    items={actionMenuItems}
                    onClose={() => setMenuVisible(false)}
                />
            )}
        </View>
    );
}


export function ActiveSessionsGroup({ sessions, selectedSessionId, registerSessionRowRef, shared, pinned, byMachine, disconnected, subsessionChildrenByParentId }: ActiveSessionsGroupProps) {
    const styles = stylesheet;
    const router = useRouter();
    const projectGroups = useSessionProjectGroups(sessions, { byMachine, disconnected });
    const { collapsedGroups, toggleGroup } = useCollapsedSessionProjectGroups(
        projectGroups,
        selectedSessionId,
        subsessionChildrenByParentId,
    );

    if (pinned) {
        return (
            <View style={styles.pinnedSection}>
                <PinnedSessionsHeader />
                {sessions.map((session) => (
                    <React.Fragment key={session.id}>
                        <CompactSessionRow
                            session={session}
                            selected={selectedSessionId === session.id}
                            registerSessionRowRef={registerSessionRowRef}
                        />
                        <SubsessionTreeBranch
                            parentSession={session}
                            childrenByParentId={subsessionChildrenByParentId}
                            selectedSessionId={selectedSessionId}
                            registerSessionRowRef={registerSessionRowRef}
                            compact={false}
                        />
                    </React.Fragment>
                ))}
            </View>
        );
    }

    return (
        <View>
            {projectGroups.map((projectGroup) => {
                const projectPath = projectGroup.path;
                const collapseKey = projectGroup.collapseKey;
                // Get the first machine name from this project's machines
                const machineEntries = Array.from(projectGroup.machines.entries());
                // Every machine in the project lists under the one header, in name order.
                const cardMachines = [...machineEntries]
                    .sort(([, machineA], [, machineB]) => machineA.machineName.localeCompare(machineB.machineName));
                const firstMachine = machineEntries[0]?.[1];
                const machineName = projectGroup.machines.size === 1
                    ? firstMachine?.machineName
                    : t('sessionScope.machineCount', { count: projectGroup.machines.size });
                const singleMachineEntry = machineEntries.length === 1 ? machineEntries[0] : null;
                const singleMachineId = singleMachineEntry?.[0];
                const singleMachineSession = singleMachineEntry?.[1]?.sessions[0];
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
                const projectSettingsMachineId = !shared && newSessionSource && !newSessionSource.accessLevel
                    ? newSessionMetadata?.machineId
                    : undefined;
                const projectSettingsPath = projectSettingsMachineId
                    ? (newSessionMetadata?.worktreeBasePath || newSessionMetadata?.path)
                    : undefined;
                const handleProjectSettings = projectSettingsMachineId && projectSettingsPath ? () => {
                    router.push(buildProjectSettingsHref(projectSettingsMachineId, projectSettingsPath) as any);
                } : undefined;

                const firstSessionForAvatar = projectGroup.sessions[0];
                const projectAvatarId = firstSessionForAvatar ? getSessionAvatarId(firstSessionForAvatar) : undefined;

                return (
                    <View key={collapseKey} style={styles.projectSection}>
                        <ProjectSectionHeader
                            projectGroup={projectGroup}
                            collapsed={!!collapsedGroups[collapseKey]}
                            onToggle={() => toggleGroup(collapseKey)}
                            onNewSession={handleNewSession}
                            onProjectSettings={handleProjectSettings}
                            shared={shared}
                            avatar={shared ? (
                                <View style={styles.sectionHeaderSharedIcon}>
                                    <Ionicons name="people-outline" size={18} color={styles.sectionHeaderPath.color} />
                                </View>
                            ) : projectAvatarId && firstSessionForAvatar ? (
                                <Avatar id={projectAvatarId} size={PROJECT_AVATAR_SIZE} hideFlavorBadge sessionIcon={firstSessionForAvatar.metadata?.sessionIcon} />
                            ) : null}
                            rightContent={singleMachineId && singleMachineSession?.metadata?.path ? (
                                <ProjectGitStatus
                                    machineId={singleMachineId}
                                    path={singleMachineSession.metadata.path}
                                    sessionId={singleMachineSession.id}
                                />
                            ) : (
                                <Text style={styles.sectionHeaderMachine} numberOfLines={1}>
                                    {machineName}
                                </Text>
                            )}
                        />

                        {/* Sessions grouped by machine under the header */}
                        {!collapsedGroups[collapseKey] && <View>
                            {cardMachines.map(([machineId, machineGroup]) => (
                                <View key={`${projectPath}-${machineId}`}>
                                    {machineGroup.sessions.map((session) => (
                                        <React.Fragment key={session.id}>
                                            <CompactSessionRow
                                                session={session}
                                                selected={selectedSessionId === session.id}
                                                registerSessionRowRef={registerSessionRowRef}
                                            />
                                            <SubsessionTreeBranch
                                                parentSession={session}
                                                childrenByParentId={subsessionChildrenByParentId}
                                                selectedSessionId={selectedSessionId}
                                                registerSessionRowRef={registerSessionRowRef}
                                                compact={false}
                                            />
                                        </React.Fragment>
                                    ))}
                                </View>
                            ))}
                        </View>}
                    </View>
                );
            })}
        </View>
    );
}

// Compact session row component with status line
// When a plain-online session last moved ("3 minutes ago"), aging on screen once a minute.
const SessionLastActivity = React.memo(({ at }: { at: number }) => {
    const styles = stylesheet;
    useMinuteTick();
    return (
        <View style={styles.lastActivity}>
            <Text style={styles.lastActivityText} numberOfLines={1}>{formatLastSeen(at)}</Text>
        </View>
    );
});

const CompactSessionRow = React.memo(({ session, selected, registerSessionRowRef }: {
    session: Session;
    selected?: boolean;
    registerSessionRowRef?: (sessionId: string, ref: View | null) => void;
}) => {
    const styles = stylesheet;
    const rowShape = styles.rowShape;
    const { theme } = useUnistyles();
    const sessionStatus = useSessionStatus(session);
    const hasDraft = useSessionHasDraft(session.id);
    const hasScheduled = useSessionHasScheduled(session.id);
    const hasBoundScheduledTask = useSessionHasBoundScheduledTask(session.id);
    const isScheduledTask = Boolean(session.metadata?.scheduledTask) || hasBoundScheduledTask;
    const isSubsession = Boolean(session.parentSessionId || session.metadata?.subsession?.parentSessionId);
    const showMutedIndicator = !isSubsession && isSessionNotificationsMuted(session);
    const forking = useSessionForking(session.id);
    const markerColor = useSessionMarkerColor(session.id);
    const sessionName = getSessionName(session);
    const navigateToSession = useNavigateToSession();
    const setRowRef = React.useCallback((ref: View | null) => {
        registerSessionRowRef?.(session.id, ref);
    }, [registerSessionRowRef, session.id]);

    const plainOnline = sessionStatus.state === 'waiting';

    const itemContent = (
        <View style={styles.sessionRowFrame}>
        <SessionContextMenu session={session} highlightShape={rowShape}>
            <Pressable
                // On web a row lights under the pointer, and the selected one stays lit. In the app a
                // press tints the row like an Item (inbox, settings) does: an overlay on iOS, a ripple
                // on Android.
                style={({ hovered, pressed }: any) => [
                styles.sessionRow,
                // A marked row is tinted with its colour, deeper under the pointer and while selected.
                markerColor
                    ? { backgroundColor: sessionMarkerTint(markerColor, selected ? 'selected' : Platform.OS === 'web' && (hovered || pressed) ? 'hover' : 'rest', theme.dark) }
                    : [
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
            <View style={styles.avatarContainer}>
                <SessionAgentCircleIcon
                    sessionId={session.id}
                    flavor={session.metadata?.flavor}
                    size={SESSION_AVATAR_SIZE}
                    connected={sessionStatus.isConnected}
                    sessionIcon={session.metadata?.sessionIcon}
                    showStatusDot={false}
                />
            </View>
            <View style={styles.sessionContent}>
                {/* Title line */}
                <View style={styles.sessionTitleRow}>
                    {sessionStatus.hasUnreadCompletion && (
                        <View style={styles.unreadDot} />
                    )}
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
                </View>

                {/* Status line with dot. Plain online is every row's state, so it goes unsaid: the line
                    tells when the session last moved instead, in grey and at the same height, so the
                    title holds still as the state comes and goes. */}
                <View style={styles.statusRow}>
                    {plainOnline ? <SessionLastActivity at={sessionLastMessageAt(session)} /> : <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                        <View style={styles.statusDotContainer}>
                            <StatusDot color={sessionStatus.statusDotColor} isPulsing={sessionStatus.isPulsing} />
                        </View>
                        <Text style={[
                            styles.statusText,
                            { color: sessionStatus.statusColor }
                        ]}>
                            {sessionStatus.statusText}
                        </Text>
                    </View>}

                    {/* Status indicators on the right side */}
                    <View style={styles.statusIndicatorsRight}>
                        {/* Draft status indicator */}
                        {hasDraft && (
                            <View style={styles.taskStatusContainer}>
                                <Ionicons
                                    name="create-outline"
                                    size={15}
                                    color={styles.taskStatusText.color}
                                />
                            </View>
                        )}

                        {/* Session muted (Do Not Disturb) */}
                        {showMutedIndicator && (
                            <View style={styles.taskStatusContainer}>
                                <Ionicons
                                    name="notifications-off-outline"
                                    size={14}
                                    color={styles.taskStatusText.color}
                                />
                            </View>
                        )}

                        {/* Session created by a scheduled task */}
                        {isScheduledTask && (
                            <View style={styles.taskStatusContainer}>
                                <Ionicons
                                    name="alarm-outline"
                                    size={15}
                                    color={styles.taskStatusText.color}
                                />
                            </View>
                        )}

                        {/* Has scheduled messages waiting to go out */}
                        {hasScheduled && (
                            <View style={styles.taskStatusContainer}>
                                <Ionicons
                                    name="time-outline"
                                    size={15}
                                    color={styles.taskStatusText.color}
                                />
                            </View>
                        )}

                        {/* Being copied or resumed: after the draft icon */}
                        {forking && (
                            <View style={styles.taskStatusContainer}>
                                <SessionForkSpinner size={15} />
                            </View>
                        )}

                        {/* No longer showing git status per item - it's in the header */}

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
            {selectionBar}
        </View>
    );
});
