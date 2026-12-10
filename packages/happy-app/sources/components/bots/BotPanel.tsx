import React from 'react';
import {
    ActivityIndicator,
    Platform,
    Pressable,
    ScrollView,
    TextInput,
    View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { Switch } from '@/components/Switch';
import { MachineIcon } from '@/components/MachineAvatar';
import { ActionMenuModal } from '@/components/ActionMenuModal';
import type { ActionMenuItem } from '@/components/ActionMenu';
import { Modal } from '@/modal';
import { useAllMachines, useSessions } from '@/sync/storage';
import { useMachineNameMap } from '@/hooks/useMachineNameMap';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { getSessionName } from '@/utils/sessionUtils';
import { isMachineOnline } from '@/utils/machineUtils';
import { useBotStore, type BotPanelTab, type BotRecord, type BotWatchRecord } from '@/sync/bots/botStore';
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
import { BotAvatar, BotHeaderStatusIcon, SessionAgentCircleIcon } from './BotVisuals';
import { SessionAvatarPicker } from '@/components/SessionAvatarPicker';
import { BotOnboardingSyncModal } from './BotOnboardingSyncModal';
import type { Session } from '@/sync/storageTypes';

const styles = StyleSheet.create((theme) => ({
    root: {
        flex: 1,
        backgroundColor: theme.colors.groupped.background,
    },
    headerBar: {
        backgroundColor: theme.colors.surface,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
        paddingBottom: 12,
    },
    headerBarEmbedded: {
        backgroundColor: theme.colors.groupped.background,
        borderBottomWidth: 0,
        paddingTop: 8,
        paddingBottom: 4,
    },
    headerRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 16,
        paddingTop: 12,
        paddingBottom: 10,
    },
    headerLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        flex: 1,
        minWidth: 0,
    },
    title: {
        fontSize: 16,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    subtitle: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        marginTop: 1,
        ...Typography.default(),
    },
    closeBtn: {
        width: 32,
        height: 32,
        borderRadius: 16,
        alignItems: 'center',
        justifyContent: 'center',
    },
    segmentedTrack: {
        flexDirection: 'row',
        marginHorizontal: 16,
        padding: 3,
        borderRadius: 10,
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(118, 118, 128, 0.10)',
    },
    segmentedTab: {
        flex: 1,
        height: 30,
        borderRadius: 7.5,
        alignItems: 'center',
        justifyContent: 'center',
    },
    segmentedTabActive: {
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.16)' : '#FFFFFF',
        shadowColor: '#000000',
        shadowOffset: { width: 0, height: 1 },
        shadowOpacity: theme.dark ? 0.22 : 0.08,
        shadowRadius: 2,
        elevation: 1,
    },
    segmentedText: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        ...Typography.default('medium'),
    },
    segmentedTextActive: {
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    scroll: {
        flex: 1,
    },
    scrollContent: {
        paddingBottom: 40,
    },
    rowActionBtn: {
        width: 30,
        height: 30,
        borderRadius: 15,
        alignItems: 'center',
        justifyContent: 'center',
    },
    editorWrap: {
        paddingHorizontal: 16,
        paddingVertical: 14,
    },
    editor: {
        minHeight: 240,
        color: theme.colors.text,
        fontSize: 13.5,
        lineHeight: 20,
        textAlignVertical: 'top',
        padding: 0,
        margin: 0,
        ...Typography.mono(),
    },
    memoryHeaderRow: {
        height: 20,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    memoryHeaderTitle: {
        ...Typography.default('regular'),
        color: theme.colors.groupped.sectionTitle,
        fontSize: Platform.select({ ios: 13, default: 14 }),
        lineHeight: Platform.select({ ios: 18, default: 20 }),
        letterSpacing: Platform.select({ ios: -0.08, default: 0.1 }),
        textTransform: 'uppercase',
        fontWeight: Platform.select({ ios: 'normal', default: '500' }),
    },
}));

const TABS: Array<{ key: BotPanelTab; label: string }> = [
    { key: 'watches', label: '监管' },
    { key: 'memory', label: '记忆' },
    { key: 'settings', label: '设置' },
];

const EMPTY_WATCHES: BotWatchRecord[] = [];

export const BotPanel = React.memo(({
    bot,
    onClose,
    embedded = false,
    headerTopInset = 0,
}: {
    bot: BotRecord;
    onClose: () => void;
    /** True when hosted inside a native Stack page (`bot/[id]/panel`) that owns the title/back bar. */
    embedded?: boolean;
    /** Top inset for transparent native iOS header when `embedded` is true. */
    headerTopInset?: number;
}) => {
    const { theme } = useUnistyles();
    const activeTab = useBotStore((s) => s.activePanelTab);
    const setPanelTab = useBotStore((s) => s.setPanelTab);
    const watches = useBotStore((s) => s.watchesByBotId[bot.id] ?? EMPTY_WATCHES);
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

    // Action menus for clean native iOS-style sheets instead of cramped inline chip buttons
    const [actionMenu, setActionMenu] = React.useState<{ title?: string; items: ActionMenuItem[] } | null>(null);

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
            if (!s.active || s.accessLevel || s.id === bot.homeSessionId) continue;
            if (s.botDataKey === null) continue;
            if (watchedIds.has(s.id)) continue;
            list.push(s);
        }
        return list.slice(0, 20);
    }, [sessionsById, bot.homeSessionId, watchedIds]);

    const hostLabel = bot.hostMachineId ? (machineNames.get(bot.hostMachineId) ?? bot.hostMachineId) : '未指定节点';

    const handleSaveMemory = async () => {
        if (memorySaving) return;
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
        if (memorySaving) return;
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

    const openWatchMenu = (w: BotWatchRecord, name: string) => {
        const isManaged = w.mode === 'manage';
        const isPaused = isManaged && w.manageState === 'paused_by_human';
        const items: ActionMenuItem[] = [
            {
                label: '前往会话',
                icon: { ionicon: 'chatbubble-outline', sfSymbol: 'bubble.left' },
                onPress: () => {
                    onClose();
                    navigateToSession(w.sessionId);
                },
            },
            isManaged
                ? {
                    label: isPaused ? '交回 Bot 托管' : '暂停自动托管',
                    icon: isPaused
                        ? { ionicon: 'play-outline', sfSymbol: 'play' }
                        : { ionicon: 'pause-outline', sfSymbol: 'pause' },
                    onPress: () => {
                        const fn = isPaused ? resumeBotLease : pauseBotLease;
                        void fn(w.sessionId).catch((e) =>
                            Modal.alert('操作失败', e instanceof Error ? e.message : String(e)),
                        );
                    },
                }
                : {
                    label: '升级为托管模式',
                    icon: {
                        ionicon: 'heart-outline',
                        sfSymbol: 'heart',
                        render: (color, size) => <BotHeaderStatusIcon variant="managed" size={size} color={color} />,
                    },
                    onPress: () => {
                        void attachSessionWatch(bot.id, w.sessionId, 'manage', { forceTransfer: true }).catch((e) =>
                            Modal.alert('切换失败', e instanceof Error ? e.message : String(e)),
                        );
                    },
                },
            {
                label: '移除监管绑定',
                startsSection: true,
                destructive: true,
                icon: { ionicon: 'unlink-outline', sfSymbol: 'link' },
                onPress: () => {
                    void detachSessionWatch(bot.id, w.sessionId).catch((e) =>
                        Modal.alert('移除失败', e instanceof Error ? e.message : String(e)),
                    );
                },
            },
        ];
        setActionMenu({ title: name, items });
    };

    const openAttachMenu = (session: Session) => {
        const name = getSessionName(session);
        setActionMenu({
            title: name,
            items: [
                {
                    label: `交给 ${bot.config.name} 托管`,
                    icon: {
                        ionicon: 'heart-outline',
                        sfSymbol: 'heart',
                        render: (color, size) => <BotHeaderStatusIcon variant="managed" size={size} color={color} />,
                    },
                    onPress: () => {
                        void attachSessionWatch(bot.id, session.id, 'manage', { forceTransfer: true })
                            .then(() => setShowAttachPicker(false))
                            .catch((e) => Modal.alert('托管失败', e instanceof Error ? e.message : String(e)));
                    },
                },
                {
                    label: `让 ${bot.config.name} 只读监听`,
                    icon: {
                        ionicon: 'eye-outline',
                        sfSymbol: 'eye',
                        render: (color, size) => <BotHeaderStatusIcon variant="observe" size={size} color={color} />,
                    },
                    onPress: () => {
                        void attachSessionWatch(bot.id, session.id, 'observe')
                            .then(() => setShowAttachPicker(false))
                            .catch((e) => Modal.alert('监听失败', e instanceof Error ? e.message : String(e)));
                    },
                },
            ],
        });
    };

    const openLookAroundIntervalMenu = () => {
        setActionMenu({
            title: '只读巡检频率',
            items: [2, 4, 8].map((hours) => ({
                label: `每 ${hours} 小时`,
                selected: lookAroundCfg.intervalHours === hours,
                onPress: () => {
                    void applyScheduleConfigPatch({
                        lookAround: { ...lookAroundCfg, intervalHours: hours },
                    });
                },
            })),
        });
    };

    const openTidyUpScheduleMenu = () => {
        const presets: Array<{ cadence: 'daily' | 'weekly'; hour: number; label: string }> = [
            { cadence: 'daily', hour: 2, label: '每天 02:00' },
            { cadence: 'daily', hour: 3, label: '每天 03:00' },
            { cadence: 'daily', hour: 4, label: '每天 04:00' },
            { cadence: 'weekly', hour: 3, label: '每周 03:00' },
        ];
        setActionMenu({
            title: '夜间记忆整理时间',
            items: presets.map((opt) => ({
                label: opt.label,
                selected: tidyUpCfg.cadence === opt.cadence && tidyUpCfg.hour === opt.hour,
                onPress: () => {
                    void applyScheduleConfigPatch({
                        tidyUp: { ...tidyUpCfg, cadence: opt.cadence, hour: opt.hour },
                    });
                },
            })),
        });
    };

    const tidyUpSummary = `${tidyUpCfg.cadence === 'weekly' ? '每周' : '每天'} 0${tidyUpCfg.hour}:00`;

    return (
        <View style={styles.root}>
            {/* Native-style top header (omitted in embedded page mode where Stack owns the header) */}
            <View
                style={[
                    styles.headerBar,
                    embedded && styles.headerBarEmbedded,
                    embedded && headerTopInset > 0 && { paddingTop: headerTopInset + 8 },
                ]}
            >
                {!embedded && (
                    <View style={styles.headerRow}>
                        <View style={styles.headerLeft}>
                            <BotAvatar bot={bot} size={32} hasNeedsYou={bot.itemCounts.needs_you > 0} />
                            <View style={{ flex: 1, minWidth: 0 }}>
                                <Text style={styles.title} numberOfLines={1}>
                                    {bot.config.name}
                                </Text>
                                <Text style={styles.subtitle} numberOfLines={1}>
                                    @{bot.slug} · {hostLabel}
                                </Text>
                            </View>
                        </View>
                        <Pressable
                            style={styles.closeBtn}
                            onPress={onClose}
                            hitSlop={8}
                            accessibilityRole="button"
                            accessibilityLabel="关闭面板"
                        >
                            <Ionicons name="close" size={22} color={theme.colors.textSecondary} />
                        </Pressable>
                    </View>
                )}

                <View style={styles.segmentedTrack}>
                    {TABS.map((tab) => {
                        const active = activeTab === tab.key;
                        return (
                            <Pressable
                                key={tab.key}
                                style={[styles.segmentedTab, active && styles.segmentedTabActive]}
                                onPress={() => setPanelTab(tab.key)}
                            >
                                <Text style={[styles.segmentedText, active && styles.segmentedTextActive]}>
                                    {tab.label}
                                </Text>
                            </Pressable>
                        );
                    })}
                </View>
            </View>

            <ScrollView
                style={styles.scroll}
                contentContainerStyle={styles.scrollContent}
                keyboardShouldPersistTaps="handled"
            >
                {activeTab === 'watches' && (
                    <>
                        <ItemGroup
                            title={`当前监管会话（${watches.length}）`}
                            headerAction={{
                                label: showAttachPicker ? '收起' : '添加会话',
                                highlighted: showAttachPicker,
                                onPress: () => setShowAttachPicker((v) => !v),
                            }}
                            headerStyle={{ paddingTop: Platform.select({ ios: 20, default: 16 }) }}
                        >
                            {watches.length === 0 ? (
                                <Item
                                    title="暂未监管任何会话"
                                    subtitle="点击右上角「添加会话」即可跨机托管或只读监听"
                                    icon={<BotHeaderStatusIcon variant="idle" size={24} color={theme.colors.textSecondary} />}
                                    showChevron={false}
                                />
                            ) : (
                                watches.map((w) => {
                                    const sess = sessionsById.get(w.sessionId);
                                    const name = sess ? getSessionName(sess) : w.sessionId;
                                    const machine = sess?.metadata?.machineId
                                        ? (machineNames.get(sess.metadata.machineId) ?? sess.metadata.machineId)
                                        : null;
                                    const isManaged = w.mode === 'manage';
                                    const isPaused = isManaged && w.manageState === 'paused_by_human';
                                    const stateLabel = isPaused
                                        ? '已软接管暂停'
                                        : isManaged
                                            ? `托管中 · ${w.autoTurnCount}/${w.maxAutoTurns} 轮`
                                            : '只读监听';
                                    const subtitle = machine ? `${stateLabel} · ${machine}` : stateLabel;

                                    return (
                                        <Item
                                            key={w.id}
                                            title={name}
                                            subtitle={subtitle}
                                            icon={
                                                <SessionAgentCircleIcon
                                                    sessionId={w.sessionId}
                                                    flavor={sess?.metadata?.flavor}
                                                    size={30}
                                                    connected={sess?.presence === 'online'}
                                                />
                                            }
                                            onPress={() => {
                                                onClose();
                                                navigateToSession(w.sessionId);
                                            }}
                                            showChevron={false}
                                            rightElement={
                                                <Pressable
                                                    style={styles.rowActionBtn}
                                                    hitSlop={8}
                                                    onPress={(e) => {
                                                        e.stopPropagation?.();
                                                        openWatchMenu(w, name);
                                                    }}
                                                    accessibilityRole="button"
                                                    accessibilityLabel="更多操作"
                                                >
                                                    <Ionicons
                                                        name="ellipsis-horizontal"
                                                        size={18}
                                                        color={theme.colors.textSecondary}
                                                    />
                                                </Pressable>
                                            }
                                        />
                                    );
                                })
                            )}
                        </ItemGroup>

                        {showAttachPicker && (
                            <ItemGroup
                                title="可接入的活跃会话"
                                footer="仅列出已同步 Bot 密钥的活跃会话；点击选择托管或只读监听。"
                            >
                                {attachableSessions.length === 0 ? (
                                    <Item
                                        title="暂无其他可接入会话"
                                        subtitle="可在「设置 → 同步活跃历史会话密钥」中授权已有会话"
                                        icon={<Ionicons name="folder-open-outline" size={24} color={theme.colors.textSecondary} />}
                                        showChevron={false}
                                    />
                                ) : (
                                    attachableSessions.map((s) => {
                                        const machineLabel = s.metadata?.machineId
                                            ? (machineNames.get(s.metadata.machineId) ?? s.metadata.machineId)
                                            : '未知机器';
                                        return (
                                            <Item
                                                key={s.id}
                                                title={getSessionName(s)}
                                                subtitle={machineLabel}
                                                icon={
                                                    <SessionAgentCircleIcon
                                                        sessionId={s.id}
                                                        flavor={s.metadata?.flavor}
                                                        size={30}
                                                        connected={s.presence === 'online'}
                                                    />
                                                }
                                                onPress={() => openAttachMenu(s)}
                                            />
                                        );
                                    })
                                )}
                            </ItemGroup>
                        )}
                    </>
                )}

                {activeTab === 'memory' && (
                    <>
                        <ItemGroup
                            title="文档选择"
                            headerStyle={{ paddingTop: Platform.select({ ios: 20, default: 16 }) }}
                        >
                            <Item
                                title="MEMORY.md"
                                subtitle="长期研发偏好、项目约定与整理记忆"
                                icon={<Ionicons name="book-outline" size={24} color="#007AFF" />}
                                showChevron={false}
                                rightElement={
                                    memoryTarget === 'memory'
                                        ? <Ionicons name="checkmark" size={20} color="#007AFF" />
                                        : undefined
                                }
                                onPress={() => setMemoryTarget('memory')}
                            />
                            <Item
                                title="SOUL.md"
                                subtitle="Bot 角色人格、汇报风格与操作边界"
                                icon={<Ionicons name="sparkles-outline" size={24} color="#5856D6" />}
                                showChevron={false}
                                rightElement={
                                    memoryTarget === 'soul'
                                        ? <Ionicons name="checkmark" size={20} color="#007AFF" />
                                        : undefined
                                }
                                onPress={() => setMemoryTarget('soul')}
                            />
                        </ItemGroup>

                        <ItemGroup
                            title={
                                <View style={styles.memoryHeaderRow}>
                                    <Text style={styles.memoryHeaderTitle}>
                                        {memoryTarget === 'memory' ? 'MEMORY.md 内容' : 'SOUL.md 内容'}
                                    </Text>
                                    {memoryLoading && (
                                        <ActivityIndicator
                                            size="small"
                                            color={theme.colors.textSecondary}
                                            style={{ transform: [{ scale: 0.72 }] }}
                                        />
                                    )}
                                </View>
                            }
                            footer="已加密同步至云端；保存前自动拦截疑似密钥或 Token。"
                        >
                            <View style={styles.editorWrap}>
                                <TextInput
                                    style={[styles.editor, memoryLoading && { opacity: 0.45 }]}
                                    multiline
                                    editable={!memoryLoading && !memorySaving}
                                    value={memoryText}
                                    onChangeText={setMemoryText}
                                    placeholder={
                                        memoryTarget === 'memory'
                                            ? '记录长期研发偏好、项目约定…'
                                            : '定义 Bot 的角色人格、汇报风格与边界…'
                                    }
                                    placeholderTextColor={theme.colors.textSecondary}
                                />
                            </View>
                        </ItemGroup>

                        <ItemGroup title="保存与版本">
                            <Item
                                title={memorySaving ? '保存中…' : '加密保存'}
                                icon={<Ionicons name="checkmark-circle-outline" size={26} color="#007AFF" />}
                                loading={memorySaving}
                                disabled={memorySaving || memoryLoading}
                                showChevron={false}
                                onPress={handleSaveMemory}
                            />
                            {memoryTarget === 'memory' && memoryHasUndo && (
                                <Item
                                    title="恢复到上一版本（Undo）"
                                    subtitle="回滚至上一次自动整理或手动保存前的快照"
                                    icon={<Ionicons name="arrow-undo-outline" size={26} color="#FF9500" />}
                                    disabled={memorySaving || memoryLoading}
                                    showChevron={false}
                                    onPress={handleUndoMemory}
                                />
                            )}
                        </ItemGroup>
                    </>
                )}

                {activeTab === 'settings' && (
                    <>
                        <ItemGroup
                            title="运行控制"
                            headerStyle={{ paddingTop: Platform.select({ ios: 20, default: 16 }) }}
                        >
                            <SessionAvatarPicker
                                sessionId={bot.homeSessionId ?? bot.id}
                                homeBot={bot}
                            />
                            <Item
                                title="管理全部会话"
                                subtitle="自动发现非私密会话；关闭则仅管理手动指定会话"
                                icon={<Ionicons name="globe-outline" size={26} color="#007AFF" />}
                                showChevron={false}
                                rightElement={
                                    <Switch
                                        value={bot.scopeMode === 'global'}
                                        onValueChange={(v) => {
                                            void updateBotSettings(bot.id, { scopeMode: v ? 'global' : 'scoped' });
                                        }}
                                    />
                                }
                            />
                            <Item
                                title="启用 Bot 运行"
                                subtitle="暂停后将停止自动发言与后台定时巡检"
                                icon={<Ionicons name="power-outline" size={26} color="#34C759" />}
                                showChevron={false}
                                rightElement={
                                    <Switch
                                        value={bot.status === 'active'}
                                        onValueChange={(v) => {
                                            void updateBotSettings(bot.id, { status: v ? 'active' : 'paused' });
                                        }}
                                    />
                                }
                            />
                        </ItemGroup>

                        <ItemGroup
                            title="宿主机节点"
                            footer="Bot 属于账号级资产，可一键迁移至任意在线机器。"
                        >
                            {allMachines.map((m) => {
                                const isCurrent = bot.hostMachineId === m.id;
                                const isOnline = isMachineOnline(m);
                                const label = m.metadata?.displayName || m.metadata?.host || m.id;
                                const statusColor = isOnline
                                    ? theme.colors.status.connected
                                    : theme.colors.status.disconnected;
                                return (
                                    <Item
                                        key={m.id}
                                        title={label}
                                        icon={
                                            <MachineIcon
                                                machineId={m.id}
                                                size={29}
                                                statusColor={statusColor}
                                                fallback={
                                                    <Ionicons
                                                        name="desktop-outline"
                                                        size={29}
                                                        color={statusColor}
                                                    />
                                                }
                                            />
                                        }
                                        showChevron={false}
                                        rightElement={
                                            isCurrent
                                                ? <Ionicons name="checkmark" size={20} color="#007AFF" />
                                                : undefined
                                        }
                                        onPress={() => {
                                            if (isCurrent) return;
                                            void migrateBotHost(bot.id, m.id).catch((e) =>
                                                Modal.alert('迁移失败', e instanceof Error ? e.message : String(e)),
                                            );
                                        }}
                                    />
                                );
                            })}
                        </ItemGroup>

                        <ItemGroup title="后台自主任务">
                            <Item
                                title="定时只读巡检"
                                subtitle={
                                    lookAroundSchedule?.lastRunStatus
                                        ? `只读汇总卡点 · 上次：${lookAroundSchedule.lastRunStatus}`
                                        : '只读巡检各机器会话，无异常不打扰'
                                }
                                icon={<Ionicons name="eye-outline" size={26} color="#007AFF" />}
                                showChevron={false}
                                rightElement={
                                    <Switch
                                        disabled={syncingSchedules}
                                        value={lookAroundCfg.enabled}
                                        onValueChange={(enabled) => {
                                            void applyScheduleConfigPatch({
                                                lookAround: { ...lookAroundCfg, enabled },
                                            });
                                        }}
                                    />
                                }
                            />
                            {lookAroundCfg.enabled && (
                                <Item
                                    title="巡检频率"
                                    detail={`每 ${lookAroundCfg.intervalHours} 小时`}
                                    icon={<Ionicons name="timer-outline" size={24} color="#007AFF" />}
                                    disabled={syncingSchedules}
                                    onPress={openLookAroundIntervalMenu}
                                />
                            )}
                            <Item
                                title="夜间记忆整理"
                                subtitle={
                                    tidyUpSchedule?.lastRunStatus
                                        ? `自动整理 MEMORY.md · 上次：${tidyUpSchedule.lastRunStatus}`
                                        : '定时归纳 MEMORY.md，支持一键撤销'
                                }
                                icon={<Ionicons name="moon-outline" size={25} color="#5856D6" />}
                                showChevron={false}
                                rightElement={
                                    <Switch
                                        disabled={syncingSchedules}
                                        value={tidyUpCfg.enabled}
                                        onValueChange={(enabled) => {
                                            void applyScheduleConfigPatch({
                                                tidyUp: { ...tidyUpCfg, enabled },
                                            });
                                        }}
                                    />
                                }
                            />
                            {tidyUpCfg.enabled && (
                                <Item
                                    title="整理时间"
                                    detail={tidyUpSummary}
                                    icon={<Ionicons name="calendar-outline" size={24} color="#5856D6" />}
                                    disabled={syncingSchedules}
                                    onPress={openTidyUpScheduleMenu}
                                />
                            )}
                        </ItemGroup>

                        <ItemGroup title="历史会话授权">
                            <Item
                                title="同步活跃历史会话"
                                subtitle="勾选允许 Bot 查看的活跃会话，未勾选保持私密"
                                icon={<Ionicons name="key-outline" size={25} color="#FF9500" />}
                                onPress={() => setShowOnboardingSync(true)}
                            />
                        </ItemGroup>

                        <ItemGroup title="危险操作">
                            <Item
                                title="删除此 Bot"
                                subtitle="永久删除 Bot 配置与监管绑定，不会删除被托管的普通会话"
                                icon={<Ionicons name="trash-outline" size={25} color="#FF3B30" />}
                                destructive
                                showChevron={false}
                                onPress={() => {
                                    Modal.alert('删除 Bot', `确定永久删除「${bot.config.name}」及其所有托管监听吗？`, [
                                        { text: '取消', style: 'cancel' },
                                        {
                                            text: '删除',
                                            style: 'destructive',
                                            onPress: () => {
                                                void deleteBot(bot.id)
                                                    .then(() => onClose())
                                                    .catch((e) =>
                                                        Modal.alert('删除失败', e instanceof Error ? e.message : String(e)),
                                                    );
                                            },
                                        },
                                    ]);
                                }}
                            />
                        </ItemGroup>
                    </>
                )}
            </ScrollView>

            <ActionMenuModal
                visible={actionMenu !== null}
                title={actionMenu?.title}
                items={actionMenu?.items ?? []}
                onClose={() => setActionMenu(null)}
            />
            <BotOnboardingSyncModal
                visible={showOnboardingSync}
                onClose={() => setShowOnboardingSync(false)}
            />
        </View>
    );
});
