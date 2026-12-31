import React from 'react';
import { View, Pressable, Platform } from 'react-native';
import { Text } from '@/components/StyledText';
import { useRouter } from 'expo-router';
import { Session } from '@/sync/storageTypes';
import { isSessionNotificationsMuted } from 'happy-wire';
import { Ionicons } from '@expo/vector-icons';
import { EditSquareIcon } from './EditSquareIcon';
import { getSessionName, useSessionStatus, getSessionAvatarId, formatLastSeen } from '@/utils/sessionUtils';
import { useMinuteTick } from '@/hooks/useMinuteTick';
import { Avatar } from './Avatar';
import { Typography } from '@/constants/Typography';
import { StatusDot } from './StatusDot';
import { useSetting, useSessionHasPendingScheduledTask, useSessionHasDraft, useSessionHasScheduled, useSessionMarkerColor } from '@/sync/storage';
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
import { ProjectSectionHeader } from './ProjectSectionHeader';
import { SESSION_MARKER_COLOR_VALUES, SESSION_SELECTION_BAR_GRAY, sessionMarkerTint } from './SessionColorMarker';
import { SessionProjectGroup, useCollapsedSessionProjectGroups, useSessionProjectGroups } from '@/hooks/useSessionProjectGroups';
import { SessionAgentCircleIcon } from './SessionAvatar';
import { buildProjectSettingsHref } from '@/utils/projectSettings';
import { sessionLastViewedAt } from '@/sync/sync';
import { getCollapsedSessionsScopeDot } from './sessionListScope';
import { ensureSessionListWebStyles, makeWebRowActivationProps, useWebTitleRef } from './sessionRowWebStyles';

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
        // On web, omit `overflow: hidden` so WebKit does not allocate a clipping RenderLayer
        // per row across hundreds of sidebar rows (parentClipRects / calculateClipRects).
        overflow: Platform.OS === 'web' ? undefined : 'hidden',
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


export const ActiveSessionsGroup = React.memo(function ActiveSessionsGroup({ sessions, selectedSessionId, registerSessionRowRef, shared, pinned, byMachine, disconnected, subsessionChildrenByParentId }: ActiveSessionsGroupProps) {
    const styles = stylesheet;
    const projectGroups = useSessionProjectGroups(sessions, { byMachine, disconnected });
    const { collapsedGroups, toggleGroup } = useCollapsedSessionProjectGroups(
        projectGroups,
        selectedSessionId,
        subsessionChildrenByParentId,
    );
    const toggleGroupRef = React.useRef(toggleGroup);
    toggleGroupRef.current = toggleGroup;
    const handleToggleGroup = React.useCallback((key: string) => {
        toggleGroupRef.current(key);
    }, []);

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

    const webStaticProps = Platform.OS === 'web' ? ({ dataSet: { srStatic: 'true' } } as any) : null;
    return (
        <View {...webStaticProps}>
            {projectGroups.map((projectGroup) => (
                <ProjectSection
                    key={projectGroup.collapseKey}
                    projectGroup={projectGroup}
                    collapsed={!!collapsedGroups[projectGroup.collapseKey]}
                    onToggle={handleToggleGroup}
                    selectedSessionId={selectedSessionId}
                    registerSessionRowRef={registerSessionRowRef}
                    shared={shared}
                    subsessionChildrenByParentId={subsessionChildrenByParentId}
                />
            ))}
        </View>
    );
});

type ProjectSectionProps = {
    projectGroup: SessionProjectGroup;
    collapsed: boolean;
    onToggle: (collapseKey: string) => void;
    selectedSessionId?: string;
    registerSessionRowRef?: ActiveSessionsGroupProps['registerSessionRowRef'];
    shared?: boolean;
    subsessionChildrenByParentId?: ReadonlyMap<string, Session[]>;
};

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
    return prev.subsessionChildrenByParentId === next.subsessionChildrenByParentId
        && prev.selectedSessionId === next.selectedSessionId
        && prev.collapsed === next.collapsed
        && prev.onToggle === next.onToggle
        && prev.registerSessionRowRef === next.registerSessionRowRef
        && prev.shared === next.shared
        && sameProjectGroup(prev.projectGroup, next.projectGroup);
}

const ProjectSection = React.memo(function ProjectSection({
    projectGroup,
    collapsed,
    onToggle,
    selectedSessionId,
    registerSessionRowRef,
    shared,
    subsessionChildrenByParentId,
}: ProjectSectionProps) {
    const styles = stylesheet;
    const router = useRouter();
    const projectPath = projectGroup.path;
    const collapseKey = projectGroup.collapseKey;
    const handleToggle = React.useCallback(() => onToggle(collapseKey), [onToggle, collapseKey]);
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
    const collapsedStatusDot = collapsed
        ? getCollapsedSessionsScopeDot(
            projectGroup.sessions,
            subsessionChildrenByParentId,
            (id) => sessionLastViewedAt.get(id) ?? 0,
        )
        : 'none';

    const webStaticProps = Platform.OS === 'web' ? ({ dataSet: { srStatic: 'true' } } as any) : null;
    return (
        <View style={styles.projectSection} {...webStaticProps}>
            <ProjectSectionHeader
                projectGroup={projectGroup}
                collapsed={collapsed}
                onToggle={handleToggle}
                onNewSession={handleNewSession}
                onProjectSettings={handleProjectSettings}
                statusDot={collapsedStatusDot}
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
            {!collapsed && <View {...webStaticProps}>
                {cardMachines.map(([machineId, machineGroup]) => (
                    <View key={`${projectPath}-${machineId}`} {...webStaticProps}>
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
}, sameProjectSection);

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
    if (Platform.OS === 'web') {
        ensureSessionListWebStyles({
            dark: theme.dark,
            rowHover: theme.colors.sessionList.rowHover,
            surfaceSelected: theme.colors.surfaceSelected,
        });
    }
    const sessionStatus = useSessionStatus(session);
    const hasDraft = useSessionHasDraft(session.id);
    const hasScheduled = useSessionHasScheduled(session.id);
    const hasPendingScheduledTask = useSessionHasPendingScheduledTask(session.id);
    const isSubsession = Boolean(session.parentSessionId || session.metadata?.subsession?.parentSessionId);
    const showMutedIndicator = !isSubsession && isSessionNotificationsMuted(session);
    const forking = useSessionForking(session.id);
    const markerColor = useSessionMarkerColor(session.id);
    const sessionName = getSessionName(session);
    const titleRef = useWebTitleRef(sessionName);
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

    const plainOnline = sessionStatus.state === 'waiting';

    const rowInnerContent = (
        <>
            <SessionRowFlash sessionId={session.id} style={rowShape} />
            <View
                style={styles.avatarContainer}
                {...(Platform.OS === 'web' ? ({ dataSet: { srStatic: 'true' } } as any) : null)}
            >
                <SessionAgentCircleIcon
                    sessionId={session.id}
                    flavor={session.metadata?.flavor}
                    size={SESSION_AVATAR_SIZE}
                    connected={sessionStatus.isConnected}
                    sessionIcon={session.metadata?.sessionIcon}
                    showStatusDot={false}
                />
            </View>
            <View
                style={styles.sessionContent}
                {...(Platform.OS === 'web' ? ({ dataSet: { srContent: 'true' } } as any) : null)}
            >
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
                        ref={Platform.OS === 'web' ? titleRef : undefined}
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
                                <EditSquareIcon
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

                        {/* Has a pending scheduled task waiting to run in this session */}
                        {hasPendingScheduledTask && (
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
        </>
    );

    const itemContent = (
        <View
            style={styles.sessionRowFrame}
            {...(Platform.OS === 'web' ? ({ dataSet: { srStatic: 'true' } } as any) : null)}
        >
        <SessionContextMenu session={session} highlightShape={rowShape}>
            {Platform.OS === 'web' ? (
                <View
                    {...(webRowActivation as any)}
                    {...({
                        dataSet: {
                            sr: 'row',
                            ...(selected ? { srSelected: 'true' } : null),
                            ...(markerColor ? { srMarker: markerColor } : null),
                        },
                    } as any)}
                    style={[
                        styles.sessionRow,
                        markerColor
                            ? { backgroundColor: sessionMarkerTint(markerColor, selected ? 'selected' : 'rest', theme.dark) }
                            : selected
                                ? styles.sessionRowSelected
                                : null,
                    ]}
                >
                    {rowInnerContent}
                </View>
            ) : (
                <Pressable
                    style={({ pressed }: any) => [
                        styles.sessionRow,
                        markerColor
                            ? { backgroundColor: sessionMarkerTint(markerColor, selected ? 'selected' : 'rest', theme.dark) }
                            : selected && styles.sessionRowSelected,
                    ]}
                    android_ripple={Platform.OS === 'android' ? { color: theme.colors.surfaceRipple, borderless: false, foreground: true } : undefined}
                    onPress={handlePress}
                >
                    {({ pressed }) => (
                        <>
                            {pressed && Platform.OS === 'ios' && <PressHighlight style={rowShape} />}
                            {rowInnerContent}
                        </>
                    )}
                </Pressable>
            )}
        </SessionContextMenu>
        </View>
    );
    const selectionBar = selected ? (
        <View
            pointerEvents="none"
            {...(Platform.OS === 'web' ? ({ dataSet: { srAbs: 'true' } } as any) : null)}
            style={[styles.selectionBar, { backgroundColor: markerColor ? SESSION_MARKER_COLOR_VALUES[markerColor] : SESSION_SELECTION_BAR_GRAY }]}
        />
    ) : null;

    return (
        <View
            ref={setRowRef}
            style={styles.sessionRowOuter}
            {...(Platform.OS === 'web'
                ? ({ dataSet: selected ? { srRel: 'true' } : { srStatic: 'true' } } as any)
                : null)}
        >
            {itemContent}
            {selectionBar}
        </View>
    );
});
