import React from 'react';
import {
    ActivityIndicator,
    Pressable,
    ScrollView,
    Switch,
    TextInput,
    View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { Modal } from '@/modal';
import { useAllMachines, useSessions } from '@/sync/storage';
import { useMachineNameMap } from '@/hooks/useMachineNameMap';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { getSessionName } from '@/utils/sessionUtils';
import { useBotStore, type BotPanelTab, type BotRecord } from '@/sync/bots/botStore';
import {
    attachSessionWatch,
    deleteBot,
    detachSessionWatch,
    listBotSchedules,
    loadBotMemoryDoc,
    migrateBotHost,
    pauseBotLease,
    resumeBotLease,
    saveBotMemoryDoc,
    syncBotBackgroundSchedules,
    undoBotMemoryDoc,
    updateBotSettings,
    type BotScheduledTaskSummary,
} from '@/sync/bots/botOps';
import { BotAvatar } from './BotVisuals';
import { BotOnboardingSyncModal } from './BotOnboardingSyncModal';
import type { Session } from '@/sync/storageTypes';

const styles = StyleSheet.create((theme) => ({
    root: {
        flex: 1,
        backgroundColor: theme.colors.surface,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 16,
        paddingVertical: 12,
    },
    headerLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        flex: 1,
        minWidth: 0,
    },
    title: {
        fontSize: 15,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    subtitle: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    closeBtn: {
        width: 30,
        height: 30,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
    },
    tabBar: {
        flexDirection: 'row',
        marginHorizontal: 14,
        marginBottom: 10,
        padding: 3,
        borderRadius: 10,
        backgroundColor: theme.colors.input.background,
    },
    tab: {
        flex: 1,
        height: 30,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
    },
    tabActive: {
        backgroundColor: theme.colors.surface,
    },
    tabText: {
        fontSize: 12.5,
        color: theme.colors.textSecondary,
        ...Typography.default('medium'),
    },
    tabTextActive: {
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    scroll: {
        flex: 1,
    },
    scrollContent: {
        paddingHorizontal: 14,
        paddingBottom: 28,
        gap: 10,
    },
    sectionLabel: {
        fontSize: 11.5,
        color: theme.colors.textSecondary,
        letterSpacing: 0.3,
        marginTop: 4,
        ...Typography.default('semiBold'),
    },
    card: {
        borderRadius: 11,
        backgroundColor: theme.colors.input.background,
        padding: 11,
        gap: 8,
    },
    watchRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    watchInfo: {
        flex: 1,
        minWidth: 0,
    },
    watchName: {
        fontSize: 13.5,
        color: theme.colors.text,
        ...Typography.default('medium'),
    },
    watchMeta: {
        fontSize: 11.5,
        color: theme.colors.textSecondary,
        marginTop: 2,
        ...Typography.default(),
    },
    actionRow: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 6,
    },
    chipBtn: {
        paddingHorizontal: 9,
        height: 26,
        borderRadius: 7,
        backgroundColor: theme.colors.surface,
        alignItems: 'center',
        justifyContent: 'center',
        flexDirection: 'row',
        gap: 4,
    },
    chipBtnText: {
        fontSize: 11.5,
        color: theme.colors.text,
        ...Typography.default('medium'),
    },
    primaryBtn: {
        height: 34,
        borderRadius: 9,
        backgroundColor: theme.colors.textLink,
        alignItems: 'center',
        justifyContent: 'center',
        flexDirection: 'row',
        gap: 6,
        paddingHorizontal: 12,
    },
    primaryBtnText: {
        fontSize: 13,
        color: '#FFFFFF',
        ...Typography.default('semiBold'),
    },
    secondaryBtn: {
        height: 34,
        borderRadius: 9,
        backgroundColor: theme.colors.input.background,
        alignItems: 'center',
        justifyContent: 'center',
        flexDirection: 'row',
        gap: 6,
        paddingHorizontal: 12,
    },
    secondaryBtnText: {
        fontSize: 13,
        color: theme.colors.text,
        ...Typography.default('medium'),
    },
    editor: {
        minHeight: 260,
        borderRadius: 10,
        padding: 12,
        backgroundColor: theme.colors.input.background,
        color: theme.colors.text,
        fontSize: 13,
        lineHeight: 19,
        textAlignVertical: 'top',
        ...Typography.mono(),
    },
    switchRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingVertical: 4,
    },
    switchLabel: {
        fontSize: 13,
        color: theme.colors.text,
        ...Typography.default(),
    },
    emptyText: {
        fontSize: 12.5,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        paddingVertical: 16,
        ...Typography.default(),
    },
}));

const TABS: Array<{ key: BotPanelTab; label: string }> = [
    { key: 'watches', label: '监管' },
    { key: 'memory', label: '记忆' },
    { key: 'settings', label: '设置' },
];

export const BotPanel = React.memo(({
    bot,
    onClose,
}: {
    bot: BotRecord;
    onClose: () => void;
}) => {
    const { theme } = useUnistyles();
    const activeTab = useBotStore((s) => s.activePanelTab);
    const setPanelTab = useBotStore((s) => s.setPanelTab);
    const watches = useBotStore((s) => s.watchesByBotId[bot.id] ?? []);
    const allMachines = useAllMachines();
    const machineNames = useMachineNameMap();
    const rawSessions = useSessions();
    const navigateToSession = useNavigateToSession();

    const sessionsById = React.useMemo(() => {
        const map = new Map<string, Session>();
        if (!rawSessions) return map;
        for (const item of rawSessions) {
            if (typeof item !== 'string') {
                map.set(item.id, item);
            }
        }
        return map;
    }, [rawSessions]);

    const [showAttachPicker, setShowAttachPicker] = React.useState(false);
    const [showOnboardingSync, setShowOnboardingSync] = React.useState(false);
    const [schedules, setSchedules] = React.useState<BotScheduledTaskSummary[]>([]);
    const [syncingSchedules, setSyncingSchedules] = React.useState(false);

    React.useEffect(() => {
        if (activeTab !== 'settings') return;
        let cancelled = false;
        listBotSchedules(bot.id)
            .then((rows) => {
                if (!cancelled) setSchedules(rows);
            })
            .catch(() => {});
        return () => {
            cancelled = true;
        };
    }, [activeTab, bot.id]);

    const applyScheduleConfigPatch = async (patch: {
        lookAround?: { enabled: boolean; intervalHours: number; weekdaysOnly: boolean };
        tidyUp?: { enabled: boolean; cadence: 'daily' | 'weekly'; hour: number };
    }) => {
        setSyncingSchedules(true);
        try {
            const updatedBot = await updateBotSettings(bot.id, { configPatch: patch });
            const nextSchedules = await syncBotBackgroundSchedules(updatedBot);
            setSchedules(nextSchedules);
        } catch (err) {
            Modal.alert('更新定时任务失败', err instanceof Error ? err.message : String(err));
        } finally {
            setSyncingSchedules(false);
        }
    };

    const lookAroundCfg = bot.config.lookAround ?? { enabled: false, intervalHours: 4, weekdaysOnly: true };
    const tidyUpCfg = bot.config.tidyUp ?? { enabled: true, cadence: 'daily' as const, hour: 3 };
    const lookAroundSchedule = schedules.find((s) => s.botRunMode === 'look_around');
    const tidyUpSchedule = schedules.find((s) => s.botRunMode === 'tidy_up');

    // Memory tab state
    const [memoryTarget, setMemoryTarget] = React.useState<'memory' | 'soul'>('memory');
    const [memoryText, setMemoryText] = React.useState('');
    const [memoryHasUndo, setMemoryHasUndo] = React.useState(false);
    const [memoryLoading, setMemoryLoading] = React.useState(false);
    const [memorySaving, setMemorySaving] = React.useState(false);

    React.useEffect(() => {
        if (activeTab !== 'memory') return;
        let cancelled = false;
        setMemoryLoading(true);
        loadBotMemoryDoc(bot.id, memoryTarget)
            .then((doc) => {
                if (cancelled) return;
                setMemoryText(doc.content);
                setMemoryHasUndo(doc.hasUndo);
            })
            .catch(() => {})
            .finally(() => {
                if (!cancelled) setMemoryLoading(false);
            });
        return () => {
            cancelled = true;
        };
    }, [activeTab, bot.id, memoryTarget]);

    const watchedIds = React.useMemo(() => new Set(watches.map((w) => w.sessionId)), [watches]);
    const attachableSessions = React.useMemo(() => {
        const list: Session[] = [];
        for (const s of sessionsById.values()) {
            if (s.accessLevel || s.id === bot.homeSessionId) continue;
            if (s.botDataKey === null) continue;
            if (watchedIds.has(s.id)) continue;
            list.push(s);
        }
        return list.slice(0, 20);
    }, [sessionsById, bot.homeSessionId, watchedIds]);

    const hostLabel = bot.hostMachineId ? (machineNames.get(bot.hostMachineId) ?? bot.hostMachineId) : '未指定节点';

    const handleSaveMemory = async () => {
        setMemorySaving(true);
        try {
            const res = await saveBotMemoryDoc(bot.id, memoryTarget, memoryText);
            if (!res.ok) {
                Modal.alert('已拦截写入', res.error);
            } else {
                if (memoryTarget === 'memory') setMemoryHasUndo(true);
                Modal.alert('已保存', `${memoryTarget === 'memory' ? 'MEMORY.md' : 'SOUL.md'} 已加密同步至云端。`);
            }
        } catch (err) {
            Modal.alert('保存失败', err instanceof Error ? err.message : String(err));
        } finally {
            setMemorySaving(false);
        }
    };

    const handleUndoMemory = async () => {
        setMemorySaving(true);
        try {
            const res = await undoBotMemoryDoc(bot.id);
            if (res.ok && typeof res.content === 'string') {
                setMemoryText(res.content);
                Modal.alert('已撤销', 'MEMORY.md 已恢复到上一版本快照。');
            } else {
                Modal.alert('无法撤销', '当前没有可恢复的历史快照。');
            }
        } catch (err) {
            Modal.alert('撤销失败', err instanceof Error ? err.message : String(err));
        } finally {
            setMemorySaving(false);
        }
    };

    return (
        <View style={styles.root}>
            {/* Top Bot identity bar */}
            <View style={styles.header}>
                <View style={styles.headerLeft}>
                    <BotAvatar bot={bot} size={34} hasNeedsYou={bot.itemCounts.needs_you > 0} />
                    <View style={{ flex: 1, minWidth: 0 }}>
                        <Text style={styles.title} numberOfLines={1}>
                            {bot.config.name}
                        </Text>
                        <Text style={styles.subtitle} numberOfLines={1}>
                            @{bot.slug} · {hostLabel}
                        </Text>
                    </View>
                </View>
                <Pressable style={styles.closeBtn} onPress={onClose} accessibilityRole="button" accessibilityLabel="关闭面板">
                    <Ionicons name="close" size={18} color={theme.colors.textSecondary} />
                </Pressable>
            </View>

            {/* Streamlined 3-tab bar: 监管 / 记忆 / 设置 */}
            <View style={styles.tabBar}>
                {TABS.map((tab) => {
                    const active = activeTab === tab.key;
                    return (
                        <Pressable
                            key={tab.key}
                            style={[styles.tab, active && styles.tabActive]}
                            onPress={() => setPanelTab(tab.key)}
                        >
                            <Text style={[styles.tabText, active && styles.tabTextActive]}>{tab.label}</Text>
                        </Pressable>
                    );
                })}
            </View>

            <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
                {activeTab === 'watches' && (
                    <>
                        <Pressable
                            style={styles.primaryBtn}
                            onPress={() => setShowAttachPicker((v) => !v)}
                        >
                            <Ionicons name={showAttachPicker ? 'chevron-up' : 'add'} size={16} color="#FFFFFF" />
                            <Text style={styles.primaryBtnText}>
                                {showAttachPicker ? '收起会话选择' : '托管 / 监听其他会话'}
                            </Text>
                        </Pressable>

                        {showAttachPicker && (
                            <View style={styles.card}>
                                <Text style={styles.sectionLabel}>可接入的非私密会话（跨机）</Text>
                                {attachableSessions.length === 0 ? (
                                    <Text style={styles.emptyText}>暂无其他可接入的非私密会话</Text>
                                ) : (
                                    attachableSessions.map((s) => (
                                        <View key={s.id} style={styles.watchRow}>
                                            <View style={styles.watchInfo}>
                                                <Text style={styles.watchName} numberOfLines={1}>
                                                    {getSessionName(s)}
                                                </Text>
                                                <Text style={styles.watchMeta} numberOfLines={1}>
                                                    {s.metadata?.machineId ? (machineNames.get(s.metadata.machineId) ?? s.metadata.machineId) : '未知机器'}
                                                </Text>
                                            </View>
                                            <View style={styles.actionRow}>
                                                <Pressable
                                                    style={styles.chipBtn}
                                                    onPress={() => {
                                                        void attachSessionWatch(bot.id, s.id, 'manage', { forceTransfer: true })
                                                            .then(() => setShowAttachPicker(false))
                                                            .catch((e) => Modal.alert('托管失败', e instanceof Error ? e.message : String(e)));
                                                    }}
                                                >
                                                    <Text style={styles.chipBtnText}>托管</Text>
                                                </Pressable>
                                                <Pressable
                                                    style={styles.chipBtn}
                                                    onPress={() => {
                                                        void attachSessionWatch(bot.id, s.id, 'observe')
                                                            .then(() => setShowAttachPicker(false))
                                                            .catch((e) => Modal.alert('监听失败', e instanceof Error ? e.message : String(e)));
                                                    }}
                                                >
                                                    <Text style={styles.chipBtnText}>只读</Text>
                                                </Pressable>
                                            </View>
                                        </View>
                                    ))
                                )}
                            </View>
                        )}

                        <Text style={styles.sectionLabel}>当前监管会话（{watches.length}）</Text>
                        {watches.length === 0 ? (
                            <Text style={styles.emptyText}>暂未托管或监听任何会话，可点上方按钮接入。</Text>
                        ) : (
                            watches.map((w) => {
                                const sess = sessionsById.get(w.sessionId);
                                const name = sess ? getSessionName(sess) : w.sessionId;
                                const machine = sess?.metadata?.machineId
                                    ? (machineNames.get(sess.metadata.machineId) ?? sess.metadata.machineId)
                                    : null;
                                const isManaged = w.mode === 'manage';
                                const isPaused = isManaged && w.manageState === 'paused_by_human';

                                return (
                                    <View key={w.id} style={styles.card}>
                                        <Pressable
                                            style={styles.watchRow}
                                            onPress={() => navigateToSession(w.sessionId)}
                                        >
                                            <View style={styles.watchInfo}>
                                                <Text style={styles.watchName} numberOfLines={1}>{name}</Text>
                                                <Text style={styles.watchMeta} numberOfLines={1}>
                                                    {isPaused
                                                        ? '✋ 已软接管暂停'
                                                        : isManaged
                                                            ? `🤖 托管中 · 自动轮次 ${w.autoTurnCount}/${w.maxAutoTurns}`
                                                            : '👁 只读监听'}
                                                    {machine ? ` · ${machine}` : ''}
                                                </Text>
                                            </View>
                                            <Ionicons name="chevron-forward" size={14} color={theme.colors.textSecondary} />
                                        </Pressable>
                                        <View style={styles.actionRow}>
                                            {isManaged ? (
                                                <Pressable
                                                    style={styles.chipBtn}
                                                    onPress={() => {
                                                        const fn = isPaused ? resumeBotLease : pauseBotLease;
                                                        void fn(w.sessionId).catch((e) =>
                                                            Modal.alert('操作失败', e instanceof Error ? e.message : String(e)),
                                                        );
                                                    }}
                                                >
                                                    <Text style={styles.chipBtnText}>{isPaused ? '交回托管' : '暂停托管'}</Text>
                                                </Pressable>
                                            ) : (
                                                <Pressable
                                                    style={styles.chipBtn}
                                                    onPress={() => {
                                                        void attachSessionWatch(bot.id, w.sessionId, 'manage', { forceTransfer: true }).catch((e) =>
                                                            Modal.alert('切换失败', e instanceof Error ? e.message : String(e)),
                                                        );
                                                    }}
                                                >
                                                    <Text style={styles.chipBtnText}>升级托管</Text>
                                                </Pressable>
                                            )}
                                            <Pressable
                                                style={styles.chipBtn}
                                                onPress={() => {
                                                    void detachSessionWatch(bot.id, w.sessionId).catch((e) =>
                                                        Modal.alert('移除失败', e instanceof Error ? e.message : String(e)),
                                                    );
                                                }}
                                            >
                                                <Text style={styles.chipBtnText}>移除</Text>
                                            </Pressable>
                                        </View>
                                    </View>
                                );
                            })
                        )}
                    </>
                )}

                {activeTab === 'memory' && (
                    <>
                        <View style={styles.actionRow}>
                            <Pressable
                                style={[styles.chipBtn, memoryTarget === 'memory' && { backgroundColor: theme.colors.textLink }]}
                                onPress={() => setMemoryTarget('memory')}
                            >
                                <Text style={[styles.chipBtnText, memoryTarget === 'memory' && { color: '#FFFFFF' }]}>
                                    MEMORY.md
                                </Text>
                            </Pressable>
                            <Pressable
                                style={[styles.chipBtn, memoryTarget === 'soul' && { backgroundColor: theme.colors.textLink }]}
                                onPress={() => setMemoryTarget('soul')}
                            >
                                <Text style={[styles.chipBtnText, memoryTarget === 'soul' && { color: '#FFFFFF' }]}>
                                    SOUL.md
                                </Text>
                            </Pressable>
                        </View>

                        {memoryLoading ? (
                            <ActivityIndicator style={{ marginVertical: 32 }} />
                        ) : (
                            <>
                                <TextInput
                                    style={styles.editor}
                                    multiline
                                    value={memoryText}
                                    onChangeText={setMemoryText}
                                    placeholder={
                                        memoryTarget === 'memory'
                                            ? '记录长期研发偏好、项目约定（自动拦截疑似密钥/Token）…'
                                            : '定义 Bot 的角色人格、汇报风格与边界…'
                                    }
                                    placeholderTextColor={theme.colors.textSecondary}
                                />
                                <View style={styles.actionRow}>
                                    <Pressable
                                        style={[styles.primaryBtn, { flex: 1 }]}
                                        disabled={memorySaving}
                                        onPress={handleSaveMemory}
                                    >
                                        <Text style={styles.primaryBtnText}>
                                            {memorySaving ? '保存中…' : '加密保存'}
                                        </Text>
                                    </Pressable>
                                    {memoryTarget === 'memory' && memoryHasUndo && (
                                        <Pressable
                                            style={styles.secondaryBtn}
                                            disabled={memorySaving}
                                            onPress={handleUndoMemory}
                                        >
                                            <Ionicons name="arrow-undo-outline" size={14} color={theme.colors.text} />
                                            <Text style={styles.secondaryBtnText}>Undo</Text>
                                        </Pressable>
                                    )}
                                </View>
                            </>
                        )}
                    </>
                )}

                {activeTab === 'settings' && (
                    <>
                        <Text style={styles.sectionLabel}>宿主机一键迁移（账号级资产）</Text>
                        <View style={styles.card}>
                            {allMachines.map((m) => {
                                const isCurrent = bot.hostMachineId === m.id;
                                const label = m.metadata?.displayName || m.metadata?.host || m.id;
                                return (
                                    <Pressable
                                        key={m.id}
                                        style={styles.watchRow}
                                        onPress={() => {
                                            if (isCurrent) return;
                                            void migrateBotHost(bot.id, m.id).catch((e) =>
                                                Modal.alert('迁移失败', e instanceof Error ? e.message : String(e)),
                                            );
                                        }}
                                    >
                                        <Text style={styles.watchName} numberOfLines={1}>{label}</Text>
                                        <Ionicons
                                            name={isCurrent ? 'checkmark-circle' : 'ellipse-outline'}
                                            size={18}
                                            color={isCurrent ? theme.colors.textLink : theme.colors.textSecondary}
                                        />
                                    </Pressable>
                                );
                            })}
                        </View>

                        <Text style={styles.sectionLabel}>运行控制</Text>
                        <View style={styles.card}>
                            <View style={styles.switchRow}>
                                <Text style={styles.switchLabel}>全局管理非私密会话</Text>
                                <Switch
                                    value={bot.scopeMode === 'global'}
                                    onValueChange={(v) => {
                                        void updateBotSettings(bot.id, { scopeMode: v ? 'global' : 'scoped' });
                                    }}
                                />
                            </View>
                            <View style={styles.switchRow}>
                                <Text style={styles.switchLabel}>启用 Bot 自动运行</Text>
                                <Switch
                                    value={bot.status === 'active'}
                                    onValueChange={(v) => {
                                        void updateBotSettings(bot.id, { status: v ? 'active' : 'paused' });
                                    }}
                                />
                            </View>
                        </View>

                        <Text style={styles.sectionLabel}>自主后台任务（复用 ScheduledTask）</Text>
                        <View style={styles.card}>
                            <View style={styles.switchRow}>
                                <View style={{ flex: 1, paddingRight: 8 }}>
                                    <Text style={styles.switchLabel}>Look around 只读巡检</Text>
                                    <Text style={styles.watchMeta}>
                                        硬只读（MCP 写工具不注册）
                                        {lookAroundSchedule?.lastRunStatus ? ` · 上次：${lookAroundSchedule.lastRunStatus}` : ''}
                                    </Text>
                                </View>
                                <Switch
                                    disabled={syncingSchedules}
                                    value={lookAroundCfg.enabled}
                                    onValueChange={(enabled) => {
                                        void applyScheduleConfigPatch({
                                            lookAround: { ...lookAroundCfg, enabled },
                                        });
                                    }}
                                />
                            </View>
                            {lookAroundCfg.enabled && (
                                <View style={styles.actionRow}>
                                    {[2, 4, 8].map((hours) => (
                                        <Pressable
                                            key={hours}
                                            style={[
                                                styles.chipBtn,
                                                lookAroundCfg.intervalHours === hours && { backgroundColor: theme.colors.textLink },
                                            ]}
                                            disabled={syncingSchedules}
                                            onPress={() => {
                                                void applyScheduleConfigPatch({
                                                    lookAround: { ...lookAroundCfg, intervalHours: hours },
                                                });
                                            }}
                                        >
                                            <Text
                                                style={[
                                                    styles.chipBtnText,
                                                    lookAroundCfg.intervalHours === hours && { color: '#FFFFFF' },
                                                ]}
                                            >
                                                每 {hours} 小时
                                            </Text>
                                        </Pressable>
                                    ))}
                                </View>
                            )}

                            <View style={[styles.switchRow, { marginTop: 6 }]}>
                                <View style={{ flex: 1, paddingRight: 8 }}>
                                    <Text style={styles.switchLabel}>Tidy-up 夜间记忆整理</Text>
                                    <Text style={styles.watchMeta}>
                                        零工具运行 · 原子补丁 + 一键 Undo
                                        {tidyUpSchedule?.lastRunStatus ? ` · 上次：${tidyUpSchedule.lastRunStatus}` : ''}
                                    </Text>
                                </View>
                                <Switch
                                    disabled={syncingSchedules}
                                    value={tidyUpCfg.enabled}
                                    onValueChange={(enabled) => {
                                        void applyScheduleConfigPatch({
                                            tidyUp: { ...tidyUpCfg, enabled },
                                        });
                                    }}
                                />
                            </View>
                            {tidyUpCfg.enabled && (
                                <View style={styles.actionRow}>
                                    {([
                                        { cadence: 'daily' as const, label: '每天' },
                                        { cadence: 'weekly' as const, label: '每周' },
                                    ]).map((opt) => (
                                        <Pressable
                                            key={opt.cadence}
                                            style={[
                                                styles.chipBtn,
                                                tidyUpCfg.cadence === opt.cadence && { backgroundColor: theme.colors.textLink },
                                            ]}
                                            disabled={syncingSchedules}
                                            onPress={() => {
                                                void applyScheduleConfigPatch({
                                                    tidyUp: { ...tidyUpCfg, cadence: opt.cadence },
                                                });
                                            }}
                                        >
                                            <Text
                                                style={[
                                                    styles.chipBtnText,
                                                    tidyUpCfg.cadence === opt.cadence && { color: '#FFFFFF' },
                                                ]}
                                            >
                                                {opt.label}
                                            </Text>
                                        </Pressable>
                                    ))}
                                    {[2, 3, 4].map((hour) => (
                                        <Pressable
                                            key={hour}
                                            style={[
                                                styles.chipBtn,
                                                tidyUpCfg.hour === hour && { backgroundColor: theme.colors.textLink },
                                            ]}
                                            disabled={syncingSchedules}
                                            onPress={() => {
                                                void applyScheduleConfigPatch({
                                                    tidyUp: { ...tidyUpCfg, hour },
                                                });
                                            }}
                                        >
                                            <Text
                                                style={[
                                                    styles.chipBtnText,
                                                    tidyUpCfg.hour === hour && { color: '#FFFFFF' },
                                                ]}
                                            >
                                                0{hour}:00
                                            </Text>
                                        </Pressable>
                                    ))}
                                </View>
                            )}
                        </View>

                        <Pressable
                            style={styles.secondaryBtn}
                            onPress={() => setShowOnboardingSync(true)}
                        >
                            <Ionicons name="key-outline" size={15} color={theme.colors.text} />
                            <Text style={styles.secondaryBtnText}>历史会话加密授权引导（支持排除私密）</Text>
                        </Pressable>

                        <Pressable
                            style={[styles.secondaryBtn, { backgroundColor: theme.dark ? 'rgba(239,68,68,0.16)' : 'rgba(239,68,68,0.10)' }]}
                            onPress={() => {
                                Modal.alert('删除 Bot', `确定永久删除「${bot.config.name}」及其所有托管监听吗？`, [
                                    { text: '取消', style: 'cancel' },
                                    {
                                        text: '删除',
                                        style: 'destructive',
                                        onPress: () => {
                                            void deleteBot(bot.id).catch((e) =>
                                                Modal.alert('删除失败', e instanceof Error ? e.message : String(e)),
                                            );
                                        },
                                    },
                                ]);
                            }}
                        >
                            <Ionicons name="trash-outline" size={15} color="#EF4444" />
                            <Text style={[styles.secondaryBtnText, { color: '#EF4444' }]}>删除此 Bot</Text>
                        </Pressable>
                    </>
                )}
            </ScrollView>
            <BotOnboardingSyncModal
                visible={showOnboardingSync}
                onClose={() => setShowOnboardingSync(false)}
            />
        </View>
    );
});
