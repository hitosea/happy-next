import React from 'react';
import { View, Pressable, Platform, Animated } from 'react-native';
import { Text } from '@/components/StyledText';
import { useRouter } from 'expo-router';
import { Session } from '@/sync/storageTypes';
import { Ionicons } from '@expo/vector-icons';
import { getSessionAvatarId } from '@/utils/sessionUtils';
import { Avatar } from './Avatar';
import { Typography } from '@/constants/Typography';
import { StyleSheet } from 'react-native-unistyles';
import {
    COMPACT_DOT_SLOT_SIZE,
    COMPACT_LIST_INSET,
    CompactSessionRow,
    type AncestorTreeRail,
} from './CompactSessionRow';
import { SubsessionTreeBranch } from './SubsessionTreeBranch';
import { t } from '@/text';
import { ProjectGitStatus } from './ProjectGitStatus';
import { SessionRowFlash } from './SessionRowFlash';
import { getProjectHeaderFlashId, registerProjectHeader } from './sessionProjectLocate';
import { ProjectLabelText } from './ProjectLabelText';
import { SessionProjectGroup, useCollapsedSessionProjectGroups, useSessionProjectGroups } from '@/hooks/useSessionProjectGroups';
import { ActionMenuModal } from './ActionMenuModal';
import type { ActionMenuItem } from './ActionMenu';
import { hapticsLight } from './haptics';
import { buildProjectSettingsHref } from '@/utils/projectSettings';

// Tree-guide compact alignment: the 24px rail column sits at `left: 16` (exact same horizontal
// frame as the 24px project header icon and 24px dot slot).
const PROJECT_HEADER_INSET = COMPACT_LIST_INSET;
const PROJECT_AVATAR_SIZE = COMPACT_DOT_SLOT_SIZE;
const PROJECT_ANCESTOR_RAILS: readonly AncestorTreeRail[] = [
    { left: COMPACT_LIST_INSET, width: COMPACT_DOT_SLOT_SIZE },
];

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
    avatar,
    rightContent,
}: {
    projectGroup: SessionProjectGroup;
    collapsed: boolean;
    onToggle: () => void;
    onNewSession?: () => void;
    onProjectSettings?: () => void;
    avatar: React.ReactNode;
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


export function ActiveSessionsGroupCompact({ sessions, selectedSessionId, registerSessionRowRef, shared, pinned, byMachine, disconnected, subsessionChildrenByParentId }: ActiveSessionsGroupProps) {
    const styles = stylesheet;
    const projectGroups = useSessionProjectGroups(sessions, { byMachine, disconnected });
    const { collapsedGroups, toggleGroup } = useCollapsedSessionProjectGroups(
        projectGroups,
        selectedSessionId,
        subsessionChildrenByParentId,
    );
    // Stable, so folding one project does not re-render the others.
    const toggleGroupRef = React.useRef(toggleGroup);
    toggleGroupRef.current = toggleGroup;
    const handleToggleGroup = React.useCallback((collapseKey: string) => toggleGroupRef.current(collapseKey), []);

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
                            unindented
                        />
                        <SubsessionTreeBranch
                            parentSession={session}
                            childrenByParentId={subsessionChildrenByParentId}
                            selectedSessionId={selectedSessionId}
                            registerSessionRowRef={registerSessionRowRef}
                            compact
                            parentUnindented
                        />
                    </React.Fragment>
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
                    subsessionChildrenByParentId={subsessionChildrenByParentId}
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
    subsessionChildrenByParentId?: ReadonlyMap<string, Session[]>;
};

// One project's header and card. The groups are rebuilt whenever any listed session changes, so
// a project re-renders only when its own sessions, machines or label do — see `sameProjectSection`.
const ProjectSection = React.memo(function ProjectSection({ projectGroup, collapsed, onToggle, selectedSessionId, registerSessionRowRef, shared, subsessionChildrenByParentId }: ProjectSectionProps) {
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
    const projectSettingsMachineId = !shared && newSessionSource && !newSessionSource.accessLevel
        ? newSessionMetadata?.machineId
        : undefined;
    const projectSettingsPath = projectSettingsMachineId
        ? (newSessionMetadata?.worktreeBasePath || newSessionMetadata?.path)
        : undefined;
    const handleProjectSettings = projectSettingsMachineId && projectSettingsPath ? () => {
        router.push(buildProjectSettingsHref(projectSettingsMachineId, projectSettingsPath) as any);
    } : undefined;

    return (
        <View style={styles.projectSection}>
            <ProjectSectionHeader
                projectGroup={projectGroup}
                collapsed={collapsed}
                onToggle={handleToggle}
                onNewSession={handleNewSession}
                onProjectSettings={handleProjectSettings}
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
                        {flatSessions.map((session, index) => {
                            const isLastInProject = index === flatSessions.length - 1;
                            return (
                                <React.Fragment key={session.id}>
                                    <CompactSessionRow
                                        session={session}
                                        selected={selectedSessionId === session.id}
                                        registerSessionRowRef={registerSessionRowRef}
                                        isLastInProject={isLastInProject}
                                    />
                                    <SubsessionTreeBranch
                                        parentSession={session}
                                        childrenByParentId={subsessionChildrenByParentId}
                                        selectedSessionId={selectedSessionId}
                                        registerSessionRowRef={registerSessionRowRef}
                                        compact
                                        ancestorRails={isLastInProject ? undefined : PROJECT_ANCESTOR_RAILS}
                                    />
                                </React.Fragment>
                            );
                        })}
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
    if (prev.subsessionChildrenByParentId !== next.subsessionChildrenByParentId) {
        return false;
    }
    // The selection only matters to the projects it leaves or enters (or its nested subsessions).
    const selectionMoved = prev.selectedSessionId !== next.selectedSessionId;
    return !selectionMoved
        && prev.collapsed === next.collapsed
        && prev.onToggle === next.onToggle
        && prev.registerSessionRowRef === next.registerSessionRowRef
        && prev.shared === next.shared
        && sameProjectGroup(prev.projectGroup, next.projectGroup);
}
