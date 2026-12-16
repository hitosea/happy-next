import * as React from 'react';
import { ActivityIndicator, Platform, Pressable, RefreshControl, Text, View } from 'react-native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useIsFocused } from '@react-navigation/native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { HeaderActionButton } from '@/components/NativeMenu';
import { EditSquareIcon } from '@/components/EditSquareIcon';
import { Switch } from '@/components/Switch';
import { Typography } from '@/constants/Typography';
import { storage, useAllMachines, useScheduledTask, useScheduledTaskRuns, useScheduledTaskRunsMeta, useSession } from '@/sync/storage';
import { sync } from '@/sync/sync';
import { t } from '@/text';
import { Modal } from '@/modal';
import { showToast } from '@/components/Toast';
import { agentChoiceOf, agentDisplayName } from '@/utils/agentChoice';
import { useAgentModels } from '@/hooks/useAgentModels';
import { formatPathRelativeToHome, getSessionName } from '@/utils/sessionUtils';
import { formatModelDisplay, isScheduledTaskRunActive, parseModelMode } from 'happy-wire';
import {
    formatNextRunFromIso,
    formatScheduleSummary,
    formatShortDateTime,
    getRunStatusDisplay,
} from '@/components/scheduledTasks/scheduleDisplay';
import { TruncatedDetailItem } from '@/components/scheduledTasks/TruncatedDetailItem';
import { confirmDeleteScheduledTask, confirmResetReuseSession } from '@/components/scheduledTasks/DeleteScheduledTaskConfirmModal';
import { archiveSessionFromApp } from '@/sync/archiveSessionFromApp';
import { formatScheduledTaskRunsCount } from '@/utils/scheduledTaskRuns';
import { getArchivableReuseSession, getArchivableScheduledTaskSessions } from '@/utils/scheduledTaskSessions';

const HEADER_LEADING_ACTION_MARGIN = Platform.OS === 'web' ? 8 : 4;

const LoadMoreRunsRow = React.memo(function LoadMoreRunsRow({
    loading,
    label,
    onPress,
}: {
    loading: boolean;
    label: string;
    onPress: () => void;
    showDivider?: boolean;
}) {
    const { theme } = useUnistyles();
    const styles = stylesheet;
    return (
        <Pressable
            onPress={onPress}
            disabled={loading}
            accessibilityRole="button"
            accessibilityLabel={label}
            style={({ pressed }) => [
                styles.loadMoreRow,
                pressed && !loading && styles.loadMoreRowPressed,
            ]}
        >
            {loading ? (
                <ActivityIndicator size="small" color={theme.colors.textLink} />
            ) : (
                <Text style={styles.loadMoreText}>{label}</Text>
            )}
        </Pressable>
    );
});

export default React.memo(function ScheduledTaskDetailScreen() {
    const { id } = useLocalSearchParams<{ id: string }>();
    const { theme } = useUnistyles();
    const styles = stylesheet;
    const router = useRouter();
    const isFocused = useIsFocused();
    const task = useScheduledTask(id ?? '');
    const runs = useScheduledTaskRuns(id ?? '');
    const runsMeta = useScheduledTaskRunsMeta(id ?? '');
    const reuseSession = useSession(task?.reuseSessionId ?? '');
    const machines = useAllMachines();

    const [loading, setLoading] = React.useState(!task);
    const [refreshing, setRefreshing] = React.useState(false);
    const [loadingMore, setLoadingMore] = React.useState(false);
    const loadingMoreRef = React.useRef(false);
    const [triggering, setTriggering] = React.useState(false);
    const [toggling, setToggling] = React.useState(false);
    const [resettingReuse, setResettingReuse] = React.useState(false);

    const loadDetail = React.useCallback(async () => {
        if (!id) return;
        try {
            await sync.refreshScheduledTaskDetail(id);
        } catch (error) {
            console.warn('[scheduled-task-detail] Failed to refresh:', error);
        }
    }, [id]);

    React.useEffect(() => {
        void loadDetail().finally(() => setLoading(false));
    }, [loadDetail]);

    // Mark finished runs as viewed when the user opens or stays on this detail page.
    React.useEffect(() => {
        if (!isFocused || !task) return;
        if (task.lastRunStatus && isScheduledTaskRunActive(task.lastRunStatus)) return;
        const lastRunMs = task.lastRunAt ? Date.parse(task.lastRunAt) : 0;
        const viewedAt = Number.isNaN(lastRunMs) ? Date.now() : Math.max(Date.now(), lastRunMs);
        storage.getState().markScheduledTaskViewed(task.id, viewedAt);
    }, [isFocused, task?.id, task?.lastRunAt, task?.lastRunStatus]);

    const handleRefresh = React.useCallback(async () => {
        setRefreshing(true);
        try {
            await loadDetail();
        } finally {
            setRefreshing(false);
        }
    }, [loadDetail]);

    const handleLoadMore = React.useCallback(async () => {
        if (!id || loadingMoreRef.current || !runsMeta.hasMore) return;
        loadingMoreRef.current = true;
        setLoadingMore(true);
        try {
            await sync.loadMoreScheduledTaskRuns(id);
        } catch (error) {
            Modal.alert(t('common.error'), error instanceof Error ? error.message : String(error));
        } finally {
            loadingMoreRef.current = false;
            setLoadingMore(false);
        }
    }, [id, runsMeta.hasMore]);

    const machine = React.useMemo(
        () => machines.find((m) => m.id === task?.machineId),
        [machines, task?.machineId],
    );

    const handleToggle = React.useCallback(async (nextEnabled: boolean) => {
        if (!task) return;
        setToggling(true);
        try {
            await sync.updateScheduledTask(task.id, { enabled: nextEnabled });
        } catch (error) {
            Modal.alert(t('common.error'), error instanceof Error ? error.message : String(error));
        } finally {
            setToggling(false);
        }
    }, [task]);

    const handleRunNow = React.useCallback(async () => {
        if (!task || triggering) return;
        const confirmed = await Modal.confirm(
            t('scheduledTasks.runNowConfirmTitle'),
            t('scheduledTasks.runNowConfirmMessage'),
            {
                cancelText: t('common.cancel'),
                confirmText: t('scheduledTasks.runNow'),
            },
        );
        if (!confirmed) return;
        setTriggering(true);
        try {
            await sync.triggerScheduledTaskNow(task.id, task.machineId);
            showToast(t('scheduledTasks.triggeredToast'));
        } catch (error) {
            Modal.alert(t('common.error'), error instanceof Error ? error.message : String(error));
        } finally {
            setTriggering(false);
        }
    }, [task, triggering]);

    const handleCancelRun = React.useCallback(async (runId: string) => {
        if (!task) return;
        try {
            await sync.cancelScheduledTaskRun(task.id, runId);
            showToast(t('scheduledTasks.cancelledToast'));
        } catch (error) {
            Modal.alert(t('common.error'), error instanceof Error ? error.message : String(error));
        }
    }, [task]);

    const handleResetReuseSession = React.useCallback(async () => {
        if (!task || !task.reuseSessionId || resettingReuse) return;
        const boundSession = getArchivableReuseSession(task, storage.getState().sessions);
        const { confirmed, archiveSessions } = await confirmResetReuseSession(Boolean(boundSession));
        if (!confirmed) return;
        setResettingReuse(true);
        try {
            await sync.updateScheduledTask(task.id, { reuseSessionId: null });
            if (archiveSessions && boundSession) {
                try {
                    await archiveSessionFromApp(boundSession);
                } catch {
                    showToast(t('scheduledTasks.resetReuseSessionArchiveFailed'));
                    return;
                }
            }
            showToast(t('scheduledTasks.resetReuseSessionToast'));
        } catch (error) {
            Modal.alert(t('common.error'), error instanceof Error ? error.message : String(error));
        } finally {
            setResettingReuse(false);
        }
    }, [task, resettingReuse]);

    const handleDelete = React.useCallback(async () => {
        if (!task) return;
        const sessions = storage.getState().sessions;
        const reuseSession = getArchivableReuseSession(task, sessions);
        const runSessions = getArchivableScheduledTaskSessions(task, sessions, runs)
            .filter((session) => session.id !== reuseSession?.id);
        const { confirmed, archiveSessions, archiveReuseSession } = await confirmDeleteScheduledTask(
            runSessions.length,
            reuseSession !== null,
        );
        if (!confirmed) return;
        try {
            await sync.deleteScheduledTask(task.id);
            const toArchive = [
                ...(archiveSessions ? runSessions : []),
                ...(archiveReuseSession && reuseSession ? [reuseSession] : []),
            ];
            if (toArchive.length > 0) {
                const results = await Promise.allSettled(
                    toArchive.map((session) => archiveSessionFromApp(session)),
                );
                const failedCount = results.filter((result) => result.status === 'rejected').length;
                if (failedCount > 0) {
                    showToast(t('scheduledTasks.deleteArchivePartialFailed', { count: failedCount }));
                }
            }
            router.back();
        } catch (error) {
            Modal.alert(t('common.error'), error instanceof Error ? error.message : String(error));
        }
    }, [task, runs, router]);

    const env = task?.envelope ?? null;
    const envAgentChoice = env ? agentChoiceOf(env.agent, env.qoderBuild) : null;
    const { models: agentModels } = useAgentModels(task?.machineId, envAgentChoice);
    const formattedModel = React.useMemo(() => {
        if (!env?.modelMode || env.modelMode === 'default') return null;
        const parsed = parseModelMode(env.modelMode, env.agent);
        const base = formatModelDisplay(parsed.model, parsed.reasoningEffort, agentModels) ?? env.modelMode;
        if (!parsed.contextWindow) return base;
        const windowLabel = parsed.contextWindow >= 1_000_000
            ? `${Math.round(parsed.contextWindow / 1_000_000)}M`
            : `${Math.round(parsed.contextWindow / 1_000)}K`;
        return `${base} · ${windowLabel}`;
    }, [env?.modelMode, env?.agent, agentModels]);
    const title = env?.title?.trim() || env?.prompt?.slice(0, 28) || t('scheduledTasks.title');
    const machineLabel = machine?.metadata?.displayName || machine?.metadata?.host || task?.machineId || '';
    const displayPath = env
        ? formatPathRelativeToHome(env.directory, machine?.metadata?.homeDir)
        : '';

    const toneColor = (tone: ReturnType<typeof getRunStatusDisplay>['tone']) => {
        switch (tone) {
            case 'success': return theme.colors.success;
            case 'running': return theme.colors.textLink;
            case 'warning': return theme.colors.box.warning.text;
            case 'error': return theme.colors.textDestructive;
            default: return theme.colors.textSecondary;
        }
    };

    return (
        <>
            <Stack.Screen
                options={{
                    headerTitle: title,
                    headerRight: task ? () => (
                        <View style={styles.headerActions}>
                            <HeaderActionButton
                                onPress={() => void handleRunNow()}
                                disabled={triggering}
                                hitSlop={10}
                                accessibilityLabel={t('scheduledTasks.runNow')}
                                style={[styles.headerActionBtn, styles.headerLeadingActionBtn]}
                            >
                                {triggering ? (
                                    <ActivityIndicator size="small" color={theme.colors.header.tint} />
                                ) : (
                                    <Ionicons name="play-outline" size={24} color={theme.colors.header.tint} />
                                )}
                            </HeaderActionButton>
                            <HeaderActionButton
                                onPress={() => router.push(`/new?mode=schedule&editScheduledTaskId=${encodeURIComponent(task.id)}`)}
                                hitSlop={10}
                                accessibilityLabel={t('scheduledTasks.editTask')}
                                style={styles.headerActionBtn}
                            >
                                <EditSquareIcon size={24} color={theme.colors.header.tint} />
                            </HeaderActionButton>
                        </View>
                    ) : undefined,
                }}
            />

            {loading || !task ? (
                <View style={styles.center}>
                    {loading ? (
                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                    ) : (
                        <Text style={styles.emptyText}>{t('scheduledTasks.notFound')}</Text>
                    )}
                </View>
            ) : (
                <ItemList
                    refreshControl={
                        <RefreshControl refreshing={refreshing} onRefresh={handleRefresh} />
                    }
                >
                    {/* Prompt */}
                    <ItemGroup title={t('scheduledTasks.promptSection')}>
                        <View style={styles.promptWrap}>
                            <Text style={styles.promptText}>
                                {env?.prompt || t('scheduledTasks.unreadableEnvelope')}
                            </Text>
                        </View>
                    </ItemGroup>

                    {/* Configuration */}
                    <ItemGroup title={t('scheduledTasks.configSection')}>
                        <Item
                            title={t('scheduledTasks.enabled')}
                            rightElement={
                                <Switch
                                    value={task.enabled}
                                    disabled={toggling}
                                    onValueChange={(val) => void handleToggle(val)}
                                />
                            }
                            showChevron={false}
                        />
                        <TruncatedDetailItem
                            title={t('scheduledTasks.schedule')}
                            detail={`${formatScheduleSummary(task.scheduleSpec)} · ${formatNextRunFromIso(task.nextRunAt, task.enabled)}`}
                            tooltipLabel={[
                                t('scheduledTasks.tipSchedule', { value: formatScheduleSummary(task.scheduleSpec) }),
                                t('scheduledTasks.tipNextRun', { value: formatNextRunFromIso(task.nextRunAt, task.enabled) }),
                            ].join('\n')}
                        />
                        <Item
                            title={t('scheduledTasks.machineAndPath')}
                            subtitle={displayPath ? `${displayPath}${env?.useWorktree ? ' (Worktree)' : ''}` : undefined}
                            detail={machineLabel}
                            showChevron={false}
                        />
                        {env && (
                            <TruncatedDetailItem
                                title={t('scheduledTasks.agentAndMode')}
                                detail={[
                                    agentDisplayName(env.agent, env.qoderBuild),
                                    formattedModel,
                                    env.permissionMode,
                                ].filter(Boolean).join(' · ')}
                                tooltipLabel={[
                                    t('scheduledTasks.tipAgent', { value: agentDisplayName(env.agent, env.qoderBuild) }),
                                    t('scheduledTasks.tipModel', {
                                        value: formattedModel ?? t('scheduledTasks.modelDefault'),
                                    }),
                                    t('scheduledTasks.tipPermission', { value: env.permissionMode }),
                                ].join('\n')}
                            />
                        )}
                        <Item
                            title={t('scheduledTasks.sessionMode')}
                            detail={task.sessionMode === 'reuse'
                                ? t('scheduledTasks.sessionModeReuse')
                                : task.sessionMode === 'new_archive'
                                    ? t('scheduledTasks.sessionModeNewArchive')
                                    : t('scheduledTasks.sessionModeNew')}
                            showChevron={false}
                        />
                        {task.sessionMode === 'reuse' && (
                            <Item
                                title={t('scheduledTasks.reuseSessionBound')}
                                subtitle={task.reuseSessionId
                                    ? (reuseSession ? getSessionName(reuseSession) : task.reuseSessionId.slice(0, 12))
                                    : undefined}
                                detail={task.reuseSessionId ? undefined : t('scheduledTasks.reuseSessionUnbound')}
                                rightElement={task.reuseSessionId ? (
                                    <Pressable
                                        onPress={(e) => {
                                            e.stopPropagation?.();
                                            void handleResetReuseSession();
                                        }}
                                        disabled={resettingReuse}
                                        hitSlop={8}
                                        style={styles.cancelChip}
                                    >
                                        <Text style={styles.cancelChipText}>
                                            {t('scheduledTasks.resetReuseSessionAction')}
                                        </Text>
                                    </Pressable>
                                ) : undefined}
                                showChevron={Boolean(task.reuseSessionId)}
                                onPress={task.reuseSessionId ? () => router.push(`/session/${task.reuseSessionId}`) : undefined}
                            />
                        )}
                        <Item
                            title={t('scheduledTasks.notifyPolicy')}
                            detail={task.notifyPolicy === 'always'
                                ? t('scheduledTasks.notifyAlways')
                                : task.notifyPolicy === 'never'
                                    ? t('scheduledTasks.notifyNever')
                                    : t('scheduledTasks.notifyOnError')}
                            showChevron={false}
                        />
                        <Item
                            title={t('scheduledTasks.offlinePolicy')}
                            detail={task.offlinePolicy === 'catch_up'
                                ? t('scheduledTasks.offlineCatchUp')
                                : t('scheduledTasks.offlineSkip')}
                            showChevron={false}
                        />
                        {env?.externalContext?.source === 'dootask' && (
                            <Item
                                title={t('dootask.title')}
                                subtitle={env.externalContext.title}
                                detail={`#${env.externalContext.resourceId}`}
                                onPress={() => router.push(`/dootask/${env.externalContext!.resourceId}`)}
                            />
                        )}
                    </ItemGroup>

                    {/* Run history */}
                    <ItemGroup title={t('scheduledTasks.runsSection', { count: formatScheduledTaskRunsCount(runs.length, runsMeta) })}>
                        {runs.length === 0 ? (
                            <View style={styles.emptyRuns}>
                                <Text style={styles.emptyRunsText}>{t('scheduledTasks.noRunsYet')}</Text>
                            </View>
                        ) : (
                            runs.map((run) => {
                                const display = getRunStatusDisplay(run.status);
                                const active = isScheduledTaskRunActive(run.status);
                                const timeLabel = formatShortDateTime(new Date(run.startedAt ?? run.scheduledFor));
                                const summary = run.outputSummary || run.errorMessage || display.label;
                                return (
                                    <Item
                                        key={run.id}
                                        title={summary}
                                        subtitle={`${timeLabel} · ${display.label}`}
                                        icon={
                                            <View
                                                style={[
                                                    styles.statusDot,
                                                    { backgroundColor: toneColor(display.tone) },
                                                ]}
                                            />
                                        }
                                        rightElement={active ? (
                                            <Pressable
                                                onPress={() => void handleCancelRun(run.id)}
                                                hitSlop={8}
                                                style={styles.cancelChip}
                                            >
                                                <Text style={styles.cancelChipText}>{t('common.cancel')}</Text>
                                            </Pressable>
                                        ) : undefined}
                                        showChevron={!!run.sessionId}
                                        onPress={run.sessionId ? () => router.push(`/session/${run.sessionId}`) : undefined}
                                    />
                                );
                            })
                        )}
                        {runs.length > 0 && runsMeta.hasMore && (
                            <LoadMoreRunsRow
                                loading={loadingMore}
                                label={t('scheduledTasks.loadMoreRuns')}
                                onPress={() => void handleLoadMore()}
                            />
                        )}
                    </ItemGroup>

                    {/* Danger zone */}
                    <ItemGroup>
                        <Item
                            title={t('scheduledTasks.deleteTitle')}
                            destructive
                            showChevron={false}
                            icon={<Ionicons name="trash-outline" size={22} color={theme.colors.textDestructive} />}
                            onPress={() => void handleDelete()}
                        />
                    </ItemGroup>
                </ItemList>
            )}
        </>
    );
});

const stylesheet = StyleSheet.create((theme) => ({
    headerActions: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    headerActionBtn: {
        width: 38,
        height: 38,
        alignItems: 'center',
        justifyContent: 'center',
    },
    headerLeadingActionBtn: {
        marginRight: HEADER_LEADING_ACTION_MARGIN,
    },
    center: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.colors.groupped.background,
    },
    emptyText: {
        fontSize: 14,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    promptWrap: {
        paddingHorizontal: 16,
        paddingVertical: 14,
    },
    promptText: {
        fontSize: 14.5,
        lineHeight: 22,
        color: theme.colors.text,
        ...Typography.default(),
    },
    emptyRuns: {
        paddingVertical: 20,
        alignItems: 'center',
    },
    emptyRunsText: {
        fontSize: 13.5,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    loadMoreRow: {
        minHeight: 46,
        alignItems: 'center',
        justifyContent: 'center',
        paddingVertical: 12,
        paddingHorizontal: 16,
    },
    loadMoreRowPressed: {
        backgroundColor: theme.colors.surfacePressed,
    },
    loadMoreText: {
        fontSize: 14.5,
        color: theme.colors.textLink,
        ...Typography.default('semiBold'),
    },
    statusDot: {
        width: 9,
        height: 9,
        borderRadius: 4.5,
    },
    cancelChip: {
        paddingHorizontal: 10,
        paddingVertical: 4,
        borderRadius: 7,
        backgroundColor: theme.colors.surfacePressed,
    },
    cancelChipText: {
        fontSize: 12,
        color: theme.colors.textDestructive,
        ...Typography.default('semiBold'),
    },
}));
