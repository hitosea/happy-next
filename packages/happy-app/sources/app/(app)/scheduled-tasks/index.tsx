import * as React from 'react';
import { ActivityIndicator, Pressable, RefreshControl, Text, View } from 'react-native';
import { Stack, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { HeaderActionButton } from '@/components/NativeMenu';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { Switch } from '@/components/Switch';
import { Typography } from '@/constants/Typography';
import { useAllMachines, useScheduledTaskLastViewedAt, useScheduledTasks, useScheduledTasksLoaded, useUnreadScheduledTaskCount } from '@/sync/storage';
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
import type { DecryptedScheduledTask } from '@/sync/apiScheduledTasks';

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
    const tasks = useScheduledTasks();
    const loaded = useScheduledTasksLoaded();
    const unreadCount = useUnreadScheduledTaskCount();
    const lastViewedByTaskId = useScheduledTaskLastViewedAt();
    const machines = useAllMachines();
    const [refreshing, setRefreshing] = React.useState(false);
    const [togglingIds, setTogglingIds] = React.useState<Record<string, boolean>>({});

    React.useEffect(() => {
        void sync.refreshScheduledTasks();
    }, []);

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
            await sync.refreshScheduledTasks();
        } finally {
            setRefreshing(false);
        }
    }, []);

    const handleToggle = React.useCallback(async (taskId: string, nextEnabled: boolean) => {
        setTogglingIds((prev) => ({ ...prev, [taskId]: true }));
        try {
            await sync.updateScheduledTask(taskId, { enabled: nextEnabled });
        } catch (error) {
            Modal.alert(t('common.error'), error instanceof Error ? error.message : String(error));
        } finally {
            setTogglingIds((prev) => {
                const next = { ...prev };
                delete next[taskId];
                return next;
            });
        }
    }, []);

    const handleCreate = React.useCallback(() => {
        router.push('/new?mode=schedule');
    }, [router]);

    const handleMarkAllRead = React.useCallback(() => {
        markAllScheduledTasksReadWithFeedback();
    }, []);

    const { enabledTasks, inactiveTasks } = React.useMemo(() => {
        const enabled: DecryptedScheduledTask[] = [];
        const inactive: DecryptedScheduledTask[] = [];
        for (const task of tasks) {
            if (task.enabled) enabled.push(task);
            else inactive.push(task);
        }
        return { enabledTasks: enabled, inactiveTasks: inactive };
    }, [tasks]);

    const renderTaskItem = React.useCallback((task: DecryptedScheduledTask) => {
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

        return (
            <Item
                key={task.id}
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
                            onValueChange={(val) => void handleToggle(task.id, val)}
                        />
                    </View>
                }
                showChevron={false}
                onPress={() => router.push(`/scheduled-tasks/${task.id}`)}
            />
        );
    }, [handleToggle, lastViewedByTaskId, machineNameById, router, styles, theme.colors.text, theme.colors.textDestructive, theme.colors.textSecondary, theme.colors.warning, togglingIds]);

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
            {!loaded && tasks.length === 0 ? (
                <View style={styles.center}>
                    <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                </View>
            ) : tasks.length === 0 ? (
                <View style={styles.center}>
                    <Ionicons name="alarm-outline" size={44} color={theme.colors.textSecondary} style={{ marginBottom: 12 }} />
                    <Text style={styles.emptyTitle}>{t('scheduledTasks.emptyTitle')}</Text>
                    <Text style={styles.emptySubtitle}>{t('scheduledTasks.emptyDescription')}</Text>
                    <Pressable onPress={handleCreate} style={styles.createButton}>
                        <Text style={styles.createButtonText}>{t('scheduledTasks.newTask')}</Text>
                    </Pressable>
                </View>
            ) : (
                <ItemList
                    refreshControl={
                        <RefreshControl refreshing={refreshing} onRefresh={handleRefresh} />
                    }
                >
                    {enabledTasks.length > 0 && (
                        <ItemGroup title={t('scheduledTasks.enabledSection', { count: enabledTasks.length })}>
                            {enabledTasks.map(renderTaskItem)}
                        </ItemGroup>
                    )}
                    {inactiveTasks.length > 0 && (
                        <ItemGroup title={t('scheduledTasks.inactiveSection', { count: inactiveTasks.length })}>
                            {inactiveTasks.map(renderTaskItem)}
                        </ItemGroup>
                    )}
                </ItemList>
            )}
        </>
    );
});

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
    center: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 32,
        backgroundColor: theme.colors.groupped.background,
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
