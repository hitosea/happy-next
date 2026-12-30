import React, { useCallback } from 'react';
import { View, Text, Pressable, Platform, ScrollView } from 'react-native';
import { Image } from 'expo-image';
import { useRouter, useLocalSearchParams, Stack } from 'expo-router';
import { Ionicons, MaterialCommunityIcons, FontAwesome6 } from '@expo/vector-icons';
import { Typography } from '@/constants/Typography';
import { Item } from '@/components/Item';
import { ItemGroup, type ItemGroupHeaderAction } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { Switch } from '@/components/Switch';
import { useSession, useSessionGitStatus, useSessionProjectGitStatus, useIsDataReady, useMachine, useScheduledTasks, storage } from '@/sync/storage';
import { gitStatusSync } from '@/sync/gitStatusSync';
import { isMachineOnline } from '@/utils/machineUtils';
import { compareSubsessions, getSessionParentId } from '@/components/subsessionTree';
import { formatScheduleSummary } from '@/components/scheduledTasks/scheduleDisplay';
import { getSessionLinkedScheduledTasks } from '@/utils/scheduledTaskSessions';
import {
    isScheduledTaskCompleted,
    isScheduledTaskInactive,
    partitionSessionScheduledTasks,
    partitionSessionSubsessions,
} from '@/utils/sessionInfoSections';
import { agentModelName, generateCopyTitle, getSessionName, useSessionStatus, formatOSPlatform, formatPathRelativeToHome, copySessionMetadata, copySessionModeSettings } from '@/utils/sessionUtils';
import { buildAppendSystemPrompt } from '@/sync/prompt/systemPrompt';
import { resolveResumeMcpServers } from '@/sync/mcp/sessionMcp';
import { canArchiveSession, canHibernateSession, isSessionArchived } from '@/utils/sessionLifecycle';
import { promptRenameSession } from '@/utils/sessionRename';
import * as Clipboard from 'expo-clipboard';
import { Modal } from '@/modal';
import { hapticsLight } from '@/components/haptics';
import { showCopiedToast, showToast } from '@/components/Toast';
import { sessionDelete, sessionHibernate, machineForkClaudeSession, machineForkGeminiSession, machineForkCodexSession, machineForkQoderSession, machineForkAntigravitySession, machineForkDeepSeekSession, machineSpawnNewSession, sessionSetNotificationsMuted, sessionUpdateMetadataFields } from '@/sync/ops';
import { leaveSharedSession } from '@/sync/apiSharing';
import { archiveAfterResume } from '@/sync/archiveSessionFromApp';
import { tryResumeSessionInPlace } from '@/sync/resumeSessionInPlace';
import { useDismissToHome } from '@/hooks/useDismissToHome';
import { pushWorktreeBranch, mergeWorktreeBranch, createWorktreePR, cleanupWorktree, cleanupWorkspace, getLocalBranches, getCurrentBranch } from '@/utils/worktreeOps';
import { getWorkspaceRepos } from '@/utils/workspaceRepos';
import { RepoSelector } from '@/components/RepoSelector';
import { ActionMenuModal } from '@/components/ActionMenuModal';
import { ActionMenuItem } from '@/components/ActionMenu';
import { buildReviewPrompt } from '@/utils/reviewPrompt';
import { sync } from '@/sync/sync';
import { useOpenTerminal } from '@/hooks/useOpenTerminal';
import { useSessionArchive } from '@/hooks/useSessionArchive';
import { useProjectDisplayName } from '@/hooks/useProjectDisplayName';
import { useSessionUpgrade } from '@/hooks/useSessionUpgrade';
import { useSessionResources } from '@/hooks/useSessionResources';
import { useUnistyles } from 'react-native-unistyles';
import { layout } from '@/components/layout';
import { t } from '@/text';
import { agentDisplayName, resolveAgentChoice, type AgentChoice } from '@/utils/agentChoice';
import { CodeView } from '@/components/CodeView';
import { Session } from '@/sync/storageTypes';
import { useHappyAction } from '@/hooks/useHappyAction';
import { getSessionCliUpgrade } from '@/utils/cliUpdate';
import { HappyError } from '@/utils/errors';
import { formatModelDisplay, resolveLocalModelDisplay, isModelFast, isScheduledTaskRunActive, isSessionNotificationsMuted, FAST_MODE_ICON_COLOR } from 'happy-wire';
import { HeaderActionButton, NativeMenu } from '@/components/NativeMenu';
import { EditSquareIcon } from '@/components/EditSquareIcon';
import { StatusDot } from '@/components/StatusDot';
import { SessionAgentCircleIcon } from '@/components/SessionAvatar';
import { SessionAvatarPicker } from '@/components/SessionAvatarPicker';
import { usePushToSession } from '@/hooks/useNavigateToSession';
import { buildProjectSettingsHref } from '@/utils/projectSettings';

type SessionInfoSection = 'cliUpgrade' | 'subsessions' | 'scheduledTasks' | 'sessionDetails';

function parseSessionInfoSection(raw: string | string[] | undefined): SessionInfoSection | null {
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (
        value === 'cliUpgrade'
        || value === 'subsessions'
        || value === 'scheduledTasks'
        || value === 'sessionDetails'
    ) {
        return value;
    }
    return null;
}

function SessionInfoContent({
    session,
    leavingRef,
    initialSection,
}: {
    session: Session;
    leavingRef: React.MutableRefObject<boolean>;
    initialSection: SessionInfoSection | null;
}) {
    const { theme } = useUnistyles();
    const router = useRouter();
    const pushToSession = usePushToSession();
    const dismissToHome = useDismissToHome();
    const listRef = React.useRef<ScrollView>(null);
    const sectionYRef = React.useRef<Partial<Record<SessionInfoSection, number>>>({});
    // Wait for the target section to mount (e.g. async scheduled tasks), then allow a brief
    // settle window while sections above finish measuring, and cancel immediately on user scroll.
    const pendingScrollRef = React.useRef<{
        section: SessionInfoSection;
        requestedAt: number;
        settleUntil: number | null;
    } | null>(null);
    const scrollToSection = React.useCallback((section: SessionInfoSection) => {
        const y = sectionYRef.current[section];
        if (y === undefined) return false;
        requestAnimationFrame(() => {
            listRef.current?.scrollTo({ y: Math.max(0, y - 12), animated: true });
        });
        return true;
    }, []);
    const registerSectionY = React.useCallback((section: SessionInfoSection, y: number) => {
        sectionYRef.current[section] = y;
        const pending = pendingScrollRef.current;
        if (!pending || pending.section !== section) return;
        const now = Date.now();
        if (pending.settleUntil === null) {
            if (now - pending.requestedAt > 5_000) {
                pendingScrollRef.current = null;
                return;
            }
            pending.settleUntil = now + 600;
            scrollToSection(section);
            return;
        }
        if (now > pending.settleUntil) {
            pendingScrollRef.current = null;
            return;
        }
        scrollToSection(section);
    }, [scrollToSection]);

    const [showArchivedSubsessions, setShowArchivedSubsessions] = React.useState(false);
    const [showInactiveScheduledTasks, setShowInactiveScheduledTasks] = React.useState(false);

    const lastSessionIdRef = React.useRef(session.id);
    React.useEffect(() => {
        if (lastSessionIdRef.current !== session.id) {
            lastSessionIdRef.current = session.id;
            sectionYRef.current = {};
            setShowArchivedSubsessions(false);
            setShowInactiveScheduledTasks(false);
        }
        if (!initialSection) {
            pendingScrollRef.current = null;
            return;
        }
        const now = Date.now();
        const scrolledImmediately = scrollToSection(initialSection);
        pendingScrollRef.current = {
            section: initialSection,
            requestedAt: now,
            settleUntil: scrolledImmediately ? now + 600 : null,
        };
    }, [initialSection, scrollToSection, session.id]);

    const handleScrollBeginDrag = React.useCallback(() => {
        pendingScrollRef.current = null;
    }, []);
    const [togglingNotificationsMuted, setTogglingNotificationsMuted] = React.useState(false);
    const notificationsMuted = isSessionNotificationsMuted(session);
    const handleToggleNotificationsMuted = React.useCallback(async (nextMuted: boolean) => {
        if (togglingNotificationsMuted) return;
        setTogglingNotificationsMuted(true);
        try {
            await sessionSetNotificationsMuted(session.id, nextMuted);
        } catch (error) {
            console.error('Failed to update session mute setting:', error);
            Modal.alert(t('common.error'), t('sessionInfo.muteNotificationsUpdateFailed'));
        } finally {
            setTogglingNotificationsMuted(false);
        }
    }, [session.id, togglingNotificationsMuted]);
    const [avatarExpandSignal, setAvatarExpandSignal] = React.useState(0);
    const handleHeroAvatarPress = useCallback(() => {
        hapticsLight();
        setAvatarExpandSignal((n) => n + 1);
        scrollToSection('sessionDetails');
    }, [scrollToSection]);
    const devModeEnabled = __DEV__;
    const sessionName = getSessionName(session);
    const sessionStatus = useSessionStatus(session);
    const parentSessionId = getSessionParentId(session);
    const parentSession = useSession(parentSessionId ?? '');
    const allSessionsMap = storage((state) => state.sessions);
    const childSubsessions = React.useMemo(() => {
        return Object.values(allSessionsMap)
            .filter((s) => getSessionParentId(s) === session.id)
            .sort(compareSubsessions);
    }, [allSessionsMap, session.id]);
    const subsessionPartition = React.useMemo(
        () => partitionSessionSubsessions(childSubsessions, showArchivedSubsessions),
        [childSubsessions, showArchivedSubsessions],
    );
    React.useEffect(() => {
        if (!subsessionPartition.hasArchived) setShowArchivedSubsessions(false);
    }, [subsessionPartition.hasArchived]);
    const isOwner = !session.accessLevel;
    const isAdmin = isOwner || session.accessLevel === 'admin';
    const machineId = session.metadata?.machineId;
    const machine = useMachine(machineId ?? '');
    const canAccessViaDaemon = isOwner && Boolean(machine && isMachineOnline(machine));
    const showRepository = isAdmin && !!session.metadata?.path && (sessionStatus.isConnected || canAccessViaDaemon);
    const projectSettingsMachineId = session.metadata?.machineId;
    const projectSettingsPath = session.metadata?.worktreeBasePath || session.metadata?.path;
    const canOpenProjectSettings = isAdmin && Boolean(projectSettingsMachineId && session.metadata?.path && projectSettingsPath);
    const projectSettingsName = useProjectDisplayName(projectSettingsMachineId, projectSettingsPath, {
        homeDir: session.metadata?.homeDir,
    });
    const sessionResources = useSessionResources(session.id);
    const resourceCount = sessionResources.resources.length;
    const projectGitStatus = useSessionProjectGitStatus(session.id);
    const sessionGitStatus = useSessionGitStatus(session.id);
    const gitStatus = projectGitStatus ?? sessionGitStatus;

    React.useEffect(() => {
        if (!showRepository) return;
        if (!canAccessViaDaemon && session.hibernated) return;
        gitStatusSync.invalidateIfStale(session.id, 15_000);
    }, [session.id, showRepository, canAccessViaDaemon, session.hibernated]);
    const isSharedSession = !isOwner;
    const localModelDisplay = React.useMemo(() => resolveLocalModelDisplay(session.modelMode), [session.modelMode]);
    const modelDisplay = React.useMemo(() => {
        const cliModel = session.metadata?.model;
        const cliEffort = session.metadata?.reasoningEffort;
        const cliLabel = formatModelDisplay(agentModelName(session.metadata, cliModel), cliEffort);

        const localLabel = formatModelDisplay(agentModelName(session.metadata, localModelDisplay.model), localModelDisplay.reasoningEffort);

        let text: string | null;
        if (cliLabel && localLabel && cliLabel !== localLabel) {
            text = `${cliLabel} → ${localLabel}`;
        } else {
            text = cliLabel || localLabel;
        }
        if (!text) return null;

        const fast = session.fastMode === true || isModelFast(cliModel) || isModelFast(localModelDisplay.model);
        return { text, fast };
    }, [localModelDisplay.model, localModelDisplay.reasoningEffort, session.metadata?.model, session.metadata?.reasoningEffort, session.metadata?.models, session.fastMode]);
    const geminiSessionId = session.metadata?.flavor === 'gemini' ? session.id : undefined;
    
    // The machine's daemon runs a newer CLI than this live session: the session can restart on it
    const isUpgradeAvailable = !!getSessionCliUpgrade(session, machine);
    const scheduledTaskMeta = session.metadata?.scheduledTask;
    const allScheduledTasks = useScheduledTasks();
    const [sessionScheduledTasksLoaded, setSessionScheduledTasksLoaded] = React.useState(false);
    const linkedScheduledTasks = React.useMemo(
        () => getSessionLinkedScheduledTasks(session, allScheduledTasks),
        [session, allScheduledTasks],
    );
    const missingOriginScheduledTask = Boolean(
        scheduledTaskMeta
        && !linkedScheduledTasks.some((task) => task.id === scheduledTaskMeta.taskId),
    );
    const canCreateScheduledTask = isOwner && Boolean(session.metadata?.machineId && session.metadata?.path);
    const hasScheduledTasks = linkedScheduledTasks.length > 0 || missingOriginScheduledTask;
    const scheduledTaskPartition = React.useMemo(
        () => partitionSessionScheduledTasks(linkedScheduledTasks, showInactiveScheduledTasks, {
            missingOriginTask: missingOriginScheduledTask,
            scheduledTasksLoaded: sessionScheduledTasksLoaded,
        }),
        [linkedScheduledTasks, showInactiveScheduledTasks, missingOriginScheduledTask, sessionScheduledTasksLoaded],
    );
    React.useEffect(() => {
        if (!scheduledTaskPartition.hasInactive) setShowInactiveScheduledTasks(false);
    }, [scheduledTaskPartition.hasInactive]);

    React.useEffect(() => {
        if (!isOwner) return;
        let cancelled = false;
        setSessionScheduledTasksLoaded(false);
        void sync.refreshScheduledTasksForSession(session.id, scheduledTaskMeta?.taskId)
            .catch(() => {})
            .finally(() => {
                if (!cancelled) setSessionScheduledTasksLoaded(true);
            });
        return () => {
            cancelled = true;
        };
    }, [isOwner, session.id, scheduledTaskMeta?.taskId]);

    const copyValue = useCallback(async (value: string) => {
        await Clipboard.setStringAsync(value);
        hapticsLight(); showCopiedToast();
    }, []);

    const handleNewSession = useCallback(() => {
        const params = new URLSearchParams();
        const machineId = session.metadata?.machineId;
        const path = session.metadata?.path;
        if (machineId) params.set('machineId', machineId);
        if (path) params.set('path', path);
        const query = params.toString();
        router.push(query ? `/new?${query}` : '/new');
    }, [router, session.metadata?.machineId, session.metadata?.path]);

    const handleCreateScheduledTask = useCallback(() => {
        router.push(`/new?mode=schedule&reuseSessionId=${encodeURIComponent(session.id)}`);
    }, [router, session.id]);

    const scheduledTaskHeaderActions = React.useMemo<ItemGroupHeaderAction[]>(() => {
        const actions: ItemGroupHeaderAction[] = [];
        if (scheduledTaskPartition.hasInactive) {
            actions.push({
                label: t('scheduledTasks.inactiveToggle', { count: scheduledTaskPartition.inactiveCount }),
                highlighted: showInactiveScheduledTasks,
                onPress: () => setShowInactiveScheduledTasks((value) => !value),
            });
        }
        if (hasScheduledTasks && canCreateScheduledTask) {
            actions.push({
                label: t('common.create'),
                icon: (
                    <Ionicons
                        name="add"
                        size={Platform.select({ ios: 15, default: 16 })}
                        color={theme.colors.groupped.sectionTitle}
                    />
                ),
                onPress: handleCreateScheduledTask,
            });
        }
        return actions;
    }, [
        canCreateScheduledTask,
        handleCreateScheduledTask,
        hasScheduledTasks,
        scheduledTaskPartition.hasInactive,
        scheduledTaskPartition.inactiveCount,
        showInactiveScheduledTasks,
        theme.colors.groupped.sectionTitle,
    ]);

    const handleOpenProjectSettings = useCallback(() => {
        if (!projectSettingsMachineId || !projectSettingsPath) return;
        router.push(buildProjectSettingsHref(projectSettingsMachineId, projectSettingsPath) as any);
    }, [projectSettingsMachineId, projectSettingsPath, router]);

    const { openSession } = useOpenTerminal();
    const handleOpenTerminal = useCallback(() => {
        openSession(session);
    }, [openSession, session]);

    const handleCopyMetadata = useCallback(async () => {
        if (!session?.metadata) return;
        try {
            await Clipboard.setStringAsync(JSON.stringify(session.metadata, null, 2));
            hapticsLight(); showCopiedToast();
        } catch (error) {
            Modal.alert(t('common.error'), t('sessionInfo.failedToCopyMetadata'));
        }
    }, [session]);

    // Every id the session goes by, Happy Next's first; a tap copies one, a long press offers them all
    const sessionIds = React.useMemo(() => {
        const metadata = session.metadata;
        const ids: { label: string; value: string; failed: string; color: string }[] = [
            { label: t('sessionInfo.happySessionId'), value: session.id, failed: t('sessionInfo.failedToCopySessionId'), color: '#007AFF' },
        ];
        const add = (value: string | null | undefined, label: string, failed: string, color = '#9C27B0') => {
            if (value) ids.push({ label, value, failed, color });
        };
        add(metadata?.claudeSessionId, t('sessionInfo.claudeCodeSessionId'), t('sessionInfo.failedToCopyClaudeCodeSessionId'));
        add(metadata?.codexSessionId, t('sessionInfo.codexSessionId'), t('sessionInfo.failedToCopyCodexSessionId'));
        add(geminiSessionId, t('sessionInfo.geminiSessionId'), t('sessionInfo.failedToCopyGeminiSessionId'));
        add(metadata?.qoderSessionId, t('sessionInfo.qoderSessionId'), t('sessionInfo.failedToCopyQoderSessionId'));
        add(metadata?.antigravitySessionId, t('sessionInfo.antigravitySessionId'), t('sessionInfo.failedToCopyAntigravitySessionId'));
        add(metadata?.deepseekSessionId, t('sessionInfo.deepseekSessionId'), t('sessionInfo.failedToCopyDeepSeekSessionId'), '#4D6BFE');
        return ids;
    }, [session.id, session.metadata, geminiSessionId]);

    const copySessionIdText = useCallback(async (text: string, failed: string) => {
        try {
            await Clipboard.setStringAsync(text);
            hapticsLight(); showCopiedToast();
        } catch (error) {
            Modal.alert(t('common.error'), failed);
        }
    }, []);

    const [sessionIdMenuVisible, setSessionIdMenuVisible] = React.useState(false);
    const sessionIdMenuItems = React.useMemo<ActionMenuItem[]>(() => [
        ...sessionIds.map((id) => ({
            label: t('sessionInfo.copyNamed', { name: id.label }),
            onPress: () => { setSessionIdMenuVisible(false); copySessionIdText(id.value, id.failed); },
        })),
        ...(sessionIds.length > 1 ? [{
            label: t('sessionInfo.copyAllSessionIds'),
            onPress: () => {
                setSessionIdMenuVisible(false);
                copySessionIdText(sessionIds.map((id) => `${id.label}: ${id.value}`).join('\n'), t('sessionInfo.failedToCopySessionId'));
            },
        }] : []),
    ], [sessionIds, copySessionIdText]);

    // Worktree state: unified multi-repo + legacy single-repo support
    const workspaceRepos = getWorkspaceRepos(session.metadata);
    const [selectedRepoIndex, setSelectedRepoIndex] = React.useState(0);
    const selectedRepo = workspaceRepos[selectedRepoIndex];
    const isWorktree = workspaceRepos.length > 0;
    const isMultiRepo = workspaceRepos.length > 1;
    const worktreeMachineId = session.metadata?.machineId;
    const worktreeBranch = selectedRepo?.branchName;
    const worktreeBasePath = selectedRepo?.basePath;
    const worktreePath = selectedRepo?.path;

    const navigateHome = useCallback(() => {
        router.dismissAll();
    }, [router]);

    // Set once archiving succeeds: the archived lifecycle reaches storage only with the next
    // metadata update, and until then a stopped Codex session still reads as archivable.
    const [archived, setArchived] = React.useState(false);

    // Success - stay on this page: an archived session offers delete here.
    const { archiving: archivingSession, archive: handleArchiveSession, archiveMenu } = useSessionArchive(session, {
        onArchived: () => setArchived(true),
    });

    const [hibernatingSession, setHibernatingSession] = React.useState(false);
    const hibernatingRef = React.useRef(false);
    const isSessionBusyForHibernate = sessionStatus.state === 'thinking'
        || sessionStatus.state === 'awaiting'
        || sessionStatus.state === 'permission_required';
    const handleHibernateSession = useCallback(async () => {
        if (hibernatingRef.current) return;
        const latestSession = storage.getState().sessions[session.id] ?? session;
        if (latestSession.hibernated) return;
        if (latestSession.thinking || isSessionBusyForHibernate) {
            Modal.alert(t('sessionInfo.hibernateSession'), t('sessionInfo.hibernateSessionBusy'));
            return;
        }
        hibernatingRef.current = true;
        setHibernatingSession(true);
        try {
            const result = await sessionHibernate(session.id);
            if (result.ok) {
                hapticsLight();
                showToast(t('sessionInfo.sessionHibernated'), { icon: 'moon' });
                if (!storage.getState().sessions[session.id]?.hibernated) {
                    void sync.refreshSessions().catch(() => {});
                }
                return;
            }
            if (result.reason === 'busy') {
                Modal.alert(t('sessionInfo.hibernateSession'), t('sessionInfo.hibernateSessionBusy'));
                return;
            }
            if (result.unsupported) {
                Modal.alert(t('sessionInfo.hibernateSession'), t('sessionInfo.hibernateSessionUnsupported'));
                return;
            }
            Modal.alert(t('common.error'), t('sessionInfo.hibernateSessionFailed'));
        } catch {
            Modal.alert(t('common.error'), t('sessionInfo.hibernateSessionFailed'));
        } finally {
            hibernatingRef.current = false;
            setHibernatingSession(false);
        }
    }, [isSessionBusyForHibernate, session]);

    // Use HappyAction for deletion - it handles errors automatically
    const [deletingSession, performDelete] = useHappyAction(async () => {
        // The session leaves storage before the request returns; keep showing it until we are gone.
        leavingRef.current = true;
        const result = await sessionDelete(session.id);
        if (!result.success) {
            leavingRef.current = false;
            throw new HappyError(result.message || t('sessionInfo.failedToDeleteSession'), false);
        }
        // Success - nothing is left to show here, so go back to the list.
        navigateHome();
    });

    const handleDeleteSession = useCallback(() => {
        Modal.alert(
            t('sessionInfo.deleteSession'),
            t('sessionInfo.deleteSessionWarning'),
            [
                { text: t('common.cancel'), style: 'cancel' },
                {
                    text: t('sessionInfo.deleteSession'),
                    style: 'destructive',
                    onPress: performDelete
                }
            ]
        );
    }, [performDelete]);

    const [leavingSharedSession, performLeaveSharedSession] = useHappyAction(async () => {
        const credentials = sync.getCredentials();
        if (!credentials) {
            throw new HappyError(t('common.error'), false);
        }

        await leaveSharedSession(credentials, session.id);
        storage.getState().removeSharedSession(session.id);
        // Leaving takes my marks on it along, as deleting does.
        sync.clearSessionAppearance(session.id);
        navigateHome();
    });

    const handleLeaveSharedSession = useCallback(() => {
        Modal.alert(
            t('sessionInfo.leaveSharedSession'),
            t('sessionInfo.leaveSharedSessionConfirm'),
            [
                { text: t('common.cancel'), style: 'cancel' },
                {
                    text: t('sessionInfo.leaveSharedSession'),
                    style: 'destructive',
                    onPress: performLeaveSharedSession
                }
            ]
        );
    }, [performLeaveSharedSession]);

    const [forkingSession, setForkingSession] = React.useState(false);
    const handleForkSession = useCallback(async () => {
        if (forkingSession) return;
        const flavor = session.metadata?.flavor;
        const claudeSessionId = session.metadata?.claudeSessionId;
        const codexSessionId = session.metadata?.codexSessionId;
        const antigravitySessionId = session.metadata?.antigravitySessionId;
        const deepseekSessionId = session.metadata?.deepseekSessionId;
        const qoderSessionId = session.metadata?.qoderSessionId;
        const machineId = session.metadata?.machineId;
        const directory = session.metadata?.path;

        const hasForkableId = claudeSessionId || flavor === 'gemini' || codexSessionId || qoderSessionId || antigravitySessionId || deepseekSessionId;
        if (!hasForkableId || !directory || !machineId) return;

        const isOnline = session.active;
        const provider = agentDisplayName(flavor, session.metadata?.qoderBuild);
        const confirmTitle = isOnline ? t('sessionHistory.copyConfirmTitle') : t('sessionHistory.resumeConfirmTitle');
        const confirmMessage = isOnline ? t('sessionHistory.copyConfirmMessage', { provider }) : t('sessionHistory.resumeConfirmMessage', { provider });
        const confirmed = await Modal.confirm(confirmTitle, confirmMessage, {
            confirmText: t('common.continue'),
            cancelText: t('common.cancel'),
        });
        if (!confirmed) return;

        setForkingSession(true);
        try {
            // Resuming a disconnected or archived session revives the original sessionId in place
            // when supported; copying an online session always forks into a new session.
            if (!isOnline) {
                const inPlace = await tryResumeSessionInPlace(session);
                if (inPlace.status === 'resumed') {
                    dismissToHome();
                    router.push(`/session/${inPlace.sessionId}`);
                    return;
                }
                if (inPlace.status === 'error') {
                    Modal.alert(
                        t('common.error'),
                        inPlace.reason === 'directory_not_found'
                            ? t('claudeHistory.directoryNotFound')
                            : inPlace.message || t('claudeHistory.resumeFailed'),
                    );
                    return;
                }
            }

            const originalTitle = session.metadata?.summary?.text || getSessionName(session);
            let sessionTitle = originalTitle;
            if (isOnline) {
                sessionTitle = generateCopyTitle(originalTitle);
            }

            let resumeSessionId: string | undefined;
            let agent: 'claude' | 'codex' | 'gemini' | 'antigravity' | 'deepseek' | 'qoder' = 'claude';

            if (flavor === 'gemini') {
                const forkResult = await machineForkGeminiSession(machineId, session.id);
                if (!forkResult.success || !forkResult.newSessionId) {
                    Modal.alert(t('common.error'), forkResult.errorMessage || t('claudeHistory.resumeFailed'));
                    return;
                }
                resumeSessionId = forkResult.newSessionId;
                agent = 'gemini';
            } else if (flavor === 'codex' && codexSessionId) {
                const forkResult = await machineForkCodexSession(machineId, codexSessionId, { restoreArchived: !isOnline });
                if (!forkResult.success || !forkResult.newFilePath) {
                    Modal.alert(t('common.error'), forkResult.errorMessage || t('claudeHistory.resumeFailed'));
                    return;
                }
                resumeSessionId = forkResult.newFilePath;
                agent = 'codex';
            } else if (flavor === 'qoder' && qoderSessionId) {
                const forkResult = await machineForkQoderSession(machineId, qoderSessionId, directory, session.metadata?.qoderBuild);
                if (!forkResult.success || !forkResult.newSessionId) {
                    Modal.alert(t('common.error'), forkResult.errorMessage || t('claudeHistory.resumeFailed'));
                    return;
                }
                resumeSessionId = forkResult.newSessionId;
                agent = 'qoder';
            } else if (flavor === 'antigravity' && antigravitySessionId) {
                const forkResult = await machineForkAntigravitySession(machineId, antigravitySessionId);
                if (!forkResult.success || !forkResult.newSessionId) {
                    Modal.alert(t('common.error'), forkResult.errorMessage || t('claudeHistory.resumeFailed'));
                    return;
                }
                resumeSessionId = forkResult.newSessionId;
                agent = 'antigravity';
            } else if (flavor === 'deepseek' && deepseekSessionId) {
                const forkResult = await machineForkDeepSeekSession(machineId, deepseekSessionId);
                if (!forkResult.success || !forkResult.newSessionId) {
                    Modal.alert(t('common.error'), forkResult.errorMessage || t('claudeHistory.resumeFailed'));
                    return;
                }
                resumeSessionId = forkResult.newSessionId;
                agent = 'deepseek';
            } else if (claudeSessionId) {
                const forkResult = await machineForkClaudeSession(machineId, claudeSessionId);
                if (!forkResult.success || !forkResult.newSessionId) {
                    Modal.alert(t('common.error'), forkResult.errorMessage || t('claudeHistory.resumeFailed'));
                    return;
                }
                resumeSessionId = forkResult.newSessionId;
                agent = 'claude';
            } else {
                return;
            }

            const mcpServers = await resolveResumeMcpServers(session.metadata?.externalContext);
            const result = await machineSpawnNewSession({
                machineId,
                directory,
                approvedNewDirectoryCreation: false,
                agent,
                qoderBuild: session.metadata?.qoderBuild,
                resumeSessionId,
                sessionTitle,
                forkedFrom: { sessionId: session.id, title: originalTitle, contextWindowSize: session.agentState?.contextWindowSize ?? undefined },
                appendSystemPrompt: buildAppendSystemPrompt(session.metadata?.externalContext),
                ...(mcpServers?.length ? { mcpServers } : {}),
                skipForkSession: true,
            });
            if (result.type === 'requestToApproveDirectoryCreation') {
                Modal.alert(t('common.error'), t('claudeHistory.directoryNotFound'));
                return;
            }
            if (result.type === 'error') {
                Modal.alert(t('common.error'), result.errorMessage || t('claudeHistory.resumeFailed'));
                return;
            }
            if (result.type === 'success') {
                await sync.refreshSessions();
                await copySessionMetadata(session, result.sessionId).catch(e => console.warn('copySessionMetadata failed:', e));
                copySessionModeSettings(session, result.sessionId);
                // A resume takes the original's place, which is archived, so back leads to the list
                // rather than through the original's info and chat; a copy keeps its original behind.
                if (!isOnline) {
                    archiveAfterResume(session);
                    dismissToHome();
                }
                router.push(`/session/${result.sessionId}`);
            }
        } catch (error) {
            console.error('Failed to fork session', error);
            Modal.alert(t('common.error'), t('claudeHistory.resumeFailed'));
        } finally {
            setForkingSession(false);
        }
    }, [session, forkingSession, router, dismissToHome]);

    // Short enough to sit at the right of a row: today's time alone, else the date and time
    const formatShortDate = useCallback((timestamp: number) => {
        const date = new Date(timestamp);
        const time = date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
        if (date.toDateString() === new Date().toDateString()) return time;
        const sameYear = date.getFullYear() === new Date().getFullYear();
        return `${date.toLocaleDateString(undefined, { month: 'numeric', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) })} ${time}`;
    }, []);

    const handleRenameSession = useCallback(() => promptRenameSession(session), [session]);

    const { upgrading: isUpgrading, upgrade: handleUpgradeSession } = useSessionUpgrade(session);

    const [pushingBranch, handlePushBranch] = useHappyAction(async () => {
        if (!worktreeMachineId || !worktreeBranch || !worktreePath) return;
        const confirmed = await Modal.confirm(
            t('sessionInfo.worktree.pushBranch'),
            t('sessionInfo.worktree.pushConfirm', { branch: worktreeBranch })
        );
        if (!confirmed) return;
        const result = await pushWorktreeBranch(worktreeMachineId, worktreePath, worktreeBranch);
        if (!result.success) {
            throw new HappyError(result.error || t('sessionInfo.worktree.pushFailed'), false);
        }
        Modal.alert(t('common.success'), t('sessionInfo.worktree.pushSuccess', { branch: worktreeBranch }));
    });

    // Shared branch picker state for merge & PR
    const [branchPickerVisible, setBranchPickerVisible] = React.useState(false);
    const [branchPickerTitle, setBranchPickerTitle] = React.useState('');
    const [branchPickerItems, setBranchPickerItems] = React.useState<ActionMenuItem[]>([]);

    const showBranchPicker = React.useCallback(async (
        title: string,
        onSelect: (branch: string) => void,
    ) => {
        if (!worktreeMachineId || !worktreeBranch || !worktreeBasePath) return;
        const [branches, current] = await Promise.all([
            getLocalBranches(worktreeMachineId, worktreeBasePath),
            getCurrentBranch(worktreeMachineId, worktreeBasePath),
        ]);
        const candidates = branches.filter(b => b !== worktreeBranch);
        if (candidates.length === 0) {
            throw new HappyError(t('sessionInfo.worktree.mergeFailed'), false);
        }
        setBranchPickerTitle(title);
        setBranchPickerItems(candidates.map(branch => ({
            label: branch,
            selected: branch === current,
            onPress: () => {
                setBranchPickerVisible(false);
                onSelect(branch);
            },
        })));
        setBranchPickerVisible(true);
    }, [worktreeMachineId, worktreeBranch, worktreeBasePath]);

    // Create PR with branch selection
    const [creatingPR, setCreatingPR] = React.useState(false);

    const doCreatePR = React.useCallback(async (baseBranch: string) => {
        if (!worktreeMachineId || !worktreeBranch || !worktreePath) return;
        try {
            const sessionTitle = session.metadata?.summary?.text || getSessionName(session);
            const confirmed = await Modal.confirm(
                t('sessionInfo.worktree.createPR'),
                t('sessionInfo.worktree.createPRConfirmTarget', { branch: worktreeBranch, target: baseBranch })
            );
            if (!confirmed) return;
            setCreatingPR(true);
            try {
                const result = await createWorktreePR(worktreeMachineId, worktreePath, worktreeBranch, sessionTitle, baseBranch);
                if (!result.success) {
                    if (result.error === 'gh_not_installed') {
                        Modal.alert(t('common.error'), t('sessionInfo.worktree.ghNotInstalled'));
                        return;
                    }
                    Modal.alert(t('common.error'), result.error || t('sessionInfo.worktree.createPRFailed'));
                    return;
                }
                // Persist PR URL in session metadata
                if (result.prUrl && session.metadata) {
                    try {
                        if (isMultiRepo && session.metadata.workspaceRepos) {
                            // Update the specific repo's prUrl in the workspaceRepos array
                            const updatedRepos = session.metadata.workspaceRepos.map((r, i) =>
                                i === selectedRepoIndex ? { ...r, prUrl: result.prUrl } : r
                            );
                            await sessionUpdateMetadataFields(
                                session.id,
                                session.metadata,
                                { workspaceRepos: updatedRepos },
                                session.metadataVersion
                            );
                        } else {
                            await sessionUpdateMetadataFields(
                                session.id,
                                session.metadata,
                                { worktreePrUrl: result.prUrl },
                                session.metadataVersion
                            );
                        }
                    } catch (e) {
                        console.warn('Failed to save PR URL to metadata:', e);
                    }
                }
                Modal.alert(t('common.success'), t('sessionInfo.worktree.createPRSuccess', { url: result.prUrl || '' }));
            } finally {
                setCreatingPR(false);
            }
        } catch (e) {
            setCreatingPR(false);
            Modal.alert(t('common.error'), t('sessionInfo.worktree.createPRFailed'));
        }
    }, [worktreeMachineId, worktreeBranch, worktreePath, session, isMultiRepo, selectedRepoIndex]);

    const handleCreatePR = React.useCallback(async () => {
        if (!worktreeMachineId || !worktreeBranch || !worktreePath) return;
        await showBranchPicker(t('sessionInfo.worktree.selectPRBase'), doCreatePR);
    }, [worktreeMachineId, worktreeBranch, worktreePath, showBranchPicker, doCreatePR]);

    // Merge branch with branch selection
    const [mergingBranch, setMergingBranch] = React.useState(false);

    const doMergeBranch = React.useCallback(async (targetBranch: string) => {
        if (!worktreeMachineId || !worktreeBranch || !worktreeBasePath) return;
        try {
            const confirmed = await Modal.confirm(
                t('sessionInfo.worktree.mergeBranch'),
                t('sessionInfo.worktree.mergeConfirmTarget', { branch: worktreeBranch, target: targetBranch })
            );
            if (!confirmed) return;
            setMergingBranch(true);
            try {
                const result = await mergeWorktreeBranch(worktreeMachineId, worktreeBasePath, worktreeBranch, targetBranch);
                if (!result.success) {
                    if (result.hasConflicts) {
                        Modal.alert(t('common.error'), t('sessionInfo.worktree.mergeConflicts'));
                        return;
                    }
                    Modal.alert(t('common.error'), result.error || t('sessionInfo.worktree.mergeFailed'));
                    return;
                }
                Modal.alert(t('common.success'), t('sessionInfo.worktree.mergeSuccess'));
            } finally {
                setMergingBranch(false);
            }
        } catch (e) {
            setMergingBranch(false);
            Modal.alert(t('common.error'), t('sessionInfo.worktree.mergeFailed'));
        }
    }, [worktreeMachineId, worktreeBranch, worktreeBasePath]);

    const handleMergeBranch = React.useCallback(async () => {
        if (!worktreeMachineId || !worktreeBranch || !worktreeBasePath) return;
        await showBranchPicker(t('sessionInfo.worktree.selectMergeTarget'), doMergeBranch);
    }, [worktreeMachineId, worktreeBranch, worktreeBasePath, showBranchPicker, doMergeBranch]);

    // Cleanup worktree menu
    const [cleanupMenuVisible, setCleanupMenuVisible] = React.useState(false);
    const [cleaningUp, setCleaningUp] = React.useState(false);

    const doCleanupWorktree = React.useCallback(async (deleteBranch: boolean) => {
        if (!worktreeMachineId) return;
        setCleaningUp(true);
        try {
            if (isMultiRepo && session.metadata?.workspacePath) {
                const result = await cleanupWorkspace(worktreeMachineId, session.metadata.workspacePath, workspaceRepos, deleteBranch);
                if (!result.success) {
                    Modal.alert(t('common.error'), result.errors.join('\n') || t('sessionInfo.worktree.cleanupFailed'));
                    return;
                }
                Modal.alert(t('common.success'), t('sessionInfo.worktree.cleanupSuccess'));
            } else {
                if (!worktreeBranch || !worktreeBasePath) return;
                const result = await cleanupWorktree(worktreeMachineId, worktreeBasePath, worktreeBranch, deleteBranch);
                if (!result.success) {
                    Modal.alert(t('common.error'), result.error || t('sessionInfo.worktree.cleanupFailed'));
                    return;
                }
                if (result.error) {
                    // Partial success (worktree removed but branch deletion failed)
                    Modal.alert(t('common.success'), result.error);
                } else {
                    Modal.alert(t('common.success'), t('sessionInfo.worktree.cleanupSuccess'));
                }
            }
        } catch (e) {
            Modal.alert(t('common.error'), t('sessionInfo.worktree.cleanupFailed'));
        } finally {
            setCleaningUp(false);
        }
    }, [worktreeMachineId, worktreeBranch, worktreeBasePath, isMultiRepo, workspaceRepos, session.metadata?.workspacePath]);

    const handleCleanupWorktree = React.useCallback(() => {
        setCleanupMenuVisible(true);
    }, []);

    // Review agent selection menu
    const [reviewMenuVisible, setReviewMenuVisible] = React.useState(false);
    const [requestingReview, setRequestingReview] = React.useState(false);

    const doRequestReview = React.useCallback(async (agentChoice: AgentChoice) => {
        if (!worktreeMachineId || !worktreeBranch || !worktreePath) return;
        const prUrl = selectedRepo?.prUrl;
        if (!prUrl) return;

        const { agent, qoderBuild } = resolveAgentChoice(agentChoice);
        setRequestingReview(true);
        try {
            // Spawn review session in same worktree
            const originalTitle = session.metadata?.summary?.text || getSessionName(session);
            const result = await machineSpawnNewSession({
                machineId: worktreeMachineId,
                directory: worktreePath,
                approvedNewDirectoryCreation: false,
                agent,
                qoderBuild,
                sessionTitle: `Review: ${originalTitle}`,
                worktreeBasePath,
                worktreeBranchName: worktreeBranch,
            });
            if (result.type === 'error') {
                Modal.alert(t('common.error'), result.errorMessage || t('sessionInfo.worktree.reviewSpawnFailed'));
                return;
            }
            if (result.type !== 'success') {
                Modal.alert(t('common.error'), t('sessionInfo.worktree.reviewSpawnFailed'));
                return;
            }

            await sync.refreshSessions();

            // Link review session back to the original session
            const reviewSession = storage.getState().sessions[result.sessionId];
            if (reviewSession?.metadata) {
                try {
                    await sessionUpdateMetadataFields(
                        result.sessionId,
                        reviewSession.metadata,
                        { reviewOfSessionId: session.id, worktreePrUrl: prUrl },
                        reviewSession.metadataVersion
                    );
                } catch (e) {
                    console.warn('Failed to set reviewOfSessionId on review session:', e);
                }
            }

            // Send review prompt as first message
            const reviewPrompt = buildReviewPrompt(prUrl, worktreeBranch, agentChoice);
            await sync.sendMessage(result.sessionId, reviewPrompt);

            // Navigate to the review session
            router.push(`/session/${result.sessionId}`);
        } catch (e) {
            Modal.alert(t('common.error'), t('sessionInfo.worktree.reviewSpawnFailed'));
        } finally {
            setRequestingReview(false);
        }
    }, [worktreeMachineId, worktreeBranch, worktreePath, worktreeBasePath, session, router, selectedRepo]);

    const reviewMenuItems = React.useMemo<ActionMenuItem[]>(() => [
            {
                label: 'Claude',
                onPress: () => { setReviewMenuVisible(false); doRequestReview('claude'); },
            },
            {
                label: 'Codex',
                onPress: () => { setReviewMenuVisible(false); doRequestReview('codex'); },
            },
            {
                label: 'Antigravity',
                onPress: () => { setReviewMenuVisible(false); doRequestReview('antigravity'); },
            },
            {
                label: 'DeepSeek',
                onPress: () => { setReviewMenuVisible(false); doRequestReview('deepseek'); },
            },
            {
                label: 'Qoder',
                onPress: () => { setReviewMenuVisible(false); doRequestReview('qoder'); },
            },
            {
                label: 'Qoder CN',
                onPress: () => { setReviewMenuVisible(false); doRequestReview('qodercn'); },
            },
            {
                label: 'Gemini',
                onPress: () => { setReviewMenuVisible(false); doRequestReview('gemini'); },
            },
    ], [doRequestReview]);

    const handleRequestReview = React.useCallback(() => {
        if (!selectedRepo?.prUrl) {
            Modal.alert(t('common.error'), t('sessionInfo.worktree.reviewNoPR'));
            return;
        }
        setReviewMenuVisible(true);
    }, [selectedRepo?.prUrl]);

    return (
        <>
            <Stack.Screen
                options={{
                    headerRight: () => (
                        <HeaderActionButton
                            onPress={handleRenameSession}
                            hitSlop={10}
                            style={{ width: 38, height: 38, alignItems: 'center', justifyContent: 'center' }}
                        >
                            <EditSquareIcon size={24} color={theme.colors.header.tint} />
                        </HeaderActionButton>
                    ),
                }}
            />
            <ItemList ref={listRef} onScrollBeginDrag={handleScrollBeginDrag}>
                {/* Session Header */}
                <View style={{ maxWidth: layout.maxWidth, alignSelf: 'center', width: '100%' }}>
                    <View style={{ alignItems: 'center', paddingVertical: 24, marginBottom: 8, marginTop: 16 }}>
                        <Pressable
                            onPress={isOwner ? handleHeroAvatarPress : undefined}
                            disabled={!isOwner}
                            accessibilityRole="button"
                            accessibilityLabel={t('sessionInfo.avatar')}
                        >
                            <SessionAgentCircleIcon
                                sessionId={session.id}
                                flavor={session.metadata?.flavor}
                                size={80}
                                connected={sessionStatus.isConnected}
                                sessionIcon={session.metadata?.sessionIcon}
                            />
                        </Pressable>
                        <Pressable onPress={handleRenameSession} style={{ marginTop: 12, paddingHorizontal: 16 }}>
                            <Text style={{
                                fontSize: 20,
                                fontWeight: '600',
                                textAlign: 'center',
                                color: theme.colors.text,
                                ...Typography.default('semiBold')
                            }}>
                                {sessionName}
                            </Text>
                        </Pressable>
                        <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 8 }}>
                            <StatusDot color={sessionStatus.statusDotColor} isPulsing={sessionStatus.isPulsing} size={10} style={{ marginRight: 4 }} />
                            <Text style={{
                                fontSize: 15,
                                color: sessionStatus.statusColor,
                                fontWeight: '500',
                                ...Typography.default()
                            }}>
                                {session.hibernated && sessionStatus.state === 'waiting'
                                    ? t('status.onlineHibernated')
                                    : sessionStatus.statusText}
                            </Text>
                        </View>
                    </View>
                </View>

                {/* CLI Upgrade Available - shown when machine has newer CLI than live session (or while an upgrade is in flight) */}
                {(isUpgradeAvailable || isUpgrading) && (
                    <View onLayout={(event) => registerSectionY('cliUpgrade', event.nativeEvent.layout.y)}>
                        <ItemGroup>
                            <Item
                                title={isUpgrading ? t('sessionInfo.cliUpgradeInProgress') : t('sessionInfo.cliUpgradeAvailable')}
                                subtitle={t('sessionInfo.cliUpgradeAvailableSubtitle')}
                                icon={<Ionicons name="arrow-up-circle-outline" size={29} color="#34C759" />}
                                showChevron={!isUpgrading}
                                onPress={isUpgrading ? undefined : handleUpgradeSession}
                            />
                        </ItemGroup>
                    </View>
                )}

                {/* Files, commits and the session's resources */}
                <ItemGroup>
                    {showRepository && (
                        <Item
                            title={t('sessionInfo.browseFiles')}
                            icon={<Ionicons name="folder-open-outline" size={29} color="#007AFF" />}
                            onPress={() => router.push(`/session/${session.id}/browser`)}
                        />
                    )}
                    {showRepository && (
                        <Item
                            title={t('sessionInfo.commitHistory')}
                            detail={gitStatus?.branch ?? undefined}
                            icon={<Ionicons name="git-commit-outline" size={29} color="#007AFF" />}
                            onPress={() => router.push(`/session/${session.id}/commits`)}
                        />
                    )}
                    <Item
                        title={t('sessionInfo.resources')}
                        detail={resourceCount > 0 ? String(resourceCount) : sessionResources.loaded ? t('sessionResources.none') : undefined}
                        icon={<Ionicons name="attach-outline" size={29} color="#007AFF" />}
                        onPress={() => router.push(`/session/${session.id}/resources`)}
                    />
                    {canOpenProjectSettings && (
                        <Item
                            title={t('projectSettings.title')}
                            detail={projectSettingsName || undefined}
                            icon={<Ionicons name="settings-outline" size={27} color="#007AFF" />}
                            onPress={handleOpenProjectSettings}
                        />
                    )}
                </ItemGroup>

                {/* Quick actions sit right under the content: they're used far more than the details below */}
                <ItemGroup title={t('sessionInfo.quickActions')}>
                    {isOwner && (
                        <Item
                            title={t('sessionInfo.muteNotifications')}
                            subtitle={t('sessionInfo.muteNotificationsSubtitle')}
                            icon={<Ionicons name="notifications-off-outline" size={29} color="#007AFF" />}
                            rightElement={
                                <Switch
                                    value={notificationsMuted}
                                    onValueChange={handleToggleNotificationsMuted}
                                    disabled={togglingNotificationsMuted}
                                />
                            }
                            showChevron={false}
                        />
                    )}
                    {isOwner && (
                        <Item
                            title={t('sessionInfo.newSession')}
                            subtitle={t('sessionInfo.newSessionSubtitle')}
                            icon={<Ionicons name="add-circle-outline" size={29} color="#007AFF" />}
                            onPress={handleNewSession}
                        />
                    )}
                    {isOwner && session.metadata?.machineId && (
                        <Item
                            title={t('sessionInfo.openTerminal')}
                            subtitle={t('sessionInfo.openTerminalSubtitle')}
                            icon={<FontAwesome6 name="terminal" size={23} color="#007AFF" />}
                            onPress={handleOpenTerminal}
                        />
                    )}
                    {parentSessionId && (
                        <Item
                            title={t('subsession.parentSession')}
                            subtitle={parentSession ? getSessionName(parentSession) : parentSessionId}
                            icon={<Ionicons name="return-up-back-outline" size={26} color="#007AFF" />}
                            onPress={() => pushToSession(parentSessionId)}
                        />
                    )}
                    {isAdmin && (
                        <Item
                            title={t('session.sharing.manageSharing')}
                            subtitle={t('session.sharing.manageSharingSubtitle')}
                            icon={<Ionicons name="share-outline" size={29} color="#007AFF" />}
                            onPress={() => router.push(`/session/${session.id}/sharing`)}
                        />
                    )}
                    {isSharedSession && (
                        <Item
                            title={t('sessionInfo.leaveSharedSession')}
                            subtitle={t('sessionInfo.leaveSharedSessionSubtitle')}
                            icon={<Ionicons name="exit-outline" size={29} color="#FF3B30" />}
                            onPress={handleLeaveSharedSession}
                            disabled={leavingSharedSession}
                            loading={leavingSharedSession}
                            showChevron={!leavingSharedSession}
                        />
                    )}
                        {isOwner && session.metadata?.machineId && (
                            <Item
                                title={t('sessionInfo.viewMachine')}
                                subtitle={t('sessionInfo.viewMachineSubtitle')}
                                icon={<Ionicons name="server-outline" size={29} color="#007AFF" />}
                                onPress={() => router.push(`/machine/${session.metadata?.machineId}`)}
                            />
                        )}
                        {isOwner && (session.metadata?.claudeSessionId || session.metadata?.flavor === 'gemini' || session.metadata?.codexSessionId || session.metadata?.qoderSessionId || session.metadata?.antigravitySessionId || session.metadata?.deepseekSessionId) && session.metadata?.machineId && session.metadata?.path && (
                            <Item
                                title={session.active ? t('sessionInfo.copySession') : t('sessionInfo.resumeSession')}
                                subtitle={session.active ? t('sessionInfo.copySessionSubtitle') : t('sessionInfo.resumeSessionSubtitle')}
                                icon={<Ionicons name={session.active ? "copy-outline" : "play-circle-outline"} size={29} color="#34C759" />}
                                onPress={handleForkSession}
                                disabled={forkingSession}
                                loading={forkingSession}
                                showChevron={!forkingSession}
                            />
                        )}
                        {!archived && !session.hibernated && (hibernatingSession || canHibernateSession(session, sessionStatus.isConnected)) && (
                            <Item
                                title={t('sessionInfo.hibernateSession')}
                                subtitle={isSessionBusyForHibernate ? t('sessionInfo.hibernateSessionBusy') : t('sessionInfo.hibernateSessionSubtitle')}
                                icon={<Ionicons name="moon-outline" size={27} color={isSessionBusyForHibernate ? theme.colors.textSecondary : '#5856D6'} />}
                                onPress={handleHibernateSession}
                                disabled={hibernatingSession || isSessionBusyForHibernate || isUpgrading || archivingSession}
                                loading={hibernatingSession}
                                showChevron={!hibernatingSession && !isSessionBusyForHibernate && !isUpgrading && !archivingSession}
                            />
                        )}
                        {/* The optimistic stop hides archive mid-flight for most sessions, so keep it while it runs. */}
                        {!archived && (archivingSession || canArchiveSession(session, sessionStatus.isConnected)) && (
                            <Item
                                title={t('sessionInfo.archiveSession')}
                                subtitle={t('sessionInfo.archiveSessionSubtitle')}
                                icon={<Ionicons name="archive-outline" size={29} color="#FF3B30" />}
                                onPress={handleArchiveSession}
                                disabled={archivingSession}
                                loading={archivingSession}
                                showChevron={!archivingSession}
                            />
                        )}
                        {isOwner && !archivingSession && !sessionStatus.isConnected && !session.active && (
                            <Item
                                title={t('sessionInfo.deleteSession')}
                                subtitle={t('sessionInfo.deleteSessionSubtitle')}
                                icon={<Ionicons name="trash-outline" size={29} color="#FF3B30" />}
                                onPress={handleDeleteSession}
                            />
                        )}
                </ItemGroup>

                {/* Subsessions owned by this session */}
                {childSubsessions.length > 0 && (
                    <View onLayout={(event) => registerSectionY('subsessions', event.nativeEvent.layout.y)}>
                        <ItemGroup
                            title={t('subsession.subsessionsCount', { count: subsessionPartition.visibleSubsessions.length })}
                            headerAction={subsessionPartition.hasArchived ? {
                                label: t('subsession.archivedToggle', { count: subsessionPartition.archivedCount }),
                                highlighted: showArchivedSubsessions,
                                onPress: () => setShowArchivedSubsessions((value) => !value),
                            } : undefined}
                        >
                            {subsessionPartition.visibleSubsessions.map((child) => {
                                const childArchived = isSessionArchived(child);
                                const subtitle = childArchived
                                    ? (child.metadata?.flavor
                                        ? `${child.metadata.flavor} · ${t('subsession.archivedLabel')}`
                                        : t('subsession.archivedLabel'))
                                    : (child.metadata?.flavor || (child.active ? t('status.online') : t('status.offline')));
                                const iconName = child.active
                                    ? 'git-branch-outline'
                                    : (childArchived ? 'archive-outline' : 'checkmark-circle-outline');
                                return (
                                    <Item
                                        key={child.id}
                                        title={getSessionName(child)}
                                        subtitle={subtitle}
                                        icon={
                                            <Ionicons
                                                name={iconName}
                                                size={24}
                                                color={child.active ? '#007AFF' : theme.colors.textSecondary}
                                            />
                                        }
                                        onPress={() => pushToSession(child.id)}
                                    />
                                );
                            })}
                            {subsessionPartition.allHidden && (
                                <Item
                                    title={t('subsession.archivedHiddenHint', { count: subsessionPartition.archivedCount })}
                                    icon={<Ionicons name="archive-outline" size={24} color={theme.colors.textSecondary} />}
                                    titleStyle={{ color: theme.colors.textSecondary }}
                                    showChevron={false}
                                    onPress={() => setShowArchivedSubsessions(true)}
                                />
                            )}
                        </ItemGroup>
                    </View>
                )}

                {/* Worktree Info & Actions */}
                {isMultiRepo && (
                    <View style={{ alignItems: 'center' }}>
                        <View style={{ width: '100%', maxWidth: layout.maxWidth, paddingHorizontal: Platform.select({ ios: 0, default: 4 }), marginHorizontal: Platform.select({ ios: 16, default: 12 }), marginTop: 20 }}>
                            <RepoSelector
                                repos={workspaceRepos}
                                selectedIndex={selectedRepoIndex}
                                onSelect={setSelectedRepoIndex}
                            />
                        </View>
                    </View>
                )}
                {isWorktree && worktreeBranch && (
                    <ItemGroup title={t('sessionInfo.worktree.title')} headerStyle={isMultiRepo ? { paddingTop: 12 } : undefined}>
                        <Item
                            title={t('sessionInfo.worktree.branch')}
                            subtitle={worktreeBranch}
                            icon={<Ionicons name="git-branch-outline" size={29} color="#34C759" />}
                            showChevron={false}
                        />
                        {worktreeBasePath && (
                            <Item
                                title={t('sessionInfo.worktree.basePath')}
                                subtitle={formatPathRelativeToHome(worktreeBasePath, session.metadata?.homeDir)}
                                icon={<Ionicons name="folder-open-outline" size={29} color="#5856D6" />}
                                showChevron={false}
                            />
                        )}
                        {selectedRepo?.prUrl && (
                            <Item
                                title={t('sessionInfo.worktree.prLink')}
                                subtitle={selectedRepo.prUrl}
                                icon={<Ionicons name="git-pull-request-outline" size={29} color="#34C759" />}
                                showChevron={false}
                            />
                        )}
                    </ItemGroup>
                )}
                {isOwner && isWorktree && worktreeMachineId && worktreeBranch && (
                    <ItemGroup title={t('sessionInfo.worktree.actions')}>
                        <Item
                            title={t('sessionInfo.worktree.pushBranch')}
                            subtitle={t('sessionInfo.worktree.pushBranchSubtitle')}
                            icon={<Ionicons name="cloud-upload-outline" size={29} color="#007AFF" />}
                            onPress={handlePushBranch}
                            loading={pushingBranch}
                            disabled={pushingBranch}
                        />
                        <Item
                            title={t('sessionInfo.worktree.createPR')}
                            subtitle={t('sessionInfo.worktree.createPRSubtitle')}
                            icon={<Ionicons name="git-pull-request-outline" size={29} color="#34C759" />}
                            onPress={handleCreatePR}
                            loading={creatingPR}
                            disabled={creatingPR}
                        />
                        {selectedRepo?.prUrl && (
                            // The agent choice opens from the row itself.
                            <NativeMenu
                                items={reviewMenuItems}
                                disabled={requestingReview}
                                onFallbackOpen={handleRequestReview}
                            >
                                <Item
                                    title={t('sessionInfo.worktree.requestReview')}
                                    subtitle={t('sessionInfo.worktree.requestReviewSubtitle')}
                                    icon={<Ionicons name="eye-outline" size={29} color="#5856D6" />}
                                    onPress={handleRequestReview}
                                    loading={requestingReview}
                                    disabled={requestingReview}
                                />
                            </NativeMenu>
                        )}
                        <Item
                            title={t('sessionInfo.worktree.mergeBranch')}
                            subtitle={t('sessionInfo.worktree.mergeBranchSubtitle')}
                            icon={<Ionicons name="git-merge-outline" size={29} color="#FF9500" />}
                            onPress={handleMergeBranch}
                            loading={mergingBranch}
                            disabled={mergingBranch}
                        />
                        <Item
                            title={t('sessionInfo.worktree.cleanup')}
                            subtitle={t('sessionInfo.worktree.cleanupSubtitle')}
                            icon={<Ionicons name="trash-outline" size={29} color="#FF3B30" />}
                            onPress={handleCleanupWorktree}
                            loading={cleaningUp}
                            disabled={cleaningUp}
                        />
                    </ItemGroup>
                )}

                {/* Scheduled tasks - bound reuse tasks, originating task, or creation entry */}
                {(hasScheduledTasks || canCreateScheduledTask) && (
                    <View onLayout={(event) => registerSectionY('scheduledTasks', event.nativeEvent.layout.y)}>
                        <ItemGroup
                            title={t('scheduledTasks.title')}
                            headerActions={scheduledTaskHeaderActions}
                        >
                            {hasScheduledTasks && scheduledTaskPartition.visibleTasks.map((task) => {
                                const taskTitle = task.envelope?.title?.trim()
                                    || task.envelope?.prompt?.slice(0, 32)
                                    || (task.id === scheduledTaskMeta?.taskId ? scheduledTaskMeta.taskTitle : undefined)
                                    || t('scheduledTasks.untitled');
                                const scheduleLabel = formatScheduleSummary(task.scheduleSpec);
                                const taskInactive = isScheduledTaskInactive(task);
                                const taskRunning = Boolean(task.lastRunStatus && isScheduledTaskRunActive(task.lastRunStatus));
                                const statusSuffix = taskRunning
                                    ? (!task.enabled ? t('scheduledTasks.status.running') : null)
                                    : isScheduledTaskCompleted(task)
                                        ? t('scheduledTasks.completedLabel')
                                        : !task.enabled
                                            ? t('scheduledTasks.paused')
                                            : task.nextRunAt === null
                                                ? t('scheduledTasks.noUpcomingRun')
                                                : null;
                                const subtitle = statusSuffix
                                    ? `${scheduleLabel} · ${statusSuffix}`
                                    : scheduleLabel;
                                return (
                                    <Item
                                        key={task.id}
                                        title={taskTitle}
                                        subtitle={subtitle}
                                        icon={<Ionicons name="alarm-outline" size={29} color={taskInactive ? theme.colors.textSecondary : '#007AFF'} />}
                                        onPress={() => router.navigate(`/scheduled-tasks/${task.id}`)}
                                    />
                                );
                            })}
                            {hasScheduledTasks && scheduledTaskPartition.showMissingOriginTask && scheduledTaskMeta && (
                                <Item
                                    title={scheduledTaskMeta.taskTitle || t('scheduledTasks.untitled')}
                                    subtitle={sessionScheduledTasksLoaded ? t('scheduledTasks.deletedLabel') : undefined}
                                    icon={<Ionicons name="alarm-outline" size={29} color={theme.colors.textSecondary} />}
                                    showChevron={!sessionScheduledTasksLoaded}
                                    onPress={
                                        !sessionScheduledTasksLoaded
                                            ? () => router.navigate(`/scheduled-tasks/${scheduledTaskMeta.taskId}`)
                                            : undefined
                                    }
                                />
                            )}
                            {hasScheduledTasks && scheduledTaskPartition.allHidden && (
                                <Item
                                    title={t('scheduledTasks.inactiveHiddenHint', { count: scheduledTaskPartition.inactiveCount })}
                                    icon={<Ionicons name="alarm-outline" size={29} color={theme.colors.textSecondary} />}
                                    titleStyle={{ color: theme.colors.textSecondary }}
                                    showChevron={false}
                                    onPress={() => setShowInactiveScheduledTasks(true)}
                                />
                            )}
                            {!hasScheduledTasks && (
                                <Item
                                    title={t('sessionInfo.createScheduledTask')}
                                    subtitle={t('sessionInfo.createScheduledTaskSubtitle')}
                                    icon={<Ionicons name="alarm-outline" size={29} color="#007AFF" />}
                                    onPress={handleCreateScheduledTask}
                                />
                            )}
                        </ItemGroup>
                    </View>
                )}

                {/* Related DooTask task - show when session is linked to a task */}
                {session.metadata?.externalContext?.source === 'dootask' && (
                    <ItemGroup title={t('sessionInfo.relatedTask')}>
                        <Item
                            title={session.metadata.externalContext.title || `#${session.metadata.externalContext.resourceId}`}
                            subtitle={(session.metadata.externalContext.extra as Record<string, unknown> | undefined)?.projectName as string | undefined}
                            icon={<Image source={require('@/assets/images/icon-dootask-outline.png')} style={{ width: 29, height: 29 }} contentFit="contain" />}
                            onPress={() => router.navigate(`/dootask/${session.metadata!.externalContext!.resourceId}`)}
                        />
                    </ItemGroup>
                )}

                {/* Session Details */}
                <View
                    onLayout={(event) => {
                        registerSectionY('sessionDetails', event.nativeEvent.layout.y);
                    }}
                >
                    <ItemGroup title={t('sessionInfo.sessionDetails')}>
                        {isOwner && (
                            <SessionAvatarPicker
                                sessionId={session.id}
                                flavor={session.metadata?.flavor}
                                expandSignal={avatarExpandSignal}
                            />
                        )}
                        {sessionIds.map((id, index) => (
                            <Item
                                key={id.label}
                                title={id.label}
                                subtitle={`${id.value.substring(0, 8)}...${id.value.substring(id.value.length - 8)}`}
                                icon={<Ionicons name={index === 0 ? 'finger-print-outline' : 'code-outline'} size={29} color={id.color} />}
                                onPress={() => copySessionIdText(id.value, id.failed)}
                                onLongPress={() => { hapticsLight(); setSessionIdMenuVisible(true); }}
                            />
                        ))}
                        <Item
                            title={t('sessionInfo.created')}
                            detail={formatShortDate(session.createdAt)}
                            icon={<Ionicons name="calendar-outline" size={29} color="#007AFF" />}
                            showChevron={false}
                        />
                        <Item
                            title={t('sessionInfo.lastUpdated')}
                            detail={formatShortDate(session.updatedAt)}
                            icon={<Ionicons name="time-outline" size={29} color="#007AFF" />}
                            showChevron={false}
                        />
                    </ItemGroup>
                </View>

                {/* Metadata */}
                {session.metadata && (
                    <ItemGroup title={t('sessionInfo.metadata')}>
                        <Item
                            title={t('sessionInfo.host')}
                            detail={session.metadata.host}
                            icon={<Ionicons name="desktop-outline" size={29} color="#5856D6" />}
                            showChevron={false}
                            onPress={() => session.metadata?.host && copyValue(session.metadata.host)}
                        />
                        <Item
                            title={t('sessionInfo.path')}
                            detail={formatPathRelativeToHome(session.metadata.path, session.metadata.homeDir)}
                            detailEllipsizeMode="middle"
                            icon={<Ionicons name="folder-outline" size={29} color="#5856D6" />}
                            showChevron={false}
                            onPress={() => session.metadata?.path && copyValue(session.metadata.path)}
                        />
                        {session.metadata.version && (
                            <Item
                                title={t('sessionInfo.cliVersion')}
                                detail={session.metadata.version}
                                icon={<Ionicons name="information-circle-outline" size={29} color="#5856D6" />}
                                showChevron={false}
                                onPress={() => session.metadata?.version && copyValue(session.metadata.version)}
                            />
                        )}
                        {session.metadata.os && (
                            <Item
                                title={t('sessionInfo.operatingSystem')}
                                detail={formatOSPlatform(session.metadata.os)}
                                icon={<Ionicons name="hardware-chip-outline" size={29} color="#5856D6" />}
                                showChevron={false}
                                onPress={() => session.metadata?.os && copyValue(session.metadata.os)}
                            />
                        )}
                        <Item
                            title={t('sessionInfo.aiProvider')}
                            detail={agentDisplayName(session.metadata.flavor, session.metadata.qoderBuild)}
                            icon={<Ionicons name="sparkles-outline" size={29} color="#5856D6" />}
                            showChevron={false}
                            onPress={() => session.metadata?.flavor && copyValue(session.metadata.flavor)}
                        />
                        {modelDisplay && (
                            <Item
                                title={t('sessionInfo.model')}
                                detail={modelDisplay.text}
                                // `detail` is hidden once there is a right element, so a fast model draws both itself
                                rightElement={modelDisplay.fast ? (
                                    <Text style={{ ...Typography.default(), fontSize: 17, color: theme.colors.textSecondary, flexShrink: 1 }} numberOfLines={1}>
                                        {modelDisplay.text} <MaterialCommunityIcons name="lightning-bolt" size={14} color={FAST_MODE_ICON_COLOR} />
                                    </Text>
                                ) : undefined}
                                icon={<Ionicons name="options-outline" size={29} color="#5856D6" />}
                                showChevron={false}
                                onPress={() => session.metadata?.model && copyValue(session.metadata.model)}
                            />
                        )}
                        {session.metadata.hostPid && (
                            <Item
                                title={t('sessionInfo.processId')}
                                detail={session.metadata.hostPid.toString()}
                                icon={<Ionicons name="terminal-outline" size={29} color="#5856D6" />}
                                showChevron={false}
                                onPress={() => session.metadata?.hostPid && copyValue(session.metadata.hostPid.toString())}
                            />
                        )}
                        <Item
                            title={t('sessionInfo.sequence')}
                            detail={session.seq.toString()}
                            icon={<Ionicons name="git-commit-outline" size={29} color="#5856D6" />}
                            showChevron={false}
                        />
                        <Item
                            title={t('sessionInfo.copyMetadata')}
                            icon={<Ionicons name="copy-outline" size={29} color="#007AFF" />}
                            onPress={handleCopyMetadata}
                        />
                    </ItemGroup>
                )}

                {/* Agent State */}
                {session.agentState && (
                    <ItemGroup title={t('sessionInfo.agentState')}>
                        <Item
                            title={t('sessionInfo.controlledByUser')}
                            detail={session.agentState.controlledByUser ? t('common.yes') : t('common.no')}
                            icon={<Ionicons name="person-outline" size={29} color="#FF9500" />}
                            showChevron={false}
                        />
                        {session.agentState.requests && Object.keys(session.agentState.requests).length > 0 && (
                            <Item
                                title={t('sessionInfo.pendingRequests')}
                                detail={Object.keys(session.agentState.requests).length.toString()}
                                icon={<Ionicons name="hourglass-outline" size={29} color="#FF9500" />}
                                showChevron={false}
                            />
                        )}
                    </ItemGroup>
                )}

                {/* Activity */}
                <ItemGroup title={t('sessionInfo.activity')}>
                    <Item
                        title={t('sessionInfo.thinking')}
                        detail={session.thinking ? t('common.yes') : t('common.no')}
                        icon={<Ionicons name="bulb-outline" size={29} color={session.thinking ? "#FFCC00" : "#8E8E93"} />}
                        showChevron={false}
                    />
                    {session.thinking && (
                        <Item
                            title={t('sessionInfo.thinkingSince')}
                            detail={formatShortDate(session.thinkingAt)}
                            icon={<Ionicons name="timer-outline" size={29} color="#FFCC00" />}
                            showChevron={false}
                        />
                    )}
                </ItemGroup>

                {/* Raw JSON (Dev Mode Only) */}
                {devModeEnabled && (
                    <ItemGroup title="Raw JSON (Dev Mode)">
                        {session.agentState && (
                            <>
                                <Item
                                    title="Agent State"
                                    icon={<Ionicons name="code-working-outline" size={29} color="#FF9500" />}
                                    showChevron={false}
                                />
                                <View style={{ marginHorizontal: 16, marginBottom: 12 }}>
                                    <CodeView 
                                        code={JSON.stringify(session.agentState, null, 2)}
                                        language="json"
                                    />
                                </View>
                            </>
                        )}
                        {session.metadata && (
                            <>
                                <Item
                                    title="Metadata"
                                    icon={<Ionicons name="information-circle-outline" size={29} color="#5856D6" />}
                                    showChevron={false}
                                />
                                <View style={{ marginHorizontal: 16, marginBottom: 12 }}>
                                    <CodeView 
                                        code={JSON.stringify(session.metadata, null, 2)}
                                        language="json"
                                    />
                                </View>
                            </>
                        )}
                        {sessionStatus && (
                            <>
                                <Item
                                    title="Session Status"
                                    icon={<Ionicons name="analytics-outline" size={29} color="#007AFF" />}
                                    showChevron={false}
                                />
                                <View style={{ marginHorizontal: 16, marginBottom: 12 }}>
                                    <CodeView 
                                        code={JSON.stringify({
                                            isConnected: sessionStatus.isConnected,
                                            statusText: sessionStatus.statusText,
                                            statusColor: sessionStatus.statusColor,
                                            statusDotColor: sessionStatus.statusDotColor,
                                            isPulsing: sessionStatus.isPulsing
                                        }, null, 2)}
                                        language="json"
                                    />
                                </View>
                            </>
                        )}
                        {/* Full Session Object */}
                        <Item
                            title="Full Session Object"
                            icon={<Ionicons name="document-text-outline" size={29} color="#34C759" />}
                            showChevron={false}
                        />
                        <View style={{ marginHorizontal: 16, marginBottom: 12 }}>
                            <CodeView 
                                code={JSON.stringify(session, null, 2)}
                                language="json"
                            />
                        </View>
                    </ItemGroup>
                )}
            </ItemList>
            <ActionMenuModal
                visible={branchPickerVisible}
                title={branchPickerTitle}
                items={branchPickerItems}
                onClose={() => setBranchPickerVisible(false)}
            />
            {archiveMenu}
            <ActionMenuModal
                visible={cleanupMenuVisible}
                title={t('sessionInfo.worktree.cleanupConfirm')}
                items={[
                    {
                        label: t('sessionInfo.worktree.cleanupKeepBranch'),
                        onPress: () => { setCleanupMenuVisible(false); doCleanupWorktree(false); },
                    },
                    {
                        label: t('sessionInfo.worktree.cleanupDeleteBranch'),
                        destructive: true,
                        onPress: () => { setCleanupMenuVisible(false); doCleanupWorktree(true); },
                    },
                ]}
                onClose={() => setCleanupMenuVisible(false)}
            />
            <ActionMenuModal
                visible={reviewMenuVisible}
                title={t('sessionInfo.worktree.reviewSelectAgentMessage')}
                items={reviewMenuItems}
                onClose={() => setReviewMenuVisible(false)}
            />
            <ActionMenuModal
                visible={sessionIdMenuVisible}
                items={sessionIdMenuItems}
                onClose={() => setSessionIdMenuVisible(false)}
            />
        </>
    );
}

export default React.memo(() => {
    const { theme } = useUnistyles();
    const { id, section } = useLocalSearchParams<{ id: string; section?: string | string[] }>();
    const initialSection = parseSessionInfoSection(section);
    const session = useSession(id);
    const isDataReady = useIsDataReady();
    // While deleting, the session is gone from storage a moment before we navigate away; show the
    // last one rather than flashing the deleted state.
    const leavingRef = React.useRef(false);
    const lastSessionRef = React.useRef(session);
    if (session) lastSessionRef.current = session;
    const shownSession = session ?? (leavingRef.current ? lastSessionRef.current : undefined);

    // Handle three states: loading, deleted, and exists
    if (!isDataReady) {
        // Still loading data
        return (
            <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
                <Ionicons name="hourglass-outline" size={48} color={theme.colors.textSecondary} />
                <Text style={{ color: theme.colors.textSecondary, fontSize: 17, marginTop: 16, ...Typography.default('semiBold') }}>{t('common.loading')}</Text>
            </View>
        );
    }

    if (!shownSession) {
        // Session has been deleted or doesn't exist
        return (
            <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
                <Ionicons name="trash-outline" size={48} color={theme.colors.textSecondary} />
                <Text style={{ color: theme.colors.text, fontSize: 20, marginTop: 16, ...Typography.default('semiBold') }}>{t('errors.sessionDeleted')}</Text>
                <Text style={{ color: theme.colors.textSecondary, fontSize: 15, marginTop: 8, textAlign: 'center', paddingHorizontal: 32, ...Typography.default() }}>{t('errors.sessionDeletedDescription')}</Text>
            </View>
        );
    }

    return <SessionInfoContent session={shownSession} leavingRef={leavingRef} initialSection={initialSection} />;
});
