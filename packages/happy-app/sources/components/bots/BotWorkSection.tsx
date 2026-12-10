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
import type { BotItemAsk, BotItemStatus } from 'happy-wire';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { Switch } from '@/components/Switch';
import { Modal } from '@/modal';
import { storage, useSessions } from '@/sync/storage';
import { useMachineNameMap } from '@/hooks/useMachineNameMap';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { getSessionName } from '@/utils/sessionUtils';
import type { Session } from '@/sync/storageTypes';
import {
    useBotStore,
    type BotItemRecord,
    type BotRecord,
    type BotWatchRecord,
    type BotWorkSubTab,
} from '@/sync/bots/botStore';
import {
    acceptBotSuggestion,
    createBotItem,
    deleteBotSchedule,
    dismissBotSuggestion,
    fetchBotItems,
    listBotSchedules,
    loadBotSuggestions,
    submitBotAskAnswers,
    syncBotBackgroundSchedules,
    toggleBotScheduleEnabled,
    triggerBotScheduleNow,
    updateBotItem,
    updateBotSettings,
    type BotScheduledTaskSummary,
} from '@/sync/bots/botOps';
import {
    formatRelativeTimeZh,
    formatScheduleSpecSummary,
    type BotSuggestionRecord,
} from '@/sync/bots/botWorkModel';
import { BotHeaderStatusIcon, SessionAgentCircleIcon } from './BotVisuals';

const EMPTY_ITEMS: BotItemRecord[] = [];
const EMPTY_WATCHES: BotWatchRecord[] = [];

type ItemFilter = 'all' | BotItemStatus;

const styles = StyleSheet.create((theme) => ({
    subTabBar: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 16,
        paddingTop: 12,
        paddingBottom: 4,
        gap: 8,
    },
    subTabBarEmbedded: {
        paddingTop: 2,
    },
    subTabBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        height: 30,
        paddingHorizontal: 11,
        borderRadius: 8,
        backgroundColor: 'transparent',
    },
    subTabBtnActive: {
        backgroundColor: theme.colors.surface,
    },
    subTabText: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        ...Typography.default('medium'),
    },
    subTabTextActive: {
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    subTabCount: {
        paddingHorizontal: 6,
        paddingVertical: 1,
        borderRadius: 999,
        backgroundColor: theme.colors.floatingOverlay.segmentedBackground,
    },
    subTabCountActive: {
        backgroundColor: theme.dark ? 'rgba(10,132,255,0.20)' : 'rgba(0,122,255,0.11)',
    },
    subTabCountAlert: {
        backgroundColor: theme.dark ? 'rgba(255,69,58,0.22)' : 'rgba(255,59,48,0.13)',
    },
    subTabCountText: {
        fontSize: 11,
        color: theme.colors.textSecondary,
        fontVariant: ['tabular-nums'],
        ...Typography.default('semiBold'),
    },
    subTabCountTextActive: {
        color: theme.colors.textLink,
    },
    subTabCountTextAlert: {
        color: theme.dark ? '#FF7B72' : '#C62828',
    },
    suggestWrap: {
        marginHorizontal: 16,
        marginTop: 14,
        borderRadius: 12,
        overflow: 'hidden',
        backgroundColor: theme.colors.surface,
        borderWidth: 1,
        borderColor: theme.dark ? 'rgba(139,137,255,0.28)' : 'rgba(88,86,214,0.22)',
    },
    suggestHead: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 12,
        paddingVertical: 8,
        backgroundColor: theme.dark ? 'rgba(139,137,255,0.16)' : 'rgba(88,86,214,0.10)',
    },
    suggestHeadLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
    },
    suggestHeadTitle: {
        fontSize: 12,
        color: theme.dark ? '#A5A3FF' : '#5856D6',
        ...Typography.default('semiBold'),
    },
    suggestHeadHint: {
        fontSize: 11.5,
        color: theme.dark ? '#A5A3FF' : '#5856D6',
        opacity: 0.8,
        ...Typography.default(),
    },
    suggestRow: {
        paddingHorizontal: 12,
        paddingVertical: 11,
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: theme.colors.divider,
        gap: 8,
    },
    suggestTitle: {
        fontSize: 13.5,
        lineHeight: 19,
        color: theme.colors.text,
        ...Typography.default('medium'),
    },
    suggestDetail: {
        fontSize: 12,
        lineHeight: 17,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    suggestActions: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    primaryChip: {
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 7,
        backgroundColor: theme.colors.textLink,
    },
    primaryChipText: {
        fontSize: 12,
        color: '#FFFFFF',
        ...Typography.default('semiBold'),
    },
    softChip: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        paddingHorizontal: 9,
        paddingVertical: 5,
        borderRadius: 7,
        backgroundColor: theme.dark ? 'rgba(255,255,255,0.09)' : 'rgba(118,118,128,0.11)',
    },
    softChipText: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default('medium'),
    },
    filterStrip: {
        paddingHorizontal: 16,
        paddingTop: 12,
        gap: 6,
    },
    filterPill: {
        paddingHorizontal: 11,
        paddingVertical: 5,
        borderRadius: 999,
        backgroundColor: theme.colors.floatingOverlay.segmentedBackground,
    },
    filterPillActive: {
        backgroundColor: theme.colors.text,
    },
    filterPillText: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default('medium'),
    },
    filterPillTextActive: {
        color: theme.colors.surface,
        ...Typography.default('semiBold'),
    },
    newItemBox: {
        marginHorizontal: 16,
        marginTop: 10,
        padding: 10,
        borderRadius: 12,
        backgroundColor: theme.colors.surface,
        borderWidth: 1,
        borderColor: theme.colors.textLink,
        gap: 8,
    },
    newItemInput: {
        minHeight: 36,
        color: theme.colors.text,
        fontSize: 14,
        lineHeight: 20,
        paddingVertical: 2,
        paddingHorizontal: 2,
        ...Typography.default(),
    },
    newItemActions: {
        flexDirection: 'row',
        justifyContent: 'flex-end',
        alignItems: 'center',
        gap: 8,
    },
    itemRowDivider: {
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    itemRowMain: {
        paddingHorizontal: 14,
        paddingVertical: 12,
        gap: 5,
    },
    itemTopLine: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        justifyContent: 'space-between',
        gap: 8,
    },
    itemTitleWrap: {
        flexDirection: 'row',
        alignItems: 'baseline',
        gap: 6,
        flex: 1,
        minWidth: 0,
    },
    itemSeq: {
        fontSize: 11.5,
        color: theme.colors.textSecondary,
        fontVariant: ['tabular-nums'],
        ...Typography.mono(),
    },
    itemTitle: {
        flex: 1,
        fontSize: 14,
        lineHeight: 20,
        color: theme.colors.text,
        ...Typography.default('medium'),
    },
    statusBadge: {
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: 6,
    },
    statusBadgeText: {
        fontSize: 11,
        ...Typography.default('semiBold'),
    },
    itemSub: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    itemExpanded: {
        paddingHorizontal: 14,
        paddingBottom: 12,
        gap: 9,
    },
    itemNote: {
        fontSize: 12.5,
        lineHeight: 18,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    askCard: {
        padding: 10,
        borderRadius: 10,
        backgroundColor: theme.dark ? 'rgba(255,255,255,0.05)' : 'rgba(118,118,128,0.06)',
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        gap: 8,
    },
    askQuestion: {
        fontSize: 13,
        lineHeight: 19,
        color: theme.colors.text,
        ...Typography.default('medium'),
    },
    askOptionsWrap: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 6,
    },
    askOptBtn: {
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        backgroundColor: theme.colors.surface,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
    },
    askOptBtnRec: {
        backgroundColor: theme.dark ? 'rgba(10,132,255,0.18)' : 'rgba(0,122,255,0.10)',
        borderColor: theme.colors.textLink,
    },
    askOptText: {
        fontSize: 12,
        color: theme.colors.text,
        ...Typography.default('medium'),
    },
    askOptTextRec: {
        color: theme.colors.textLink,
        ...Typography.default('semiBold'),
    },
    actionStrip: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 6,
    },
    autoRow: {
        paddingHorizontal: 14,
        paddingVertical: 12,
        gap: 8,
    },
    autoTop: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
    },
    autoTitleCol: {
        flex: 1,
        minWidth: 0,
    },
    autoTitle: {
        fontSize: 14,
        color: theme.colors.text,
        ...Typography.default('medium'),
    },
    autoMeta: {
        marginTop: 2,
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    autoPrompt: {
        fontSize: 12.5,
        lineHeight: 18,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    autoFoot: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    autoLastRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        flex: 1,
        minWidth: 0,
    },
    autoLastDot: {
        width: 6,
        height: 6,
        borderRadius: 3,
    },
    autoLastText: {
        fontSize: 11.5,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    autoBtnRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    rowActionBtn: {
        width: 30,
        height: 30,
        borderRadius: 15,
        alignItems: 'center',
        justifyContent: 'center',
    },
    emptyBox: {
        paddingHorizontal: 18,
        paddingVertical: 24,
        alignItems: 'center',
    },
    emptyText: {
        fontSize: 13.5,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        lineHeight: 20,
        ...Typography.default(),
    },
    toast: {
        position: 'absolute',
        left: 16,
        right: 16,
        bottom: 16,
        paddingHorizontal: 14,
        paddingVertical: 10,
        borderRadius: 12,
        backgroundColor: theme.dark ? 'rgba(58,58,60,0.95)' : 'rgba(28,28,30,0.92)',
        shadowColor: '#000000',
        shadowOffset: { width: 0, height: 6 },
        shadowOpacity: 0.22,
        shadowRadius: 14,
        elevation: 6,
        zIndex: 30,
    },
    toastText: {
        fontSize: 12.5,
        color: '#FFFFFF',
        ...Typography.default(),
    },
}));

function statusPalette(status: BotItemStatus, dark: boolean): { label: string; bg: string; fg: string } {
    switch (status) {
        case 'needs_you':
            return {
                label: '待拍板',
                bg: dark ? 'rgba(255,69,58,0.20)' : 'rgba(255,59,48,0.12)',
                fg: dark ? '#FF7B72' : '#C62828',
            };
        case 'working':
            return {
                label: '进行中',
                bg: dark ? 'rgba(10,132,255,0.20)' : 'rgba(0,122,255,0.11)',
                fg: dark ? '#60A5FA' : '#007AFF',
            };
        case 'waiting':
            return {
                label: '等待中',
                bg: dark ? 'rgba(255,159,10,0.20)' : 'rgba(255,149,0,0.14)',
                fg: dark ? '#FFB340' : '#B86600',
            };
        case 'done':
        default:
            return {
                label: '已完成',
                bg: dark ? 'rgba(48,209,88,0.18)' : 'rgba(52,199,89,0.14)',
                fg: dark ? '#5BE37D' : '#1B7F36',
            };
    }
}

function findUnansweredAsk(item: BotItemRecord): { askEventId: string; ask: BotItemAsk } | null {
    if (item.status !== 'needs_you') return null;
    const events = item.events ?? [];
    for (let i = events.length - 1; i >= 0; i -= 1) {
        const evt = events[i];
        if (evt.kind === 'answer') return null;
        if (evt.kind === 'ask' && evt.payload?.ask) {
            return { askEventId: evt.id, ask: evt.payload.ask as BotItemAsk };
        }
    }
    return null;
}

export const BotWorkSection = React.memo(function BotWorkSection({
    bot,
    embedded = false,
    active = true,
    onClosePanel,
    onOpenWatchMenu,
    onOpenAttachMenu,
}: {
    bot: BotRecord;
    embedded?: boolean;
    active?: boolean;
    onClosePanel: () => void;
    onOpenWatchMenu: (w: BotWatchRecord, name: string) => void;
    onOpenAttachMenu: (s: Session, onAttached?: () => void) => void;
}) {
    const { theme } = useUnistyles();
    const subTab = useBotStore((s) => s.activeWorkSubTab);
    const setSubTab = useBotStore((s) => s.setWorkSubTab);
    const items = useBotStore((s) => s.itemsByBotId[bot.id] ?? EMPTY_ITEMS);
    const watches = useBotStore((s) => s.watchesByBotId[bot.id] ?? EMPTY_WATCHES);
    const rawSessions = useSessions();
    const machineNames = useMachineNameMap();
    const navigateToSession = useNavigateToSession();

    const sessionsById = React.useMemo(() => {
        const map = new Map<string, Session>();
        if (!rawSessions) return map;
        for (const entry of rawSessions) {
            if (typeof entry !== 'string') map.set(entry.id, entry);
        }
        return map;
    }, [rawSessions]);

    const [loadingItems, setLoadingItems] = React.useState(false);
    const [hasLoadedItems, setHasLoadedItems] = React.useState(false);
    const [suggestions, setSuggestions] = React.useState<BotSuggestionRecord[]>([]);
    const [itemFilter, setItemFilter] = React.useState<ItemFilter>('all');
    const [expandedItemId, setExpandedItemId] = React.useState<string | null>(null);
    const [showNewItemInput, setShowNewItemInput] = React.useState(false);
    const [newItemTitle, setNewItemTitle] = React.useState('');
    const [busyId, setBusyId] = React.useState<string | null>(null);

    const [showAttachPicker, setShowAttachPicker] = React.useState(false);

    const [schedules, setSchedules] = React.useState<BotScheduledTaskSummary[]>([]);
    const [loadingSchedules, setLoadingSchedules] = React.useState(false);
    const [hasLoadedSchedules, setHasLoadedSchedules] = React.useState(false);

    const [toast, setToast] = React.useState<string | null>(null);
    const toastTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const itemsSeqRef = React.useRef(0);
    const schedulesSeqRef = React.useRef(0);
    const prevActiveRef = React.useRef(active);
    const prevSubTabRef = React.useRef(subTab);
    const botRef = React.useRef(bot);
    botRef.current = bot;

    const showToast = React.useCallback((msg: string) => {
        setToast(msg);
        if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
        toastTimerRef.current = setTimeout(() => setToast(null), 3200);
    }, []);

    React.useEffect(() => () => {
        if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    }, []);

    const refreshItemsAndSuggestions = React.useCallback((opts: { silent: boolean }) => {
        const seq = ++itemsSeqRef.current;
        if (!opts.silent) {
            setLoadingItems(true);
        }
        void Promise.all([
            fetchBotItems(bot.id).catch(() => []),
            loadBotSuggestions(botRef.current).catch(() => []),
        ])
            .then(([loadedItems, loadedSuggestions]) => {
                if (itemsSeqRef.current !== seq) return;
                setSuggestions(loadedSuggestions);
                if (!opts.silent) {
                    const firstNeedsYou = loadedItems.find((i) => i.status === 'needs_you');
                    if (firstNeedsYou) {
                        setExpandedItemId((prev) => prev ?? firstNeedsYou.id);
                    }
                }
                setHasLoadedItems(true);
            })
            .finally(() => {
                if (itemsSeqRef.current === seq && !opts.silent) {
                    setLoadingItems(false);
                }
            });
    }, [bot.id]);

    const refreshSchedules = React.useCallback(async (opts?: { silent?: boolean }) => {
        const seq = ++schedulesSeqRef.current;
        const silent = Boolean(opts?.silent);
        if (!silent) {
            setLoadingSchedules(true);
        }
        try {
            const rows = await listBotSchedules(bot.id);
            if (schedulesSeqRef.current !== seq) return;
            setSchedules(rows);
            setHasLoadedSchedules(true);
        } catch {
            if (schedulesSeqRef.current === seq) {
                setHasLoadedSchedules(true);
            }
        } finally {
            if (schedulesSeqRef.current === seq && !silent) {
                setLoadingSchedules(false);
            }
        }
    }, [bot.id]);

    // Initial load when switching to a different Bot
    React.useEffect(() => {
        setHasLoadedItems(false);
        setHasLoadedSchedules(false);
        setSuggestions([]);
        setExpandedItemId(null);
        setShowNewItemInput(false);
        setNewItemTitle('');
        setShowAttachPicker(false);
        refreshItemsAndSuggestions({ silent: false });
        void refreshSchedules({ silent: false });
    }, [bot.id, refreshItemsAndSuggestions, refreshSchedules]);

    // Silent background refresh when returning to the Work tab
    React.useEffect(() => {
        const wasActive = prevActiveRef.current;
        prevActiveRef.current = active;
        if (!wasActive && active && hasLoadedItems) {
            refreshItemsAndSuggestions({ silent: true });
            void refreshSchedules({ silent: true });
        }
    }, [active, hasLoadedItems, refreshItemsAndSuggestions, refreshSchedules]);

    // Silent background refresh when switching Work sub-tabs
    React.useEffect(() => {
        const prev = prevSubTabRef.current;
        prevSubTabRef.current = subTab;
        if (prev === subTab || !active) return;
        if (subTab === 'items' && hasLoadedItems) {
            refreshItemsAndSuggestions({ silent: true });
        } else if (subTab === 'automations' && hasLoadedSchedules) {
            void refreshSchedules({ silent: true });
        }
    }, [subTab, active, hasLoadedItems, hasLoadedSchedules, refreshItemsAndSuggestions, refreshSchedules]);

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

    const sortedItems = React.useMemo(() => {
        const rank: Record<BotItemStatus, number> = {
            needs_you: 0,
            working: 1,
            waiting: 2,
            done: 3,
        };
        return [...items].sort((a, b) => rank[a.status] - rank[b.status] || b.updatedAt - a.updatedAt);
    }, [items]);

    const itemCounts = React.useMemo(() => {
        const counts = { all: sortedItems.length, needs_you: 0, working: 0, waiting: 0, done: 0 };
        for (const i of sortedItems) {
            counts[i.status] += 1;
        }
        return counts;
    }, [sortedItems]);

    const visibleItems = React.useMemo(() => {
        if (itemFilter === 'all') return sortedItems;
        return sortedItems.filter((i) => i.status === itemFilter);
    }, [sortedItems, itemFilter]);

    React.useEffect(() => {
        if (sortedItems.length === 0 && itemFilter !== 'all') {
            setItemFilter('all');
        }
    }, [sortedItems.length, itemFilter]);

    const customSchedules = React.useMemo(
        () => schedules.filter((s) => s.botRunMode !== 'look_around' && s.botRunMode !== 'tidy_up'),
        [schedules],
    );
    const builtinSchedules = React.useMemo(
        () => schedules.filter((s) => s.botRunMode === 'look_around' || s.botRunMode === 'tidy_up'),
        [schedules],
    );

    const resolveSessionLabel = React.useCallback((sessionId: string | null | undefined): string => {
        if (!sessionId) return `${bot.config.name} 主会话`;
        const sess = sessionsById.get(sessionId);
        if (!sess) return `会话 ${sessionId.slice(0, 8)}`;
        const name = getSessionName(sess);
        const mid = sess.metadata?.machineId;
        const mName = mid ? machineNames.get(mid) : null;
        return mName ? `${name} · ${mName}` : name;
    }, [bot.config.name, sessionsById, machineNames]);

    const handleAcceptSuggestion = async (sg: BotSuggestionRecord) => {
        if (busyId) return;
        setBusyId(sg.id);
        try {
            const created = await acceptBotSuggestion(bot, sg);
            setSuggestions((prev) => prev.filter((x) => x.id !== sg.id));
            setExpandedItemId(created.id);
            showToast(`已转为工作项 #${created.seq} 并唤醒 ${bot.config.name}`);
        } catch (err) {
            Modal.alert('操作失败', err instanceof Error ? err.message : String(err));
        } finally {
            setBusyId(null);
        }
    };

    const handleDismissSuggestion = async (sg: BotSuggestionRecord) => {
        if (busyId) return;
        setBusyId(sg.id);
        try {
            await dismissBotSuggestion(bot.id, sg.id);
            setSuggestions((prev) => prev.filter((x) => x.id !== sg.id));
            showToast('已忽略该条巡检建议');
        } catch (err) {
            Modal.alert('操作失败', err instanceof Error ? err.message : String(err));
        } finally {
            setBusyId(null);
        }
    };

    const handleQuickCreateItem = async () => {
        const title = newItemTitle.trim();
        if (!title || busyId) return;
        setBusyId('new-item');
        try {
            const created = await createBotItem(bot.id, {
                title,
                status: 'working',
            });
            setNewItemTitle('');
            setShowNewItemInput(false);
            setItemFilter('all');
            setExpandedItemId(created.id);
            showToast(`已新建工作项 #${created.seq}`);
        } catch (err) {
            Modal.alert('新建失败', err instanceof Error ? err.message : String(err));
        } finally {
            setBusyId(null);
        }
    };

    const handleQuickAnswerAsk = async (
        item: BotItemRecord,
        askEventId: string,
        questionId: string,
        optionId: string,
        optionLabel: string,
    ) => {
        if (busyId) return;
        setBusyId(item.id);
        try {
            await submitBotAskAnswers(bot.id, item.id, {
                askEventId,
                answers: [{ questionId, selectedOptionIds: [optionId] }],
            });
            showToast(`已拍板：「${optionLabel}」`);
        } catch (err) {
            Modal.alert('提交拍板失败', err instanceof Error ? err.message : String(err));
        } finally {
            setBusyId(null);
        }
    };

    const handleChangeItemStatus = async (item: BotItemRecord, status: BotItemStatus, waitReason?: string | null) => {
        if (busyId) return;
        setBusyId(item.id);
        try {
            await updateBotItem(bot.id, item.id, { status, waitReason });
            showToast(
                status === 'done'
                    ? `事项 #${item.seq} 已标记完成`
                    : waitReason
                        ? `事项 #${item.seq} 已设稍后提醒`
                        : `事项 #${item.seq} 状态已更新`,
            );
        } catch (err) {
            Modal.alert('更新状态失败', err instanceof Error ? err.message : String(err));
        } finally {
            setBusyId(null);
        }
    };

    const handleToggleSchedule = async (task: BotScheduledTaskSummary, nextEnabled: boolean) => {
        if (busyId) return;
        setBusyId(task.id);
        try {
            if (task.botRunMode === 'look_around') {
                const cur = bot.config.lookAround ?? { enabled: false, intervalHours: 4, weekdaysOnly: true };
                const updatedBot = await updateBotSettings(bot.id, {
                    configPatch: { lookAround: { ...cur, enabled: nextEnabled } },
                });
                setSchedules(await syncBotBackgroundSchedules(updatedBot));
            } else if (task.botRunMode === 'tidy_up') {
                const cur = bot.config.tidyUp ?? { enabled: true, cadence: 'daily' as const, hour: 3 };
                const updatedBot = await updateBotSettings(bot.id, {
                    configPatch: { tidyUp: { ...cur, enabled: nextEnabled } },
                });
                setSchedules(await syncBotBackgroundSchedules(updatedBot));
            } else {
                await toggleBotScheduleEnabled(task.id, nextEnabled);
                setSchedules((prev) => prev.map((t) => (t.id === task.id ? { ...t, enabled: nextEnabled } : t)));
            }
            showToast(`${task.title || '定时任务'} 已${nextEnabled ? '开启' : '暂停'}`);
        } catch (err) {
            Modal.alert('切换失败', err instanceof Error ? err.message : String(err));
        } finally {
            setBusyId(null);
        }
    };

    const handleTriggerSchedule = async (task: BotScheduledTaskSummary) => {
        if (busyId) return;
        setBusyId(task.id);
        try {
            await triggerBotScheduleNow(task.id);
            showToast(`已触发立即执行「${task.title || '定时任务'}」`);
            void refreshSchedules({ silent: true });
        } catch (err) {
            Modal.alert('触发失败', err instanceof Error ? err.message : String(err));
        } finally {
            setBusyId(null);
        }
    };

    const handleDeleteSchedule = (task: BotScheduledTaskSummary) => {
        Modal.alert('删除定时任务', `确定删除「${task.title || task.id}」吗？`, [
            { text: '取消', style: 'cancel' },
            {
                text: '删除',
                style: 'destructive',
                onPress: async () => {
                    setBusyId(task.id);
                    try {
                        await deleteBotSchedule(task.id);
                        setSchedules((prev) => prev.filter((t) => t.id !== task.id));
                        showToast('已删除该定时任务');
                    } catch (err) {
                        Modal.alert('删除失败', err instanceof Error ? err.message : String(err));
                    } finally {
                        setBusyId(null);
                    }
                },
            },
        ]);
    };

    const handleCreateScheduleInChat = () => {
        if (!bot.homeSessionId) {
            Modal.alert('提示', '该 Bot 尚未关联主会话。');
            return;
        }
        const draftText = '帮我新建一个定时任务：';
        storage.getState().setDraft(bot.homeSessionId, { text: draftText, images: [] });
        useBotStore.getState().injectComposerDraft(bot.homeSessionId, draftText);
        if (embedded) onClosePanel();
        navigateToSession(bot.homeSessionId);
    };

    const openItemCount = itemCounts.needs_you + itemCounts.working + itemCounts.waiting;
    const enabledScheduleCount = schedules.filter((s) => s.enabled).length;

    const subTabs: Array<{ key: BotWorkSubTab; label: string; count: number; alert?: boolean }> = [
        { key: 'items', label: '事项', count: openItemCount, alert: itemCounts.needs_you > 0 },
        { key: 'sessions', label: '会话', count: watches.length },
        { key: 'automations', label: '日程', count: enabledScheduleCount },
    ];

    const filters: Array<{ key: ItemFilter; label: string }> = [
        { key: 'all', label: `全部 ${itemCounts.all}` },
        { key: 'needs_you', label: `待拍板 ${itemCounts.needs_you}` },
        { key: 'working', label: `进行中 ${itemCounts.working}` },
        { key: 'waiting', label: `等待中 ${itemCounts.waiting}` },
        { key: 'done', label: `已完成 ${itemCounts.done}` },
    ];

    const renderScheduleRow = (task: BotScheduledTaskSummary, isLast: boolean) => {
        const isBuiltin = task.botRunMode === 'look_around' || task.botRunMode === 'tidy_up';
        const fallbackTitle =
            task.botRunMode === 'look_around'
                ? 'Look around 只读巡检'
                : task.botRunMode === 'tidy_up'
                    ? '夜间记忆整理（Tidy-up）'
                    : `定时任务 ${task.id.slice(0, 8)}`;
        const title = task.title?.replace(/^\[Bot\]\s+[^·]+·\s*/, '') || fallbackTitle;
        const specText = formatScheduleSpecSummary(task.scheduleSpec);
        const nextText = task.enabled
            ? (task.nextRunAt ? formatRelativeTimeZh(task.nextRunAt) : '待排程')
            : '已暂停';
        const lastStatusLabel =
            task.lastRunStatus === 'succeeded' || task.lastRunStatus === 'completed'
                ? '成功'
                : task.lastRunStatus === 'failed' || task.lastRunStatus === 'error'
                    ? '失败'
                    : task.lastRunStatus === 'running'
                        ? '运行中'
                        : task.lastRunStatus || null;
        const lastDotColor =
            lastStatusLabel === '成功'
                ? '#34C759'
                : lastStatusLabel === '失败'
                    ? '#FF3B30'
                    : lastStatusLabel === '运行中'
                        ? '#5856D6'
                        : theme.colors.textSecondary;

        return (
            <View key={task.id} style={[styles.autoRow, !isLast && styles.itemRowDivider]}>
                <View style={styles.autoTop}>
                    <View style={styles.autoTitleCol}>
                        <Text style={styles.autoTitle} numberOfLines={1}>{title}</Text>
                        <Text style={styles.autoMeta} numberOfLines={1}>
                            {specText} · 下次：{nextText}
                        </Text>
                    </View>
                    <Switch
                        value={task.enabled}
                        disabled={busyId === task.id}
                        onValueChange={(v) => void handleToggleSchedule(task, v)}
                    />
                </View>

                {task.prompt && !isBuiltin ? (
                    <Text style={styles.autoPrompt} numberOfLines={2}>
                        {task.prompt}
                    </Text>
                ) : null}

                <View style={styles.autoFoot}>
                    <View style={styles.autoLastRow}>
                        <View style={[styles.autoLastDot, { backgroundColor: lastDotColor }]} />
                        <Text style={styles.autoLastText} numberOfLines={1}>
                            {task.lastRunAt
                                ? `上次：${formatRelativeTimeZh(task.lastRunAt)}${lastStatusLabel ? ` · ${lastStatusLabel}` : ''}`
                                : '尚未运行过'}
                        </Text>
                    </View>
                    <View style={styles.autoBtnRow}>
                        <Pressable
                            style={[styles.softChip, busyId === task.id && { opacity: 0.5 }]}
                            disabled={busyId === task.id}
                            onPress={() => void handleTriggerSchedule(task)}
                        >
                            <Ionicons name="play" size={11} color={theme.colors.textSecondary} />
                            <Text style={styles.softChipText}>立即运行</Text>
                        </Pressable>
                        {!isBuiltin ? (
                            <Pressable
                                style={[styles.softChip, busyId === task.id && { opacity: 0.5 }]}
                                disabled={busyId === task.id}
                                onPress={() => handleDeleteSchedule(task)}
                                accessibilityLabel="删除定时任务"
                            >
                                <Ionicons name="trash-outline" size={12} color={theme.colors.textDestructive} />
                            </Pressable>
                        ) : null}
                    </View>
                </View>
            </View>
        );
    };

    return (
        <View style={{ flex: 1 }}>
            <View style={[styles.subTabBar, embedded && styles.subTabBarEmbedded]}>
                {subTabs.map((t) => {
                    const active = subTab === t.key;
                    return (
                        <Pressable
                            key={t.key}
                            style={[styles.subTabBtn, active && styles.subTabBtnActive]}
                            onPress={() => setSubTab(t.key)}
                            accessibilityRole="tab"
                            accessibilityState={{ selected: active }}
                        >
                            <Text style={[styles.subTabText, active && styles.subTabTextActive]}>
                                {t.label}
                            </Text>
                            <View
                                style={[
                                    styles.subTabCount,
                                    active && styles.subTabCountActive,
                                    t.alert && styles.subTabCountAlert,
                                ]}
                            >
                                <Text
                                    style={[
                                        styles.subTabCountText,
                                        active && styles.subTabCountTextActive,
                                        t.alert && styles.subTabCountTextAlert,
                                    ]}
                                >
                                    {t.count}
                                </Text>
                            </View>
                        </Pressable>
                    );
                })}
            </View>

            {subTab === 'items' && (
                <>
                    {suggestions.length > 0 ? (
                        <View style={styles.suggestWrap}>
                            <View style={styles.suggestHead}>
                                <View style={styles.suggestHeadLeft}>
                                    <Ionicons
                                        name="sparkles"
                                        size={12}
                                        color={theme.dark ? '#A5A3FF' : '#5856D6'}
                                    />
                                    <Text style={styles.suggestHeadTitle}>
                                        巡检建议（{suggestions.length}）
                                    </Text>
                                </View>
                                <Text style={styles.suggestHeadHint}>Look around</Text>
                            </View>
                            {suggestions.map((sg) => (
                                <View key={sg.id} style={styles.suggestRow}>
                                    <Text style={styles.suggestTitle}>{sg.title}</Text>
                                    {sg.detail ? (
                                        <Text style={styles.suggestDetail}>{sg.detail}</Text>
                                    ) : null}
                                    <View style={styles.suggestActions}>
                                        <Pressable
                                            style={[styles.primaryChip, busyId === sg.id && { opacity: 0.5 }]}
                                            disabled={busyId === sg.id}
                                            onPress={() => void handleAcceptSuggestion(sg)}
                                        >
                                            <Text style={styles.primaryChipText}>交给 Bot 执行</Text>
                                        </Pressable>
                                        <Pressable
                                            style={[styles.softChip, busyId === sg.id && { opacity: 0.5 }]}
                                            disabled={busyId === sg.id}
                                            onPress={() => void handleDismissSuggestion(sg)}
                                        >
                                            <Text style={styles.softChipText}>忽略</Text>
                                        </Pressable>
                                    </View>
                                </View>
                            ))}
                        </View>
                    ) : null}

                    {sortedItems.length > 0 ? (
                        <ScrollView
                            horizontal
                            showsHorizontalScrollIndicator={false}
                            style={{ flexGrow: 0, flexShrink: 0 }}
                            contentContainerStyle={[styles.filterStrip, { alignItems: 'center' }]}
                        >
                            {filters.map((f) => {
                                const active = itemFilter === f.key;
                                return (
                                    <Pressable
                                        key={f.key}
                                        style={[styles.filterPill, active && styles.filterPillActive]}
                                        onPress={() => setItemFilter(f.key)}
                                    >
                                        <Text style={[styles.filterPillText, active && styles.filterPillTextActive]}>
                                            {f.label}
                                        </Text>
                                    </Pressable>
                                );
                            })}
                        </ScrollView>
                    ) : null}

                    {showNewItemInput ? (
                        <View style={styles.newItemBox}>
                            <TextInput
                                style={styles.newItemInput}
                                autoFocus
                                value={newItemTitle}
                                onChangeText={setNewItemTitle}
                                placeholder="输入工作项标题…"
                                placeholderTextColor={theme.colors.textSecondary}
                                returnKeyType="done"
                                onSubmitEditing={() => void handleQuickCreateItem()}
                            />
                            <View style={styles.newItemActions}>
                                <Pressable
                                    style={styles.softChip}
                                    onPress={() => {
                                        setShowNewItemInput(false);
                                        setNewItemTitle('');
                                    }}
                                >
                                    <Text style={styles.softChipText}>取消</Text>
                                </Pressable>
                                <Pressable
                                    style={[
                                        styles.primaryChip,
                                        (!newItemTitle.trim() || busyId === 'new-item') && { opacity: 0.5 },
                                    ]}
                                    disabled={!newItemTitle.trim() || busyId === 'new-item'}
                                    onPress={() => void handleQuickCreateItem()}
                                >
                                    <Text style={styles.primaryChipText}>新建事项</Text>
                                </Pressable>
                            </View>
                        </View>
                    ) : null}

                    <ItemGroup
                        headerStyle={{ paddingTop: 18 }}
                        title={
                            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                                <Text
                                    style={{
                                        fontSize: Platform.select({ ios: 13, default: 14 }),
                                        color: theme.colors.groupped.sectionTitle,
                                        ...Typography.default('regular'),
                                    }}
                                >
                                    工作项清单
                                </Text>
                                {loadingItems ? (
                                    <ActivityIndicator
                                        size="small"
                                        color={theme.colors.textSecondary}
                                        style={{ transform: [{ scale: 0.7 }] }}
                                    />
                                ) : null}
                            </View>
                        }
                        headerAction={{
                            label: showNewItemInput ? '收起' : '+ 新建事项',
                            highlighted: showNewItemInput,
                            onPress: () => setShowNewItemInput((v) => !v),
                        }}
                    >
                        {visibleItems.length === 0 ? (
                            <View style={styles.emptyBox}>
                                <Text style={styles.emptyText}>
                                    {!hasLoadedItems ? '正在加载...' : '暂无工作项'}
                                </Text>
                            </View>
                        ) : (
                            visibleItems.map((item, idx) => {
                                const isLast = idx === visibleItems.length - 1;
                                const expanded = expandedItemId === item.id;
                                const pal = statusPalette(item.status, theme.dark);
                                const unansweredAsk = findUnansweredAsk(item);
                                const firstQuestion = unansweredAsk?.ask.questions?.[0] ?? null;
                                const titleText = item.body?.title || `事项 #${item.seq}`;
                                const subParts = [
                                    resolveSessionLabel(item.linkedSessionId),
                                    item.body?.waitReason || formatRelativeTimeZh(item.updatedAt),
                                ].filter(Boolean);

                                return (
                                    <View key={item.id} style={!isLast && styles.itemRowDivider}>
                                        <Pressable
                                            style={styles.itemRowMain}
                                            onPress={() => setExpandedItemId(expanded ? null : item.id)}
                                        >
                                            <View style={styles.itemTopLine}>
                                                <View style={styles.itemTitleWrap}>
                                                    <Text style={styles.itemSeq}>#{item.seq}</Text>
                                                    <Text style={styles.itemTitle} numberOfLines={expanded ? 4 : 2}>
                                                        {titleText}
                                                    </Text>
                                                </View>
                                                <View style={[styles.statusBadge, { backgroundColor: pal.bg }]}>
                                                    <Text style={[styles.statusBadgeText, { color: pal.fg }]}>
                                                        {pal.label}
                                                    </Text>
                                                </View>
                                            </View>
                                            <Text style={styles.itemSub} numberOfLines={1}>
                                                {subParts.join(' · ')}
                                            </Text>
                                        </Pressable>

                                        {expanded ? (
                                            <View style={styles.itemExpanded}>
                                                {unansweredAsk && firstQuestion ? (
                                                    <View style={styles.askCard}>
                                                        <Text style={styles.askQuestion}>
                                                            {firstQuestion.question}
                                                        </Text>
                                                        <View style={styles.askOptionsWrap}>
                                                            {firstQuestion.options.map((opt) => (
                                                                <Pressable
                                                                    key={opt.id}
                                                                    style={[
                                                                        styles.askOptBtn,
                                                                        opt.recommended && styles.askOptBtnRec,
                                                                        busyId === item.id && { opacity: 0.5 },
                                                                    ]}
                                                                    disabled={busyId === item.id}
                                                                    onPress={() =>
                                                                        void handleQuickAnswerAsk(
                                                                            item,
                                                                            unansweredAsk.askEventId,
                                                                            firstQuestion.id,
                                                                            opt.id,
                                                                            opt.label,
                                                                        )
                                                                    }
                                                                >
                                                                    <Text
                                                                        style={[
                                                                            styles.askOptText,
                                                                            opt.recommended && styles.askOptTextRec,
                                                                        ]}
                                                                    >
                                                                        {opt.label}
                                                                    </Text>
                                                                </Pressable>
                                                            ))}
                                                        </View>
                                                    </View>
                                                ) : item.body?.description ? (
                                                    <Text style={styles.itemNote}>{item.body.description}</Text>
                                                ) : null}

                                                <View style={styles.actionStrip}>
                                                    {item.status !== 'done' ? (
                                                        <Pressable
                                                            style={[styles.softChip, busyId === item.id && { opacity: 0.5 }]}
                                                            disabled={busyId === item.id}
                                                            onPress={() => void handleChangeItemStatus(item, 'done', null)}
                                                        >
                                                            <Ionicons name="checkmark" size={13} color={theme.colors.textSecondary} />
                                                            <Text style={styles.softChipText}>标记完成</Text>
                                                        </Pressable>
                                                    ) : (
                                                        <Pressable
                                                            style={[styles.softChip, busyId === item.id && { opacity: 0.5 }]}
                                                            disabled={busyId === item.id}
                                                            onPress={() => void handleChangeItemStatus(item, 'working', null)}
                                                        >
                                                            <Ionicons name="refresh" size={12} color={theme.colors.textSecondary} />
                                                            <Text style={styles.softChipText}>重新打开</Text>
                                                        </Pressable>
                                                    )}

                                                    {item.status === 'needs_you' || item.status === 'working' ? (
                                                        <Pressable
                                                            style={[styles.softChip, busyId === item.id && { opacity: 0.5 }]}
                                                            disabled={busyId === item.id}
                                                            onPress={() =>
                                                                void handleChangeItemStatus(item, 'waiting', '已延后 1 天提醒')
                                                            }
                                                        >
                                                            <Ionicons name="time-outline" size={13} color={theme.colors.textSecondary} />
                                                            <Text style={styles.softChipText}>稍后提醒</Text>
                                                        </Pressable>
                                                    ) : null}

                                                    {item.linkedSessionId ? (
                                                        <Pressable
                                                            style={styles.softChip}
                                                            onPress={() => {
                                                                if (embedded) onClosePanel();
                                                                navigateToSession(item.linkedSessionId!);
                                                            }}
                                                        >
                                                            <Ionicons name="open-outline" size={12} color={theme.colors.textLink} />
                                                            <Text style={[styles.softChipText, { color: theme.colors.textLink }]}>
                                                                查看关联会话
                                                            </Text>
                                                        </Pressable>
                                                    ) : null}
                                                </View>
                                            </View>
                                        ) : null}
                                    </View>
                                );
                            })
                        )}
                    </ItemGroup>
                </>
            )}

            {subTab === 'sessions' && (
                <>
                    <ItemGroup
                        title={`当前监管会话（${watches.length}）`}
                        headerAction={{
                            label: showAttachPicker ? '收起' : '添加会话',
                            highlighted: showAttachPicker,
                            onPress: () => setShowAttachPicker((v) => !v),
                        }}
                        headerStyle={{ paddingTop: 18 }}
                        footer={`在任意普通会话输入 @${bot.slug} 也会自动加入这里的监管列表。`}
                    >
                        {watches.length === 0 ? (
                            <Item
                                title="暂未监管任何会话"
                                subtitle="点击右上角「添加会话」或在任意会话打 @ 召唤 Bot"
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
                                            if (embedded) onClosePanel();
                                            navigateToSession(w.sessionId);
                                        }}
                                        showChevron={false}
                                        rightElement={
                                            <Pressable
                                                style={styles.rowActionBtn}
                                                hitSlop={8}
                                                onPress={(e) => {
                                                    e.stopPropagation?.();
                                                    onOpenWatchMenu(w, name);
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

                    {showAttachPicker ? (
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
                                            onPress={() => onOpenAttachMenu(s, () => setShowAttachPicker(false))}
                                        />
                                    );
                                })
                            )}
                        </ItemGroup>
                    ) : null}
                </>
            )}

            {subTab === 'automations' && (
                <>
                    <ItemGroup
                        headerStyle={{ paddingTop: 18 }}
                        title={
                            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                                <Text
                                    style={{
                                        fontSize: Platform.select({ ios: 13, default: 14 }),
                                        color: theme.colors.groupped.sectionTitle,
                                        ...Typography.default('regular'),
                                    }}
                                >
                                    自定义定时任务（{customSchedules.length}）
                                </Text>
                                {loadingSchedules ? (
                                    <ActivityIndicator
                                        size="small"
                                        color={theme.colors.textSecondary}
                                        style={{ transform: [{ scale: 0.7 }] }}
                                    />
                                ) : null}
                            </View>
                        }
                    >
                        {customSchedules.length === 0 ? (
                            <View style={styles.emptyBox}>
                                <Text style={styles.emptyText}>
                                    {!hasLoadedSchedules ? '正在加载...' : '暂无自定义定时任务'}
                                </Text>
                            </View>
                        ) : (
                            customSchedules.map((task, idx) =>
                                renderScheduleRow(task, idx === customSchedules.length - 1),
                            )
                        )}
                    </ItemGroup>

                    <ItemGroup>
                        <Item
                            title="在聊天中一句话新建日程"
                            subtitle="例如“每周一 9 点汇总未合并 PR 与阻塞会话”"
                            icon={<Ionicons name="chatbubble-ellipses-outline" size={22} color={theme.colors.textLink} />}
                            onPress={handleCreateScheduleInChat}
                        />
                    </ItemGroup>

                    {builtinSchedules.length > 0 ? (
                        <ItemGroup title="内置后台任务">
                            {builtinSchedules.map((task, idx) =>
                                renderScheduleRow(task, idx === builtinSchedules.length - 1),
                            )}
                        </ItemGroup>
                    ) : null}
                </>
            )}

            {toast ? (
                <View style={styles.toast}>
                    <Text style={styles.toastText}>{toast}</Text>
                </View>
            ) : null}
        </View>
    );
});
