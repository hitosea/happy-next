import * as React from 'react';
import {
    ActivityIndicator,
    FlatList,
    Platform,
    Pressable,
    RefreshControl,
    ScrollView,
    Text,
    View,
} from 'react-native';
import { Stack, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { isScheduledTaskRunActive } from 'happy-wire';
import { HeaderActionButton } from '@/components/NativeMenu';
import { RowContextMenu } from '@/components/RowContextMenu';
import type { ActionMenuItem } from '@/components/ActionMenu';
import { layout } from '@/components/layout';
import { showToast } from '@/components/Toast';
import { Typography } from '@/constants/Typography';
import {
    storage,
    useAllMachines,
    useScheduledTaskLastViewedAt,
    useScheduledTaskTabDot,
    useScheduledTaskTabMeta,
    useScheduledTaskTabTasks,
    useScheduledTasksSummary,
    useUnreadScheduledTaskCount,
} from '@/sync/storage';
import { sync } from '@/sync/sync';
import { t } from '@/text';
import { Modal } from '@/modal';
import { webTitle } from '@/components/CliUpdateIndicator';
import { markAllScheduledTasksReadWithFeedback } from '@/hooks/useMarkAllRead';
import { MARK_ALL_READ_MIN_COUNT } from '@/utils/markAllRead';
import { agentDisplayName } from '@/utils/agentChoice';
import { getScheduledTaskDot } from '@/utils/scheduledTaskDot';
import {
    getScheduledTaskInactiveKind,
    getScheduledTaskListBucket,
    isScheduledTaskResumable,
} from '@/utils/scheduledTaskList';
import {
    buildEnabledTaskSections,
    buildInactiveTaskSections,
    flattenScheduledTaskSections,
    isTaskScheduledToday,
    shouldShowInactiveFilterChips,
    type ScheduledTaskFlatRow,
    type ScheduledTaskSectionKey,
} from '@/utils/scheduledTaskGrouping';
import {
    formatCompactScheduleSummary,
    formatCompactTimeAnchor,
    getRunStatusDisplay,
} from '@/components/scheduledTasks/scheduleDisplay';
import { ScheduledTaskStatusDot } from '@/components/scheduledTasks/ScheduledTaskStatusDot';
import {
    DEFAULT_SCHEDULED_TASKS_PAGE_SIZE,
    type DecryptedScheduledTask,
    type ScheduledTaskInactiveFilter,
    type ScheduledTaskListBucket,
    type ScheduledTaskTab,
} from '@/sync/apiScheduledTasks';

const ABNORMAL_LAST_RUN_STATUSES = new Set([
    'failed',
    'timed_out',
    'skipped_offline',
    'skipped_overlap',
]);

function getSectionLabel(sectionKey: Exclude<ScheduledTaskSectionKey, 'flat'>): string {
    switch (sectionKey) {
        case 'today':
            return t('scheduledTasks.sectionToday');
        case 'recurring':
            return t('scheduledTasks.sectionRecurring');
        case 'upcoming':
            return t('scheduledTasks.sectionUpcoming');
        case 'paused':
            return t('scheduledTasks.sectionPaused');
        case 'completed':
            return t('scheduledTasks.sectionCompleted');
    }
}

export default React.memo(function ScheduledTasksScreen() {
    const { theme } = useUnistyles();
    const styles = stylesheet;
    const router = useRouter();
    const [activeTab, setActiveTab] = React.useState<ScheduledTaskTab>('enabled');
    const [inactiveFilter, setInactiveFilter] = React.useState<ScheduledTaskInactiveFilter>('all');
    const activeBucket: ScheduledTaskListBucket = getScheduledTaskListBucket(activeTab, inactiveFilter);
    const tasks = useScheduledTaskTabTasks(activeBucket);
    const inactiveAllTasks = useScheduledTaskTabTasks('inactive');
    const meta = useScheduledTaskTabMeta(activeBucket);
    const summary = useScheduledTasksSummary();
    const enabledTabDot = useScheduledTaskTabDot('enabled');
    const inactiveTabDot = useScheduledTaskTabDot('inactive');
    const unreadCount = useUnreadScheduledTaskCount();
    const lastViewedByTaskId = useScheduledTaskLastViewedAt();
    const machines = useAllMachines();
    const [refreshing, setRefreshing] = React.useState(false);
    const [loadingMore, setLoadingMore] = React.useState(false);
    const loadingMoreBucketRef = React.useRef<ScheduledTaskListBucket | null>(null);
    const [togglingIds, setTogglingIds] = React.useState<Record<string, boolean>>({});

    React.useEffect(() => {
        loadingMoreBucketRef.current = null;
        setLoadingMore(false);
        setRefreshing(false);
        const alreadyLoaded = storage.getState().scheduledTaskTabs[activeBucket].loaded;
        void sync.refreshScheduledTasksTab(activeBucket, { preserveOlder: alreadyLoaded });
    }, [activeBucket]);

    const machineNameById = React.useMemo(() => {
        const map = new Map<string, string>();
        for (const m of machines) {
            map.set(m.id, m.metadata?.displayName || m.metadata?.host || m.id.slice(0, 8));
        }
        return map;
    }, [machines]);

    const handleRefresh = React.useCallback(async () => {
        setRefreshing(true);
        try {
            await sync.refreshScheduledTasksTab(activeBucket, { preserveOlder: false });
        } finally {
            setRefreshing(false);
        }
    }, [activeBucket]);

    const handleLoadMore = React.useCallback(() => {
        if (loadingMoreBucketRef.current === activeBucket || !meta.hasMore || !meta.nextCursor) return;
        const bucketAtStart = activeBucket;
        loadingMoreBucketRef.current = bucketAtStart;
        setLoadingMore(true);
        void sync.loadMoreScheduledTasksTab(bucketAtStart)
            .catch((error) => {
                console.warn(`[scheduled-tasks] Failed to load more (${bucketAtStart}):`, error);
            })
            .finally(() => {
                if (loadingMoreBucketRef.current === bucketAtStart) {
                    loadingMoreBucketRef.current = null;
                    setLoadingMore(false);
                }
            });
    }, [activeBucket, meta.hasMore, meta.nextCursor]);

    // If all currently loaded items on this bucket were toggled away or deleted while more pages exist,
    // automatically pull the next page so the list never appears falsely empty.
    React.useEffect(() => {
        if (meta.loaded && tasks.length === 0 && meta.hasMore && loadingMoreBucketRef.current !== activeBucket) {
            handleLoadMore();
        }
    }, [activeBucket, meta.loaded, meta.hasMore, tasks.length, handleLoadMore]);

    const handleToggle = React.useCallback((taskId: string, nextEnabled: boolean) => {
        setTogglingIds((prev) => ({ ...prev, [taskId]: true }));
        void sync.updateScheduledTask(taskId, { enabled: nextEnabled })
            .catch((error) => {
                Modal.alert(t('common.error'), error instanceof Error ? error.message : String(error));
            })
            .finally(() => {
                setTogglingIds((prev) => {
                    const next = { ...prev };
                    delete next[taskId];
                    return next;
                });
            });
    }, []);

    const handleRunNow = React.useCallback(async (task: DecryptedScheduledTask) => {
        const confirmed = await Modal.confirm(
            t('scheduledTasks.runNowConfirmTitle'),
            t('scheduledTasks.runNowConfirmMessage'),
            {
                cancelText: t('common.cancel'),
                confirmText: t('scheduledTasks.runNow'),
            },
        );
        if (!confirmed) return;
        try {
            await sync.triggerScheduledTaskNow(task.id, task.machineId);
            showToast(t('scheduledTasks.triggeredToast'));
        } catch (error) {
            Modal.alert(t('common.error'), error instanceof Error ? error.message : String(error));
        }
    }, []);

    const handleDeleteTask = React.useCallback(async (task: DecryptedScheduledTask) => {
        const confirmed = await Modal.confirm(
            t('scheduledTasks.deleteTitle'),
            t('scheduledTasks.deleteConfirm'),
            {
                cancelText: t('common.cancel'),
                confirmText: t('common.delete'),
                destructive: true,
            },
        );
        if (!confirmed) return;
        try {
            await sync.deleteScheduledTask(task.id);
        } catch (error) {
            Modal.alert(t('common.error'), error instanceof Error ? error.message : String(error));
        }
    }, []);

    const handleCreate = React.useCallback(() => {
        router.push('/new?mode=schedule');
    }, [router]);

    const handleMarkAllRead = React.useCallback(() => {
        markAllScheduledTasksReadWithFeedback();
    }, []);

    const buildTaskMenuItems = React.useCallback((task: DecryptedScheduledTask): ActionMenuItem[] => {
        const items: ActionMenuItem[] = [];
        const isResumable = isScheduledTaskResumable(task);

        if (task.enabled) {
            items.push({
                label: t('scheduledTasks.runNow'),
                icon: { ionicon: 'play-outline', sfSymbol: 'play' },
                onPress: () => { void handleRunNow(task); },
            });
            items.push({
                label: t('scheduledTasks.pauseAction'),
                icon: { ionicon: 'pause-outline', sfSymbol: 'pause' },
                onPress: () => handleToggle(task.id, false),
            });
        } else if (isResumable) {
            items.push({
                label: t('scheduledTasks.resumeTaskAction'),
                icon: { ionicon: 'play-outline', sfSymbol: 'play' },
                onPress: () => handleToggle(task.id, true),
            });
        }

        items.push({
            label: t('common.delete'),
            icon: { ionicon: 'trash-outline', sfSymbol: 'trash' },
            destructive: true,
            startsSection: items.length > 0,
            onPress: () => { void handleDeleteTask(task); },
        });
        return items;
    }, [handleDeleteTask, handleRunNow, handleToggle]);

    const totalCount = summary
        ? summary.enabledCount + summary.inactiveCount
        : null;

    // Derive inactive sub-counts from server summary when available, or fall back to loaded tasks.
    const inactiveSubCounts = React.useMemo(() => {
        if (
            typeof summary?.inactiveCompletedCount === 'number'
            && typeof summary?.inactivePausedCount === 'number'
        ) {
            return {
                all: summary.inactiveCount,
                completed: summary.inactiveCompletedCount,
                paused: summary.inactivePausedCount,
            };
        }
        let completed = 0;
        let paused = 0;
        const nowMs = Date.now();
        for (const task of inactiveAllTasks) {
            if (task.enabled) continue;
            if (getScheduledTaskInactiveKind(task, nowMs) === 'completed') completed += 1;
            else paused += 1;
        }
        return {
            all: summary?.inactiveCount ?? inactiveAllTasks.length,
            completed,
            paused,
        };
    }, [inactiveAllTasks, summary?.inactiveCompletedCount, summary?.inactiveCount, summary?.inactivePausedCount]);

    const showInactiveFilters = activeTab === 'inactive' && shouldShowInactiveFilterChips({
        completedCount: inactiveSubCounts.completed,
        pausedCount: inactiveSubCounts.paused,
        activeFilter: inactiveFilter,
    });

    const flatRows = React.useMemo<ScheduledTaskFlatRow[]>(() => {
        if (tasks.length === 0) return [];
        const sections = activeTab === 'enabled'
            ? buildEnabledTaskSections(tasks)
            : buildInactiveTaskSections(tasks, inactiveFilter);
        return flattenScheduledTaskSections(sections);
    }, [activeTab, inactiveFilter, tasks]);

    const enabledTabLabel = summary
        ? t('scheduledTasks.enabledSection', { count: summary.enabledCount })
        : t('scheduledTasks.tabEnabled');
    const inactiveTabLabel = summary
        ? t('scheduledTasks.inactiveToggle', { count: summary.inactiveCount })
        : t('scheduledTasks.tabInactive');

    const listHeader = React.useMemo(() => (
        <View style={styles.tabWrapper}>
            <View style={styles.tabInner}>
                <View style={styles.segmentedBar}>
                    <Pressable
                        onPress={() => setActiveTab('enabled')}
                        accessibilityRole="tab"
                        accessibilityState={{ selected: activeTab === 'enabled' }}
                        style={[styles.segTab, activeTab === 'enabled' && styles.segTabActive]}
                    >
                        <View style={styles.segTabContent}>
                            <Text
                                style={[styles.segTabText, activeTab === 'enabled' && styles.segTabTextActive]}
                                numberOfLines={1}
                            >
                                {enabledTabLabel}
                            </Text>
                            <ScheduledTaskStatusDot dot={enabledTabDot} size={6} />
                        </View>
                    </Pressable>
                    <Pressable
                        onPress={() => setActiveTab('inactive')}
                        accessibilityRole="tab"
                        accessibilityState={{ selected: activeTab === 'inactive' }}
                        style={[styles.segTab, activeTab === 'inactive' && styles.segTabActive]}
                    >
                        <View style={styles.segTabContent}>
                            <Text
                                style={[styles.segTabText, activeTab === 'inactive' && styles.segTabTextActive]}
                                numberOfLines={1}
                            >
                                {inactiveTabLabel}
                            </Text>
                            <ScheduledTaskStatusDot dot={inactiveTabDot} size={6} />
                        </View>
                    </Pressable>
                </View>

                {showInactiveFilters && (
                    <ScrollView
                        horizontal
                        showsHorizontalScrollIndicator={false}
                        contentContainerStyle={styles.filterChipsRow}
                    >
                        {(
                            [
                                { key: 'all', label: t('scheduledTasks.filterAll', { count: inactiveSubCounts.all }) },
                                { key: 'completed', label: t('scheduledTasks.filterCompleted', { count: inactiveSubCounts.completed }) },
                                { key: 'paused', label: t('scheduledTasks.filterPaused', { count: inactiveSubCounts.paused }) },
                            ] as const
                        ).map((chip) => {
                            const selected = inactiveFilter === chip.key;
                            return (
                                <Pressable
                                    key={chip.key}
                                    onPress={() => setInactiveFilter(chip.key)}
                                    accessibilityRole="button"
                                    accessibilityState={{ selected }}
                                    style={[
                                        styles.filterChip,
                                        selected && styles.filterChipActive,
                                    ]}
                                >
                                    <Text
                                        style={[
                                            styles.filterChipText,
                                            selected && styles.filterChipTextActive,
                                        ]}
                                        numberOfLines={1}
                                    >
                                        {chip.label}
                                    </Text>
                                </Pressable>
                            );
                        })}
                    </ScrollView>
                )}
            </View>
        </View>
    ), [
        activeTab,
        enabledTabDot,
        enabledTabLabel,
        inactiveFilter,
        inactiveSubCounts.all,
        inactiveSubCounts.completed,
        inactiveSubCounts.paused,
        inactiveTabDot,
        inactiveTabLabel,
        showInactiveFilters,
        styles,
    ]);

    const renderRow = React.useCallback(({ item, index }: { item: ScheduledTaskFlatRow; index: number }) => {
        if (item.type === 'section') {
            return (
                <View style={styles.rowWrapper}>
                    <View style={styles.rowContainer}>
                        <View style={[styles.sectionHeader, index === 0 && styles.sectionHeaderFirst]}>
                            <Text style={styles.sectionHeaderTitle} numberOfLines={1}>
                                {getSectionLabel(item.sectionKey)}
                            </Text>
                            <Text style={styles.sectionHeaderCount}>
                                {item.count}
                            </Text>
                        </View>
                    </View>
                </View>
            );
        }

        const { task, isFirst, isLast, sectionKey } = item;
        const env = task.envelope;
        const title = env?.title?.trim() || env?.prompt?.slice(0, 32) || t('scheduledTasks.untitled');
        const machineName = machineNameById.get(task.machineId) ?? task.machineId.slice(0, 8);
        const agentLabel = env ? agentDisplayName(env.agent, env.qoderBuild) : '';
        const hostMeta = [machineName, agentLabel].filter(Boolean).join(' · ');

        const isRunning = Boolean(task.lastRunStatus && isScheduledTaskRunActive(task.lastRunStatus));
        const statusDot = getScheduledTaskDot(task, lastViewedByTaskId[task.id] ?? 0);
        const abnormalStatus = task.lastRunStatus && ABNORMAL_LAST_RUN_STATUSES.has(task.lastRunStatus)
            ? getRunStatusDisplay(task.lastRunStatus)
            : null;
        const isResumable = isScheduledTaskResumable(task);
        const isCompletedOnce = !task.enabled && !isResumable;
        const isFailedRun = task.lastRunStatus === 'failed' || task.lastRunStatus === 'timed_out';
        const isDueToday = task.enabled && isTaskScheduledToday(task);
        const isToggling = Boolean(togglingIds[task.id]);

        const scheduleTag = formatCompactScheduleSummary(task.scheduleSpec);
        const timeAnchor = task.enabled
            ? (isRunning
                ? t('scheduledTasks.status.running')
                : formatCompactTimeAnchor(task.nextRunAt, { omitTodayPrefix: sectionKey === 'today' || isDueToday }))
            : formatCompactTimeAnchor(task.lastRunAt);

        const isErrorBadge = abnormalStatus?.tone === 'error';
        const badgeBg = isErrorBadge ? theme.colors.box.error.background : theme.colors.box.warning.background;
        const badgeTextColor = isErrorBadge ? theme.colors.box.error.text : theme.colors.box.warning.text;

        const menuItems = buildTaskMenuItems(task);

        return (
            <View style={styles.rowWrapper}>
                <View style={styles.rowContainer}>
                    <View
                        style={[
                            styles.rowCard,
                            isFirst && styles.rowCardFirst,
                            isLast && styles.rowCardLast,
                        ]}
                    >
                        <RowContextMenu items={menuItems} title={title}>
                            {(longPressProps) => (
                                <Pressable
                                    onPress={() => router.push(`/scheduled-tasks/${task.id}`)}
                                    {...longPressProps}
                                    style={({ pressed }) => [
                                        styles.taskRow,
                                        pressed && styles.taskRowPressed,
                                    ]}
                                >
                                    <View style={styles.dotColumn}>
                                        {statusDot !== 'none' ? (
                                            <ScheduledTaskStatusDot dot={statusDot} size={7} />
                                        ) : (
                                            <View
                                                style={[
                                                    styles.neutralDot,
                                                    !task.enabled && styles.neutralDotInactive,
                                                ]}
                                            />
                                        )}
                                    </View>

                                    <View style={styles.taskContent}>
                                        <View style={styles.taskTopRow}>
                                            <Text
                                                style={[
                                                    styles.taskTitle,
                                                    !task.enabled && !isFailedRun && styles.taskTitleMuted,
                                                ]}
                                                numberOfLines={1}
                                            >
                                                {title}
                                            </Text>

                                            {isResumable ? (
                                                <Pressable
                                                    onPress={(e) => {
                                                        e.stopPropagation();
                                                        handleToggle(task.id, true);
                                                    }}
                                                    disabled={isToggling}
                                                    hitSlop={8}
                                                    accessibilityRole="button"
                                                    accessibilityLabel={t('scheduledTasks.resumeAction')}
                                                    style={({ pressed }) => [
                                                        styles.resumeButton,
                                                        pressed && !isToggling && styles.resumeButtonPressed,
                                                    ]}
                                                >
                                                    {isToggling ? (
                                                        <ActivityIndicator size="small" color={theme.colors.text} />
                                                    ) : (
                                                        <Text style={styles.resumeButtonText} numberOfLines={1}>
                                                            {t('scheduledTasks.resumeAction')}
                                                        </Text>
                                                    )}
                                                </Pressable>
                                            ) : timeAnchor ? (
                                                <Text
                                                    style={[
                                                        styles.timeAnchor,
                                                        isRunning && styles.timeAnchorRunning,
                                                        !isRunning && isDueToday && styles.timeAnchorToday,
                                                        !task.enabled && styles.timeAnchorMuted,
                                                    ]}
                                                    numberOfLines={1}
                                                >
                                                    {timeAnchor}
                                                </Text>
                                            ) : null}
                                        </View>

                                        <View style={styles.taskBottomRow}>
                                            <View style={styles.tagsRow}>
                                                {isCompletedOnce ? (
                                                    isFailedRun && abnormalStatus ? (
                                                        <View style={[styles.softPill, { backgroundColor: badgeBg }]}>
                                                            <Text
                                                                style={[styles.softPillTextBold, { color: badgeTextColor }]}
                                                                numberOfLines={1}
                                                            >
                                                                {abnormalStatus.label}
                                                            </Text>
                                                        </View>
                                                    ) : (
                                                        <View style={styles.softPill}>
                                                            <Text style={styles.softPillText} numberOfLines={1}>
                                                                {`✓ ${t('scheduledTasks.completedLabel')}`}
                                                            </Text>
                                                        </View>
                                                    )
                                                ) : (
                                                    <View style={styles.softPill}>
                                                        <Text style={styles.softPillText} numberOfLines={1}>
                                                            {scheduleTag}
                                                        </Text>
                                                    </View>
                                                )}

                                                {task.enabled && abnormalStatus && (
                                                    <View style={[styles.softPill, { backgroundColor: badgeBg }]}>
                                                        <Text
                                                            style={[styles.softPillTextBold, { color: badgeTextColor }]}
                                                            numberOfLines={1}
                                                        >
                                                            {abnormalStatus.label}
                                                        </Text>
                                                    </View>
                                                )}

                                                {task.externalSource === 'dootask' && (
                                                    <View style={styles.dtBadge}>
                                                        <Text style={styles.dtBadgeText}>DT</Text>
                                                    </View>
                                                )}

                                                {hostMeta ? (
                                                    <Text style={styles.hostText} numberOfLines={1}>
                                                        {hostMeta}
                                                    </Text>
                                                ) : null}
                                            </View>

                                            {!isResumable && (
                                                <Ionicons
                                                    name="chevron-forward"
                                                    size={14}
                                                    color={theme.colors.groupped.chevron}
                                                />
                                            )}
                                        </View>
                                    </View>
                                </Pressable>
                            )}
                        </RowContextMenu>

                        {!isLast && <View style={styles.rowDivider} />}
                    </View>
                </View>
            </View>
        );
    }, [
        buildTaskMenuItems,
        handleToggle,
        lastViewedByTaskId,
        machineNameById,
        router,
        styles,
        theme.colors.box.error.background,
        theme.colors.box.error.text,
        theme.colors.box.warning.background,
        theme.colors.box.warning.text,
        theme.colors.groupped.chevron,
        theme.colors.text,
        togglingIds,
    ]);

    const keyExtractor = React.useCallback((item: ScheduledTaskFlatRow) => item.key, []);

    const listEmpty = React.useMemo(() => {
        if (!meta.loaded) {
            return (
                <View style={styles.center}>
                    <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                </View>
            );
        }
        const isGloballyEmpty = totalCount === 0;
        let emptyTitle: string;
        if (isGloballyEmpty) {
            emptyTitle = t('scheduledTasks.emptyTitle');
        } else if (activeTab === 'enabled') {
            emptyTitle = t('scheduledTasks.emptyEnabledTitle');
        } else if (inactiveFilter === 'paused') {
            emptyTitle = t('scheduledTasks.emptyPausedTitle');
        } else if (inactiveFilter === 'completed') {
            emptyTitle = t('scheduledTasks.emptyCompletedTitle');
        } else {
            emptyTitle = t('scheduledTasks.emptyInactiveTitle');
        }
        return (
            <View style={styles.center}>
                <Ionicons name="alarm-outline" size={44} color={theme.colors.textSecondary} style={{ marginBottom: 12 }} />
                <Text style={styles.emptyTitle}>{emptyTitle}</Text>
                {(isGloballyEmpty || activeTab === 'enabled') && (
                    <Text style={styles.emptySubtitle}>{t('scheduledTasks.emptyDescription')}</Text>
                )}
                {(isGloballyEmpty || activeTab === 'enabled') && (
                    <Pressable onPress={handleCreate} style={styles.createButton}>
                        <Text style={styles.createButtonText}>{t('scheduledTasks.newTask')}</Text>
                    </Pressable>
                )}
            </View>
        );
    }, [activeTab, handleCreate, inactiveFilter, meta.loaded, styles, theme.colors.textSecondary, totalCount]);

    const listFooter = React.useMemo(() => {
        if (loadingMore) {
            return (
                <View style={styles.footerContainer}>
                    <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                </View>
            );
        }
        if (meta.loaded && !meta.hasMore && tasks.length >= DEFAULT_SCHEDULED_TASKS_PAGE_SIZE) {
            return (
                <View style={styles.footerContainer}>
                    <Text style={styles.footerText}>{t('scheduledTasks.allLoaded')}</Text>
                </View>
            );
        }
        return null;
    }, [loadingMore, meta.hasMore, meta.loaded, styles.footerContainer, styles.footerText, tasks.length, theme.colors.textSecondary]);

    return (
        <>
            <Stack.Screen
                options={{
                    headerTitle: t('scheduledTasks.title'),
                    headerRight: () => (
                        <View style={styles.headerRightRow}>
                            {unreadCount >= MARK_ALL_READ_MIN_COUNT && (
                                <HeaderActionButton
                                    onPress={handleMarkAllRead}
                                    hitSlop={12}
                                    accessibilityLabel={t('scheduledTasks.markAllRead')}
                                    style={styles.headerAddButton}
                                >
                                    <View ref={webTitle(t('scheduledTasks.markAllRead'))} style={styles.headerAddButton}>
                                        <Ionicons name="checkmark-done-outline" size={22} color={theme.colors.header.tint} />
                                    </View>
                                </HeaderActionButton>
                            )}
                            <HeaderActionButton
                                onPress={handleCreate}
                                hitSlop={12}
                                accessibilityLabel={t('scheduledTasks.newTask')}
                                style={styles.headerAddButton}
                            >
                                <View ref={webTitle(t('scheduledTasks.newTask'))} style={styles.headerAddButton}>
                                    <Ionicons name="add" size={26} color={theme.colors.header.tint} />
                                </View>
                            </HeaderActionButton>
                        </View>
                    ),
                }}
            />
            <FlatList
                key={activeBucket}
                data={flatRows}
                renderItem={renderRow}
                keyExtractor={keyExtractor}
                style={styles.list}
                contentInsetAdjustmentBehavior={Platform.OS === 'ios' ? 'automatic' : undefined}
                contentContainerStyle={[
                    styles.listContentContainer,
                    flatRows.length === 0 && styles.listContentEmpty,
                ]}
                ListHeaderComponent={listHeader}
                ListEmptyComponent={listEmpty}
                ListFooterComponent={listFooter}
                refreshControl={
                    <RefreshControl refreshing={refreshing} onRefresh={handleRefresh} />
                }
                onEndReached={meta.hasMore ? handleLoadMore : undefined}
                onEndReachedThreshold={0.3}
                removeClippedSubviews={Platform.OS === 'android'}
                initialNumToRender={15}
                maxToRenderPerBatch={15}
                windowSize={7}
            />
        </>
    );
});

const CARD_RADIUS = Platform.select({ ios: 12, default: 16 });

const stylesheet = StyleSheet.create((theme) => ({
    headerRightRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
    },
    headerAddButton: {
        width: 34,
        height: 34,
        alignItems: 'center',
        justifyContent: 'center',
    },
    list: {
        flex: 1,
        backgroundColor: theme.colors.groupped.background,
    },
    listContentContainer: {
        paddingBottom: Platform.select({ ios: 34, default: 20 }),
    },
    listContentEmpty: {
        flexGrow: 1,
    },
    tabWrapper: {
        alignItems: 'center',
        paddingTop: 14,
        paddingBottom: 12,
    },
    tabInner: {
        width: '100%',
        maxWidth: layout.maxWidth,
        paddingHorizontal: 16,
    },
    segmentedBar: {
        flexDirection: 'row',
        backgroundColor: theme.colors.floatingOverlay.segmentedBackground,
        padding: 3,
        borderRadius: 10,
        gap: 2,
    },
    segTab: {
        flex: 1,
        paddingVertical: 7,
        paddingHorizontal: 8,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
    },
    segTabContent: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
    },
    segTabActive: {
        backgroundColor: theme.colors.floatingOverlay.segmentedSelected,
    },
    segTabText: {
        fontSize: 13.5,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    segTabTextActive: {
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    filterChipsRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        paddingTop: 10,
    },
    filterChip: {
        paddingHorizontal: 11,
        paddingVertical: 5,
        borderRadius: 999,
        backgroundColor: theme.colors.floatingOverlay.segmentedBackground,
    },
    filterChipActive: {
        backgroundColor: theme.colors.button.primary.background,
    },
    filterChipText: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    filterChipTextActive: {
        color: theme.colors.button.primary.tint,
        ...Typography.default('semiBold'),
    },
    rowWrapper: {
        alignItems: 'center',
    },
    rowContainer: {
        width: '100%',
        maxWidth: layout.maxWidth,
        paddingHorizontal: Platform.select({ ios: 0, default: 4 }),
    },
    sectionHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: Platform.select({ ios: 22, default: 18 }),
        paddingTop: 16,
        paddingBottom: 6,
    },
    sectionHeaderFirst: {
        paddingTop: 2,
    },
    sectionHeaderTitle: {
        fontSize: 12,
        color: theme.colors.groupped.sectionTitle,
        ...Typography.default('semiBold'),
    },
    sectionHeaderCount: {
        fontSize: 12,
        color: theme.colors.groupped.sectionTitle,
        opacity: 0.72,
        fontVariant: ['tabular-nums'],
        ...Typography.default(),
    },
    rowCard: {
        backgroundColor: theme.colors.surface,
        marginHorizontal: Platform.select({ ios: 16, default: 12 }),
        overflow: 'hidden',
    },
    rowCardFirst: {
        borderTopLeftRadius: CARD_RADIUS,
        borderTopRightRadius: CARD_RADIUS,
    },
    rowCardLast: {
        borderBottomLeftRadius: CARD_RADIUS,
        borderBottomRightRadius: CARD_RADIUS,
    },
    taskRow: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        paddingHorizontal: 14,
        paddingVertical: 12,
        gap: 10,
    },
    taskRowPressed: {
        backgroundColor: theme.colors.surfacePressed,
    },
    dotColumn: {
        width: 10,
        alignItems: 'center',
        justifyContent: 'center',
        marginTop: 7,
    },
    neutralDot: {
        width: 6,
        height: 6,
        borderRadius: 3,
        backgroundColor: theme.colors.textSecondary,
        opacity: 0.36,
    },
    neutralDotInactive: {
        opacity: 0.22,
    },
    taskContent: {
        flex: 1,
        minWidth: 0,
    },
    taskTopRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
    },
    taskTitle: {
        flex: 1,
        fontSize: 15,
        lineHeight: 20,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    taskTitleMuted: {
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    timeAnchor: {
        fontSize: 12.5,
        color: theme.colors.textSecondary,
        fontVariant: ['tabular-nums'],
        ...Typography.default('semiBold'),
    },
    timeAnchorToday: {
        color: theme.colors.textLink,
    },
    timeAnchorRunning: {
        color: theme.colors.success,
    },
    timeAnchorMuted: {
        ...Typography.default(),
    },
    resumeButton: {
        paddingHorizontal: 11,
        paddingVertical: 4,
        borderRadius: 999,
        backgroundColor: theme.colors.surfaceHigh,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        minWidth: 48,
        alignItems: 'center',
        justifyContent: 'center',
    },
    resumeButtonPressed: {
        opacity: 0.7,
    },
    resumeButtonText: {
        fontSize: 12,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    taskBottomRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        marginTop: 6,
    },
    tagsRow: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        minWidth: 0,
        overflow: 'hidden',
    },
    softPill: {
        backgroundColor: theme.colors.floatingOverlay.segmentedBackground,
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 5,
        flexShrink: 0,
    },
    softPillText: {
        fontSize: 11,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    softPillTextBold: {
        fontSize: 11,
        ...Typography.default('semiBold'),
    },
    dtBadge: {
        backgroundColor: theme.colors.textLink,
        borderRadius: 4,
        paddingHorizontal: 5,
        paddingVertical: 2,
        flexShrink: 0,
    },
    dtBadgeText: {
        color: '#FFFFFF',
        fontSize: 10,
        ...Typography.default('semiBold'),
    },
    hostText: {
        flexShrink: 1,
        fontSize: 11.5,
        color: theme.colors.textSecondary,
        opacity: 0.78,
        ...Typography.default(),
    },
    rowDivider: {
        height: StyleSheet.hairlineWidth,
        backgroundColor: theme.colors.divider,
        marginLeft: 34,
    },
    footerContainer: {
        paddingVertical: 16,
        alignItems: 'center',
        justifyContent: 'center',
    },
    footerText: {
        fontSize: 12.5,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    center: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 32,
        paddingBottom: 48,
    },
    emptyTitle: {
        fontSize: 16,
        color: theme.colors.text,
        marginBottom: 6,
        ...Typography.default('semiBold'),
    },
    emptySubtitle: {
        fontSize: 13.5,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        marginBottom: 20,
        lineHeight: 20,
        ...Typography.default(),
    },
    createButton: {
        backgroundColor: theme.colors.button.primary.background,
        paddingHorizontal: 18,
        paddingVertical: 10,
        borderRadius: 10,
    },
    createButtonText: {
        color: theme.colors.button.primary.tint,
        fontSize: 14,
        ...Typography.default('semiBold'),
    },
}));
