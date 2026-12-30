import React from 'react';
import { View, Platform } from 'react-native';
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
import { ProjectSectionHeader } from './ProjectSectionHeader';
import { SessionProjectGroup, useCollapsedSessionProjectGroups, useSessionProjectGroups } from '@/hooks/useSessionProjectGroups';
import { buildProjectSettingsHref } from '@/utils/projectSettings';
import { sessionLastViewedAt } from '@/sync/sync';
import { getCollapsedSessionsScopeDot } from './sessionListScope';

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
    sectionHeaderLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        flex: 1,
        marginRight: 8,
    },
    // As wide as the avatar it stands in for.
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
        fontSize: Platform.select({ ios: 12, default: 13 }),
        lineHeight: Platform.select({ ios: 16, default: 18 }),
        letterSpacing: Platform.select({ ios: -0.08, default: 0.1 }),
        fontWeight: Platform.select({ ios: 'normal', default: '500' }),
        maxWidth: 140,
        textAlign: 'right',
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


export const ActiveSessionsGroupCompact = React.memo(function ActiveSessionsGroupCompact({ sessions, selectedSessionId, registerSessionRowRef, shared, pinned, byMachine, disconnected, subsessionChildrenByParentId }: ActiveSessionsGroupProps) {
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
                compact
                statusDot={collapsedStatusDot}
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
                    <View {...webStaticProps}>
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
