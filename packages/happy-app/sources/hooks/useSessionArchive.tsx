// Archiving a session, wherever it is offered: its row's menu in the list, its info page and the
// chat header's menu. A session in a worktree (or a multi-repo workspace) first asks what becomes
// of the worktree — kept, cleaned up keeping the branch, or cleaned up with the branch deleted —
// a session with enabled reuse scheduled tasks asks whether to pause them first, and a session
// with unarchived subsessions asks whether they go too. All three are action menus, so
// `archiveMenu` is a fragment of them; the caller renders it.
//
// `archive` is stable across renders, reading the session as it is when pressed, so it can sit in
// memoized menu items (the chat header's go into navigator options, which re-render the stack).
// The session may be missing (a screen still loading it), and then there is nothing to archive.
import * as React from 'react';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import { ActionMenuModal } from '@/components/ActionMenuModal';
import type { ActionMenuItem } from '@/components/ActionMenu';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { useHappyAction } from '@/hooks/useHappyAction';
import { Modal } from '@/modal';
import { archiveSessionFromApp } from '@/sync/archiveSessionFromApp';
import { storage } from '@/sync/storage';
import { sync } from '@/sync/sync';
import type { DecryptedScheduledTask } from '@/sync/apiScheduledTasks';
import type { Session } from '@/sync/storageTypes';
import { collectArchivableDescendantSubsessions } from '@/components/subsessionTree';
import { t } from '@/text';
import { HappyError } from '@/utils/errors';
import { getEnabledReuseScheduledTasksForSession } from '@/utils/scheduledTaskSessions';
import { getWorkspaceRepos } from '@/utils/workspaceRepos';
import { cleanupWorkspace, cleanupWorktree } from '@/utils/worktreeOps';

export function useSessionArchive(session: Session | null | undefined, options: {
    /** Runs as the archive starts, before the request. */
    beforeArchive?: (sessions: Session[]) => void;
    /** Runs once the session is archived. */
    onArchived?: () => void;
} = {}) {
    const latestRef = React.useRef({ session, options });
    latestRef.current = { session, options };
    const mountedRef = React.useRef(true);
    React.useEffect(() => () => {
        mountedRef.current = false;
    }, []);
    const archiveFlowSeqRef = React.useRef(0);
    const pendingArchivePlanRef = React.useRef<{
        pauseTaskIds: string[];
        beforeArchiveAction?: () => Promise<void>;
    }>({ pauseTaskIds: [] });

    const runArchive = React.useCallback(async (includeChildren = false) => {
        const { session, options } = latestRef.current;
        if (!session) return;
        const { pauseTaskIds, beforeArchiveAction } = pendingArchivePlanRef.current;
        pendingArchivePlanRef.current = { pauseTaskIds: [] };
        if (pauseTaskIds.length > 0) {
            try {
                await Promise.all(pauseTaskIds.map((taskId) => sync.updateScheduledTask(taskId, { enabled: false })));
            } catch {
                throw new HappyError(t('scheduledTasks.archiveSessionPauseFailed'), false);
            }
        }
        if (beforeArchiveAction) {
            await beforeArchiveAction();
        }
        const archivableChildren = includeChildren
            ? collectArchivableDescendantSubsessions(session.id, storage.getState().sessions)
            : [];
        options.beforeArchive?.([session, ...archivableChildren]);
        if (archivableChildren.length > 0) {
            await Promise.allSettled(archivableChildren.map((child) => archiveSessionFromApp(child)));
        }
        const { nativeArchiveError } = await archiveSessionFromApp(session);
        if (nativeArchiveError) throw new HappyError(t('sessionInfo.codexArchiveFailed') + ': ' + nativeArchiveError, false);
        options.onArchived?.();
    }, []);
    const runArchiveSubsessions = React.useCallback(async () => {
        const { session, options } = latestRef.current;
        if (!session) return;
        const archivableChildren = collectArchivableDescendantSubsessions(session.id, storage.getState().sessions);
        if (archivableChildren.length === 0) return;
        options.beforeArchive?.(archivableChildren);
        const results = await Promise.allSettled(archivableChildren.map((child) => archiveSessionFromApp(child)));
        const failed = results.filter((result) => result.status === 'rejected').length;
        if (failed > 0) {
            throw new HappyError(t('subsession.archiveSubsessionsFailed', { count: failed }), false);
        }
    }, []);
    const [archivingParent, performArchiveParentOnly] = useHappyAction(() => runArchive(false));
    const [archivingWithChildren, performArchiveWithChildren] = useHappyAction(() => runArchive(true));
    const [archivingSubsessions, performArchiveSubsessions] = useHappyAction(runArchiveSubsessions);
    const archiving = archivingParent || archivingWithChildren || archivingSubsessions;

    const [worktreeMenuVisible, setWorktreeMenuVisible] = React.useState(false);
    const [worktreeMenuItems, setWorktreeMenuItems] = React.useState<ActionMenuItem[]>([]);
    const [scheduledTasksMenuVisible, setScheduledTasksMenuVisible] = React.useState(false);
    const [scheduledTasksMenuItems, setScheduledTasksMenuItems] = React.useState<ActionMenuItem[]>([]);
    const [scheduledTasksMenuMessage, setScheduledTasksMenuMessage] = React.useState('');
    const [subsessionsMenuVisible, setSubsessionsMenuVisible] = React.useState(false);
    const [subsessionsMenuItems, setSubsessionsMenuItems] = React.useState<ActionMenuItem[]>([]);
    const [subsessionsMenuMessage, setSubsessionsMenuMessage] = React.useState('');

    const resolveEnabledReuseTasks = React.useCallback(async (target: Session): Promise<DecryptedScheduledTask[]> => {
        const state = storage.getState();
        let tasks = getEnabledReuseScheduledTasksForSession(target.id, state.scheduledTasks);
        if (tasks.length > 0) {
            return tasks;
        }
        const summary = state.scheduledTasksSummary;
        const maybeHasBoundTasks =
            summary === null
            || summary.pendingReuseSessionIds.includes(target.id)
            || Boolean(target.metadata?.scheduledTask?.taskId);
        if (!maybeHasBoundTasks) {
            return [];
        }
        try {
            await sync.refreshScheduledTasksForSession(target.id, target.metadata?.scheduledTask?.taskId);
            tasks = getEnabledReuseScheduledTasksForSession(target.id, storage.getState().scheduledTasks);
        } catch {
            // Do not block archiving if scheduled tasks refresh fails offline.
        }
        return tasks;
    }, []);

    const confirmAndArchive = React.useCallback((params?: {
        beforeArchiveAction?: () => Promise<void>;
        skipPlainConfirm?: boolean;
    }) => {
        const session = latestRef.current.session;
        if (!session) return;
        const flowSeq = ++archiveFlowSeqRef.current;
        const targetSessionId = session.id;

        const proceedAfterScheduledTasks = (pauseTaskIds: string[], alreadyConfirmed: boolean) => {
            const currentSession = latestRef.current.session;
            if (!currentSession || currentSession.id !== targetSessionId) return;
            const archivableChildren = collectArchivableDescendantSubsessions(currentSession.id, storage.getState().sessions);
            const execute = (includeChildren: boolean) => () => {
                pendingArchivePlanRef.current = {
                    pauseTaskIds,
                    beforeArchiveAction: params?.beforeArchiveAction,
                };
                if (includeChildren) {
                    performArchiveWithChildren();
                } else {
                    performArchiveParentOnly();
                }
            };
            if (archivableChildren.length > 0) {
                setSubsessionsMenuMessage(t('subsession.archiveWithChildrenMessage', { count: archivableChildren.length }));
                setSubsessionsMenuItems([
                    { label: t('subsession.archiveParentOnly'), onPress: execute(false) },
                    { label: t('subsession.archiveAll'), destructive: true, onPress: execute(true) },
                ]);
                setSubsessionsMenuVisible(true);
                return;
            }
            if (alreadyConfirmed || params?.skipPlainConfirm) {
                execute(false)();
                return;
            }
            Modal.alert(t('sessionInfo.archiveSession'), t('sessionInfo.archiveSessionConfirm'), [
                { text: t('common.cancel'), style: 'cancel' },
                { text: t('sessionInfo.archiveSession'), style: 'destructive', onPress: execute(false) },
            ]);
        };

        void (async () => {
            const enabledReuseTasks = await resolveEnabledReuseTasks(session);
            if (!mountedRef.current || archiveFlowSeqRef.current !== flowSeq || latestRef.current.session?.id !== targetSessionId) {
                return;
            }
            if (enabledReuseTasks.length > 0) {
                const taskIds = enabledReuseTasks.map((task) => task.id);
                const firstTitle = enabledReuseTasks.length === 1
                    ? (enabledReuseTasks[0].envelope?.title?.trim() || undefined)
                    : undefined;
                setScheduledTasksMenuMessage(
                    t('scheduledTasks.archiveWithTasksMessage', {
                        count: enabledReuseTasks.length,
                        ...(firstTitle ? { taskTitle: firstTitle } : {}),
                    }),
                );
                setScheduledTasksMenuItems([
                    {
                        label: t('scheduledTasks.archivePauseAndArchive'),
                        onPress: () => proceedAfterScheduledTasks(taskIds, true),
                    },
                    {
                        label: t('scheduledTasks.archiveKeepTasks'),
                        onPress: () => proceedAfterScheduledTasks([], true),
                    },
                ]);
                setScheduledTasksMenuVisible(true);
                return;
            }
            proceedAfterScheduledTasks([], false);
        })();
    }, [performArchiveParentOnly, performArchiveWithChildren, resolveEnabledReuseTasks]);

    const startArchive = React.useCallback((skipPlainConfirm: boolean) => {
        const session = latestRef.current.session;
        if (!session) return;
        const metadata = session.metadata;
        const workspaceRepos = getWorkspaceRepos(metadata);
        const machineId = metadata?.machineId;
        if (workspaceRepos.length > 0 && machineId) {
            const firstRepo = workspaceRepos[0];
            const cleanUpThenArchive = (deleteBranch: boolean) => () => {
                confirmAndArchive({
                    skipPlainConfirm: true,
                    beforeArchiveAction: async () => {
                        try {
                            if (workspaceRepos.length > 1 && metadata?.workspacePath) {
                                await cleanupWorkspace(machineId, metadata.workspacePath, workspaceRepos, deleteBranch);
                            } else if (firstRepo?.basePath && firstRepo.branchName) {
                                await cleanupWorktree(machineId, firstRepo.basePath, firstRepo.branchName, deleteBranch);
                            }
                        } catch (error) {
                            console.warn('Worktree cleanup failed:', error);
                        }
                    },
                });
            };
            setWorktreeMenuItems([
                { label: t('sessionInfo.worktree.archiveKeepWorktree'), onPress: () => confirmAndArchive({ skipPlainConfirm: true }) },
                { label: t('sessionInfo.worktree.archiveCleanupKeepBranch'), onPress: cleanUpThenArchive(false) },
                { label: t('sessionInfo.worktree.archiveCleanupDeleteBranch'), destructive: true, onPress: cleanUpThenArchive(true) },
            ]);
            setWorktreeMenuVisible(true);
            return;
        }
        confirmAndArchive({ skipPlainConfirm });
    }, [confirmAndArchive]);

    const archive = React.useCallback(() => startArchive(false), [startArchive]);
    const archiveConfirmed = React.useCallback(() => startArchive(true), [startArchive]);

    const archiveSubsessions = React.useCallback(() => {
        const session = latestRef.current.session;
        if (!session) return;
        const archivableChildren = collectArchivableDescendantSubsessions(session.id, storage.getState().sessions);
        if (archivableChildren.length === 0) return;
        Modal.alert(
            t('subsession.archiveSubsessions'),
            t('subsession.archiveSubsessionsConfirm', { count: archivableChildren.length }),
            [
                { text: t('common.cancel'), style: 'cancel' },
                { text: t('subsession.archiveSubsessions'), style: 'destructive', onPress: performArchiveSubsessions },
            ],
        );
    }, [performArchiveSubsessions]);

    const renderMenuHeader = (title: string, message: string) => (
        message ? (
            <View style={styles.menuHeader}>
                <Text style={styles.menuTitle}>{title}</Text>
                <Text style={styles.menuMessage}>{message}</Text>
            </View>
        ) : null
    );

    const archiveMenu = (
        <>
            <ActionMenuModal
                visible={worktreeMenuVisible}
                title={t('sessionInfo.worktree.archiveWorktreeConfirm')}
                items={worktreeMenuItems}
                onClose={() => setWorktreeMenuVisible(false)}
            />
            <ActionMenuModal
                visible={scheduledTasksMenuVisible}
                headerContent={renderMenuHeader(t('scheduledTasks.archiveWithTasksTitle'), scheduledTasksMenuMessage)}
                items={scheduledTasksMenuItems}
                onClose={() => setScheduledTasksMenuVisible(false)}
            />
            <ActionMenuModal
                visible={subsessionsMenuVisible}
                headerContent={renderMenuHeader(t('subsession.archiveWithChildrenTitle'), subsessionsMenuMessage)}
                items={subsessionsMenuItems}
                onClose={() => setSubsessionsMenuVisible(false)}
            />
        </>
    );

    return { archiving, archive, archiveConfirmed, archiveSubsessions, archiveMenu };
}

const styles = StyleSheet.create((theme) => ({
    // Title and message are one header block: ActionMenu's own title row would draw its divider
    // between the two, leaving the message looking like a section of its own.
    menuHeader: {
        paddingHorizontal: 20,
        paddingTop: 14,
        paddingBottom: 14,
        alignItems: 'center',
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    menuTitle: {
        fontSize: 13,
        lineHeight: 18,
        textAlign: 'center',
        color: theme.colors.textSecondary,
        ...Typography.default('semiBold'),
    },
    menuMessage: {
        marginTop: 4,
        fontSize: 13,
        lineHeight: 18,
        textAlign: 'center',
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
}));
