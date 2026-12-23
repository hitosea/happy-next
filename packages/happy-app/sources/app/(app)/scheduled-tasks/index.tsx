import * as React from 'react';
import { ActivityIndicator, FlatList, Platform, Pressable, RefreshControl, Text, View } from 'react-native';
import { Stack, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { HeaderActionButton } from '@/components/NativeMenu';
import { Item } from '@/components/Item';
import { layout } from '@/components/layout';
import { Switch } from '@/components/Switch';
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
import { formatNextRunFromIso, formatScheduleSummary, getRunStatusDisplay } from '@/components/scheduledTasks/scheduleDisplay';
import { ScheduledTaskStatusDot } from '@/components/scheduledTasks/ScheduledTaskStatusDot';
import {
    DEFAULT_SCHEDULED_TASKS_PAGE_SIZE,
    type DecryptedScheduledTask,
    type ScheduledTaskTab,
} from '@/sync/apiScheduledTasks';

const ABNORMAL_LAST_RUN_STATUSES = new Set([
    'failed',
    'timed_out',
    'skipped_offline',
    'skipped_overlap',
]);

export default React.memo(function ScheduledTasksScreen() {
    const { theme } = useUnistyles();
    const styles = stylesheet;
    const router = useRouter();
    const [activeTab, setActiveTab] = React.useState<ScheduledTaskTab>('enabled');
    const tasks = useScheduledTaskTabTasks(activeTab);
    const meta = useScheduledTaskTabMeta(activeTab);
    const summary = useScheduledTasksSummary();
    const enabledTabDot = useScheduledTaskTabDot('enabled');
    const inactiveTabDot = useScheduledTaskTabDot('inactive');
    const unreadCount = useUnreadScheduledTaskCount();
    const lastViewedByTaskId = useScheduledTaskLastViewedAt();
    const machines = useAllMachines();
    const [refreshing, setRefreshing] = React.useState(false);
    const [loadingMore, setLoadingMore] = React.useState(false);
    const loadingMoreTabRef = React.useRef<ScheduledTaskTab | null>(null);
    const [togglingIds, setTogglingIds] = React.useState<Record<string, boolean>>({});

    React.useEffect(() => {
        loadingMoreTabRef.current = null;
        setLoadingMore(false);
        setRefreshing(false);
        const alreadyLoaded = storage.getState().scheduledTaskTabs[activeTab].loaded;
        void sync.refreshScheduledTasksTab(activeTab, { preserveOlder: alreadyLoaded });
    }, [activeTab]);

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
            await sync.refreshScheduledTasksTab(activeTab, { preserveOlder: false });
        } finally {
            setRefreshing(false);
        }
    }, [activeTab]);

    const handleLoadMore = React.useCallback(() => {
        if (loadingMoreTabRef.current === activeTab || !meta.hasMore || !meta.nextCursor) return;
        const tabAtStart = activeTab;
        loadingMoreTabRef.current = tabAtStart;
        setLoadingMore(true);
        void sync.loadMoreScheduledTasksTab(tabAtStart)
            .catch((error) => {
                console.warn(`[scheduled-tasks] Failed to load more (${tabAtStart}):`, error);
            })
            .finally(() => {
                if (loadingMoreTabRef.current === tabAtStart) {
                    loadingMoreTabRef.current = null;
                    setLoadingMore(false);
                }
            });
    }, [activeTab, meta.hasMore, meta.nextCursor]);

    // If all currently loaded items on this tab were toggled away or deleted while more pages exist,
    // automatically pull the next page so the tab never appears falsely empty.
    React.useEffect(() => {
        if (meta.loaded && tasks.length === 0 && meta.hasMore && loadingMoreTabRef.current !== activeTab) {
            handleLoadMore();
        }
    }, [activeTab, meta.loaded, meta.hasMore, tasks.length, handleLoadMore]);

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

    const handleCreate = React.useCallback(() => {
        router.push('/new?mode=schedule');
    }, [router]);

    const handleMarkAllRead = React.useCallback(() => {
        markAllScheduledTasksReadWithFeedback();
    }, []);

    const totalCount = summary
        ? summary.enabledCount + summary.inactiveCount
        : null;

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
            </View>
        </View>
    ), [activeTab, enabledTabDot, enabledTabLabel, inactiveTabDot, inactiveTabLabel, styles]);

    const renderItem = React.useCallback(({ item: task, index }: { item: DecryptedScheduledTask; index: number }) => {
        const env = task.envelope;
        const title = env?.title?.trim() || env?.prompt?.slice(0, 32) || t('scheduledTasks.untitled');
        const machineName = machineNameById.get(task.machineId) ?? task.machineId.slice(0, 8);
        const agentLabel = env ? agentDisplayName(env.agent, env.qoderBuild) : '';
        const schedLabel = formatScheduleSummary(task.scheduleSpec);
        const nextLabel = formatNextRunFromIso(task.nextRunAt, task.enabled);
        const subtitle = [schedLabel, machineName, agentLabel, nextLabel].filter(Boolean).join(' · ');
        const statusDot = getScheduledTaskDot(task, lastViewedByTaskId[task.id] ?? 0);
        const abnormalStatus = task.lastRunStatus && ABNORMAL_LAST_RUN_STATUSES.has(task.lastRunStatus)
            ? getRunStatusDisplay(task.lastRunStatus)
            : null;
        const badgeColor = abnormalStatus?.tone === 'error'
            ? theme.colors.textDestructive
            : theme.colors.warning;
        const isFirst = index === 0;
        const isLast = index === tasks.length - 1;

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
                        <Item
                            title={title}
                            subtitle={subtitle}
                            icon={
                                <View style={styles.iconBox}>
                                    <Ionicons
                                        name="alarm-outline"
                                        size={24}
                                        color={task.enabled ? theme.colors.text : theme.colors.textSecondary}
                                    />
                                    {statusDot !== 'none' && (
                                        <View style={styles.statusDotSlot}>
                                            <ScheduledTaskStatusDot dot={statusDot} size={7} />
                                        </View>
                                    )}
                                </View>
                            }
                            rightElement={
                                <View style={styles.rightRow}>
                                    {abnormalStatus && (
                                        <View style={[styles.statusBadge, { borderColor: badgeColor }]}>
                                            <Text style={[styles.statusBadgeText, { color: badgeColor }]} numberOfLines={1}>
                                                {abnormalStatus.label}
                                            </Text>
                                        </View>
                                    )}
                                    {task.externalSource === 'dootask' && (
                                        <View style={styles.dtBadge}>
                                            <Text style={styles.dtBadgeText}>DT</Text>
                                        </View>
                                    )}
                                    <Switch
                                        value={task.enabled}
                                        disabled={!!togglingIds[task.id]}
                                        onValueChange={(val) => handleToggle(task.id, val)}
                                    />
                                </View>
                            }
                            showChevron={false}
                            showDivider={!isLast}
                            onPress={() => router.push(`/scheduled-tasks/${task.id}`)}
                        />
                    </View>
                </View>
            </View>
        );
    }, [
        handleToggle,
        lastViewedByTaskId,
        machineNameById,
        router,
        styles,
        tasks.length,
        theme.colors.text,
        theme.colors.textDestructive,
        theme.colors.textSecondary,
        theme.colors.warning,
        togglingIds,
    ]);

    const keyExtractor = React.useCallback((item: DecryptedScheduledTask) => item.id, []);

    const listEmpty = React.useMemo(() => {
        if (!meta.loaded) {
            return (
                <View style={styles.center}>
                    <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                </View>
            );
        }
        const isGloballyEmpty = totalCount === 0;
        const emptyTitle = isGloballyEmpty
            ? t('scheduledTasks.emptyTitle')
            : activeTab === 'enabled'
                ? t('scheduledTasks.emptyEnabledTitle')
                : t('scheduledTasks.emptyInactiveTitle');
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
    }, [activeTab, handleCreate, meta.loaded, styles, theme.colors.textSecondary, totalCount]);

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
                key={activeTab}
                data={tasks}
                renderItem={renderItem}
                keyExtractor={keyExtractor}
                style={styles.list}
                contentInsetAdjustmentBehavior={Platform.OS === 'ios' ? 'automatic' : undefined}
                contentContainerStyle={[
                    styles.listContentContainer,
                    tasks.length === 0 && styles.listContentEmpty,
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

const CARD_RADIUS = Platform.select({ ios: 10, default: 16 });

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
        paddingTop: 16,
        paddingBottom: 16,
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
    rowWrapper: {
        alignItems: 'center',
    },
    rowContainer: {
        width: '100%',
        maxWidth: layout.maxWidth,
        paddingHorizontal: Platform.select({ ios: 0, default: 4 }),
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
    iconBox: {
        width: 28,
        height: 28,
        alignItems: 'center',
        justifyContent: 'center',
        position: 'relative',
    },
    statusDotSlot: {
        position: 'absolute',
        top: -4,
        right: -4,
    },
    rightRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    dtBadge: {
        backgroundColor: theme.colors.textLink,
        borderRadius: 4,
        paddingHorizontal: 5,
        paddingVertical: 2,
    },
    dtBadgeText: {
        color: '#FFFFFF',
        fontSize: 10,
        ...Typography.default('semiBold'),
    },
    statusBadge: {
        borderWidth: 1,
        borderRadius: 6,
        paddingHorizontal: 6,
        paddingVertical: 2,
    },
    statusBadgeText: {
        fontSize: 11,
        ...Typography.default('semiBold'),
    },
}));
