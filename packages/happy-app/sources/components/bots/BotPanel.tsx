import React from 'react';
import {
    Platform,
    Pressable,
    ScrollView,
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
import { useAllMachines } from '@/sync/storage';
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
    migrateBotHost,
    pauseBotLease,
    resumeBotLease,
    syncBotBackgroundSchedules,
    updateBotSettings,
    type BotScheduledTaskSummary,
} from '@/sync/bots/botOps';
import { BotAvatar, BotHeaderStatusIcon } from './BotVisuals';
import { BotWorkSection } from './BotWorkSection';
import { BotMemorySection } from './BotMemorySection';
import { BotSoulSection } from './BotSoulSection';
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
        paddingBottom: 12,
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
        gap: 2,
        borderRadius: 10,
        backgroundColor: theme.colors.floatingOverlay.segmentedBackground,
    },
    segmentedTrackDesktop: {
        marginTop: 4,
    },
    segmentedTab: {
        flex: 1,
        height: 30,
        borderRadius: 7.5,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 4,
    },
    segmentedTabDesktop: {
        height: 28,
    },
    segmentedRedDot: {
        width: 6,
        height: 6,
        borderRadius: 3,
        backgroundColor: '#FF3B30',
    },
    segmentedTabActive: {
        backgroundColor: theme.colors.floatingOverlay.segmentedSelected,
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
    hiddenPane: {
        display: 'none',
    },
    scrollContent: {
        flexGrow: 1,
        paddingBottom: 56,
    },
    rowActionBtn: {
        width: 30,
        height: 30,
        borderRadius: 15,
        alignItems: 'center',
        justifyContent: 'center',
    },
}));

const TABS: Array<{ key: BotPanelTab; label: string }> = [
    { key: 'watches', label: '工作' },
    { key: 'memory', label: '记忆' },
    { key: 'soul', label: '人设' },
    { key: 'settings', label: '设置' },
];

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
    const allMachines = useAllMachines();
    const machineNames = useMachineNameMap();
    const navigateToSession = useNavigateToSession();

    const [showOnboardingSync, setShowOnboardingSync] = React.useState(false);
    const [schedules, setSchedules] = React.useState<BotScheduledTaskSummary[]>([]);
    const [syncingSchedules, setSyncingSchedules] = React.useState(false);
    // Keep visited tabs mounted while the panel stays open so switching tabs never resets state or flickers.
    const [mountedTabs, setMountedTabs] = React.useState<Record<BotPanelTab, boolean>>(() => ({
        watches: activeTab === 'watches',
        memory: activeTab === 'memory',
        soul: activeTab === 'soul',
        settings: activeTab === 'settings',
    }));

    React.useEffect(() => {
        const currentTab = useBotStore.getState().activePanelTab;
        setMountedTabs({
            watches: currentTab === 'watches',
            memory: currentTab === 'memory',
            soul: currentTab === 'soul',
            settings: currentTab === 'settings',
        });
        setSchedules([]);
    }, [bot.id]);

    React.useEffect(() => {
        setMountedTabs((prev) => (prev[activeTab] ? prev : { ...prev, [activeTab]: true }));
    }, [activeTab]);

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

    const hostLabel = bot.hostMachineId ? (machineNames.get(bot.hostMachineId) ?? bot.hostMachineId) : '未指定节点';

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

    const openAttachMenu = (session: Session, onAttached?: () => void) => {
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
                            .then(() => onAttached?.())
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
                            .then(() => onAttached?.())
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

                <View style={[styles.segmentedTrack, !embedded && styles.segmentedTrackDesktop]}>
                    {TABS.map((tab) => {
                        const active = activeTab === tab.key;
                        const showNeedsDot = tab.key === 'watches' && bot.itemCounts.needs_you > 0;
                        return (
                            <Pressable
                                key={tab.key}
                                style={[
                                    styles.segmentedTab,
                                    !embedded && styles.segmentedTabDesktop,
                                    active && styles.segmentedTabActive,
                                ]}
                                onPress={() => setPanelTab(tab.key)}
                            >
                                <Text style={[styles.segmentedText, active && styles.segmentedTextActive]}>
                                    {tab.label}
                                </Text>
                                {showNeedsDot ? <View style={styles.segmentedRedDot} /> : null}
                            </Pressable>
                        );
                    })}
                </View>
            </View>

            {mountedTabs.watches && (
                <ScrollView
                    style={[styles.scroll, activeTab !== 'watches' && styles.hiddenPane]}
                    contentContainerStyle={styles.scrollContent}
                    keyboardShouldPersistTaps="handled"
                >
                    <BotWorkSection
                        bot={bot}
                        embedded={embedded}
                        active={activeTab === 'watches'}
                        onClosePanel={onClose}
                        onOpenWatchMenu={openWatchMenu}
                        onOpenAttachMenu={openAttachMenu}
                    />
                </ScrollView>
            )}

            {mountedTabs.memory && (
                <ScrollView
                    style={[styles.scroll, activeTab !== 'memory' && styles.hiddenPane]}
                    contentContainerStyle={styles.scrollContent}
                    keyboardShouldPersistTaps="handled"
                >
                    <BotMemorySection bot={bot} active={activeTab === 'memory'} embedded={embedded} />
                </ScrollView>
            )}

            {mountedTabs.soul && (
                <ScrollView
                    style={[styles.scroll, activeTab !== 'soul' && styles.hiddenPane]}
                    contentContainerStyle={styles.scrollContent}
                    keyboardShouldPersistTaps="handled"
                >
                    <BotSoulSection
                        bot={bot}
                        active={activeTab === 'soul'}
                        onClosePanel={onClose}
                        embedded={embedded}
                    />
                </ScrollView>
            )}

            {mountedTabs.settings && (
                <ScrollView
                    style={[styles.scroll, activeTab !== 'settings' && styles.hiddenPane]}
                    contentContainerStyle={styles.scrollContent}
                    keyboardShouldPersistTaps="handled"
                >
                    <>
                        <ItemGroup
                            title="运行控制"
                            headerStyle={{ paddingTop: embedded ? 6 : Platform.select({ ios: 20, default: 16 }) }}
                        >
                            <SessionAvatarPicker
                                sessionId={bot.homeSessionId ?? bot.id}
                                homeBot={bot}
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
                </ScrollView>
            )}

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
