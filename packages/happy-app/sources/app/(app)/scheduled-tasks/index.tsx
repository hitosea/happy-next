import * as React from 'react';
import { ActivityIndicator, Pressable, RefreshControl, Text, View } from 'react-native';
import { Stack, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { Switch } from '@/components/Switch';
import { Typography } from '@/constants/Typography';
import { useAllMachines, useScheduledTaskLastViewedAt, useScheduledTasks, useScheduledTasksLoaded } from '@/sync/storage';
import { sync } from '@/sync/sync';
import { t } from '@/text';
import { Modal } from '@/modal';
import { agentDisplayName } from '@/utils/agentChoice';
import { getScheduledTaskDot } from '@/utils/scheduledTaskDot';
import { formatNextRunFromIso, formatScheduleSummary } from '@/components/scheduledTasks/scheduleDisplay';
import { ScheduledTaskStatusDot } from '@/components/scheduledTasks/ScheduledTaskStatusDot';

export default React.memo(function ScheduledTasksScreen() {
    const { theme } = useUnistyles();
    const styles = stylesheet;
    const router = useRouter();
    const tasks = useScheduledTasks();
    const loaded = useScheduledTasksLoaded();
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

    return (
        <>
            <Stack.Screen
                options={{
                    headerTitle: t('scheduledTasks.title'),
                    headerRight: () => (
                        <Pressable
                            onPress={handleCreate}
                            hitSlop={12}
                            accessibilityLabel={t('scheduledTasks.newTask')}
                            style={styles.headerAddButton}
                        >
                            <Ionicons name="add" size={26} color={theme.colors.header.tint} />
                        </Pressable>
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
                    <ItemGroup title={t('scheduledTasks.listHeader', { count: tasks.length })}>
                        {tasks.map((task) => {
                            const env = task.envelope;
                            const title = env?.title?.trim() || env?.prompt?.slice(0, 32) || t('scheduledTasks.untitled');
                            const machineName = machineNameById.get(task.machineId) ?? task.machineId.slice(0, 8);
                            const agentLabel = env ? agentDisplayName(env.agent, env.qoderBuild) : '';
                            const schedLabel = formatScheduleSummary(task.scheduleSpec);
                            const nextLabel = formatNextRunFromIso(task.nextRunAt, task.enabled);
                            const subtitle = [schedLabel, machineName, agentLabel, nextLabel].filter(Boolean).join(' · ');
                            const statusDot = getScheduledTaskDot(task, lastViewedByTaskId[task.id] ?? 0);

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
                        })}
                    </ItemGroup>
                </ItemList>
            )}
        </>
    );
});

const stylesheet = StyleSheet.create((theme) => ({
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
}));
