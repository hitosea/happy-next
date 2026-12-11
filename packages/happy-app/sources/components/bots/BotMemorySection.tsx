import React from 'react';
import {
    ActivityIndicator,
    Modal as RNModal,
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
import { Modal } from '@/modal';
import { searchFieldMetrics } from '@/components/SearchField';
import { useBotStore, type BotMemorySubTab, type BotRecord } from '@/sync/bots/botStore';
import {
    BOT_MEMORY_INDEX_LINE_CAP,
    countBotMemoryLines,
    formatMemoryDayLabel,
    formatMemoryShortDate,
    formatMemoryTime,
    parseBotMemoryFacts,
    type BotMemoryFact,
    type BotMemoryHistoryEntry,
    type BotMemoryTopicFile,
} from '@/sync/bots/botMemoryModel';
import {
    addBotMemoryFactOp,
    editBotMemoryFactOp,
    forgetBotMemoryFactOp,
    loadBotMemoryWorkspace,
    saveBotMemoryRawOp,
    undoBotMemoryDoc,
    undoBotMemoryHistoryOp,
} from '@/sync/bots/botOps';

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
    subTabCountText: {
        fontSize: 11,
        color: theme.colors.textSecondary,
        fontVariant: ['tabular-nums'],
        ...Typography.default('semiBold'),
    },
    subTabCountTextActive: {
        color: theme.colors.textLink,
    },
    quickAddWrap: {
        paddingHorizontal: 16,
        paddingTop: 12,
    },
    quickAddBox: {
        height: searchFieldMetrics.height,
        flexDirection: 'row',
        alignItems: 'center',
        gap: searchFieldMetrics.gap,
        paddingHorizontal: searchFieldMetrics.paddingHorizontal,
        borderRadius: searchFieldMetrics.borderRadius,
        backgroundColor: theme.colors.surface,
    },
    quickAddInput: {
        flex: 1,
        height: '100%',
        padding: 0,
        margin: 0,
        fontSize: searchFieldMetrics.fontSize,
        color: theme.colors.text,
        textAlignVertical: 'center',
        includeFontPadding: false,
        ...Typography.default(),
        ...(Platform.OS === 'web' ? { outlineStyle: 'none', outlineWidth: 0 } as any : null),
    },
    quickAddBtn: {
        paddingHorizontal: 12,
        height: 28,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.colors.textLink,
    },
    quickAddBtnText: {
        color: '#FFFFFF',
        fontSize: 12.5,
        ...Typography.default('semiBold'),
    },
    headerTitleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        flex: 1,
        gap: 8,
    },
    headerTitleLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    headerTitleMono: {
        fontSize: Platform.select({ ios: 12.5, default: 13 }),
        color: theme.colors.groupped.sectionTitle,
        ...Typography.mono('semiBold'),
    },
    gaugeRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 7,
    },
    gaugeText: {
        fontSize: 11.5,
        color: theme.colors.textSecondary,
        fontVariant: ['tabular-nums'],
        ...Typography.default(),
    },
    gaugeTrack: {
        width: 42,
        height: 4,
        borderRadius: 99,
        backgroundColor: theme.dark ? 'rgba(255,255,255,0.12)' : 'rgba(118,118,128,0.14)',
        overflow: 'hidden',
    },
    gaugeFill: {
        height: '100%',
        borderRadius: 99,
        backgroundColor: theme.colors.textLink,
    },
    rawToggleBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 3,
        paddingHorizontal: 7,
        paddingVertical: 3,
        borderRadius: 6,
        backgroundColor: theme.dark ? 'rgba(255,255,255,0.09)' : 'rgba(118,118,128,0.11)',
    },
    rawToggleBtnActive: {
        backgroundColor: theme.dark ? 'rgba(10,132,255,0.22)' : 'rgba(0,122,255,0.12)',
    },
    rawToggleText: {
        fontSize: 11.5,
        color: theme.colors.textSecondary,
        ...Typography.default('medium'),
    },
    rawToggleTextActive: {
        color: theme.colors.textLink,
    },
    factRow: {
        paddingHorizontal: 16,
        paddingVertical: 12,
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 10,
    },
    factRowDivider: {
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    factBody: {
        flex: 1,
        minWidth: 0,
    },
    factText: {
        fontSize: 14,
        lineHeight: 20,
        color: theme.colors.text,
        ...Typography.default(),
    },
    factMeta: {
        marginTop: 4,
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    factActions: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 2,
    },
    factIconBtn: {
        width: 28,
        height: 28,
        borderRadius: 7,
        alignItems: 'center',
        justifyContent: 'center',
    },
    inlineEditWrap: {
        paddingHorizontal: 14,
        paddingVertical: 12,
        gap: 10,
        backgroundColor: theme.dark ? 'rgba(255,255,255,0.04)' : 'rgba(0,122,255,0.03)',
    },
    inlineEditInput: {
        minHeight: 68,
        borderRadius: 9,
        borderWidth: 1,
        borderColor: theme.colors.textLink,
        backgroundColor: theme.colors.surface,
        paddingHorizontal: 10,
        paddingVertical: 8,
        color: theme.colors.text,
        fontSize: 14,
        lineHeight: 20,
        textAlignVertical: 'top',
        ...Typography.default(),
    },
    inlineEditBtns: {
        flexDirection: 'row',
        justifyContent: 'flex-end',
        alignItems: 'center',
        gap: 8,
    },
    ghostBtn: {
        paddingHorizontal: 10,
        height: 30,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
    },
    ghostBtnText: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        ...Typography.default('medium'),
    },
    primarySmallBtn: {
        paddingHorizontal: 12,
        height: 30,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.colors.textLink,
    },
    primarySmallBtnText: {
        fontSize: 13,
        color: '#FFFFFF',
        ...Typography.default('semiBold'),
    },
    rawWrap: {
        paddingHorizontal: 16,
        paddingTop: 14,
        paddingBottom: 10,
    },
    rawEditor: {
        minHeight: 240,
        color: theme.colors.text,
        fontSize: 13,
        lineHeight: 20,
        textAlignVertical: 'top',
        padding: 0,
        margin: 0,
        ...Typography.mono(),
    },
    rawFooter: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 16,
        paddingVertical: 10,
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: theme.colors.divider,
    },
    rawFooterHint: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        flex: 1,
        ...Typography.default(),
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
    noticeBanner: {
        position: 'absolute',
        left: 16,
        right: 16,
        bottom: 18,
        paddingHorizontal: 14,
        paddingVertical: 10,
        borderRadius: 12,
        backgroundColor: theme.dark ? 'rgba(58,58,60,0.95)' : 'rgba(28,28,30,0.92)',
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
        shadowColor: '#000000',
        shadowOffset: { width: 0, height: 6 },
        shadowOpacity: 0.22,
        shadowRadius: 14,
        elevation: 6,
        zIndex: 30,
    },
    noticeText: {
        flex: 1,
        fontSize: 12.5,
        color: '#FFFFFF',
        ...Typography.default(),
    },
    noticeUndoText: {
        fontSize: 12.5,
        color: '#5AC8FA',
        ...Typography.default('semiBold'),
    },
    histRowHead: {
        paddingHorizontal: 14,
        paddingVertical: 11,
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 10,
    },
    histIconCircle: {
        width: 22,
        height: 22,
        borderRadius: 11,
        alignItems: 'center',
        justifyContent: 'center',
        marginTop: 1,
    },
    histBody: {
        flex: 1,
        minWidth: 0,
    },
    histTitle: {
        fontSize: 13.5,
        lineHeight: 19,
        color: theme.colors.text,
        ...Typography.default('medium'),
    },
    histSub: {
        marginTop: 2,
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    histDetail: {
        paddingLeft: 46,
        paddingRight: 14,
        paddingBottom: 12,
        gap: 8,
    },
    diffBox: {
        borderRadius: 8,
        overflow: 'hidden',
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
    },
    diffLine: {
        paddingHorizontal: 9,
        paddingVertical: 5,
        fontSize: 12,
        lineHeight: 18,
        ...Typography.mono(),
    },
    diffRemoved: {
        backgroundColor: theme.dark ? 'rgba(255,69,58,0.18)' : 'rgba(255,59,48,0.12)',
        color: theme.dark ? '#FF7B72' : '#C62828',
    },
    diffAdded: {
        backgroundColor: theme.dark ? 'rgba(48,209,88,0.18)' : 'rgba(52,199,89,0.13)',
        color: theme.dark ? '#5BE37D' : '#1B7F36',
    },
    undoChip: {
        alignSelf: 'flex-start',
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 7,
        backgroundColor: theme.dark ? 'rgba(10,132,255,0.18)' : 'rgba(0,122,255,0.10)',
    },
    undoChipText: {
        fontSize: 12,
        color: theme.colors.textLink,
        ...Typography.default('semiBold'),
    },
    undoneLabel: {
        fontSize: 11.5,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    topicModalBackdrop: {
        flex: 1,
        backgroundColor: 'rgba(0,0,0,0.45)',
        justifyContent: 'flex-end',
    },
    topicModalSheet: {
        maxHeight: '78%',
        backgroundColor: theme.colors.surface,
        borderTopLeftRadius: 18,
        borderTopRightRadius: 18,
        paddingBottom: 28,
    },
    topicModalHead: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 16,
        paddingVertical: 14,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    topicModalTitle: {
        fontSize: 14,
        color: theme.colors.text,
        ...Typography.mono('semiBold'),
    },
    topicModalBody: {
        paddingHorizontal: 16,
        paddingVertical: 14,
    },
    topicModalCode: {
        fontSize: 13,
        lineHeight: 20,
        color: theme.colors.text,
        ...Typography.mono(),
    },
}));

function authorLabel(author: BotMemoryHistoryEntry['author'], botName: string): string {
    switch (author) {
        case 'owner':
            return '你';
        case 'tidy-up':
            return '夜间整理 · Tidy-up';
        case 'bot':
        default:
            return botName;
    }
}

function historyBadgeConfig(kind: BotMemoryHistoryEntry['kind'], dark: boolean): {
    icon: React.ComponentProps<typeof Ionicons>['name'];
    bg: string;
    fg: string;
} {
    switch (kind) {
        case 'add':
            return {
                icon: 'add',
                bg: dark ? 'rgba(48,209,88,0.18)' : 'rgba(52,199,89,0.14)',
                fg: dark ? '#5BE37D' : '#1B7F36',
            };
        case 'forget':
            return {
                icon: 'remove',
                bg: dark ? 'rgba(255,69,58,0.18)' : 'rgba(255,59,48,0.13)',
                fg: dark ? '#FF7B72' : '#C62828',
            };
        case 'tidy':
            return {
                icon: 'sparkles',
                bg: dark ? 'rgba(125,122,255,0.20)' : 'rgba(88,86,214,0.14)',
                fg: dark ? '#A5A3FF' : '#5856D6',
            };
        case 'undo':
            return {
                icon: 'arrow-undo',
                bg: dark ? 'rgba(255,159,10,0.20)' : 'rgba(255,149,0,0.14)',
                fg: dark ? '#FFB340' : '#C77700',
            };
        case 'edit':
        case 'raw':
        default:
            return {
                icon: 'pencil',
                bg: dark ? 'rgba(255,255,255,0.10)' : 'rgba(118,118,128,0.12)',
                fg: dark ? '#A1A1A6' : '#6C6C70',
            };
    }
}

export const BotMemorySection = React.memo(function BotMemorySection({
    bot,
    active = true,
    embedded = false,
}: {
    bot: BotRecord;
    active?: boolean;
    embedded?: boolean;
}) {
    const { theme } = useUnistyles();
    const subTab = useBotStore((s) => s.activeMemorySubTab);
    const setSubTab = useBotStore((s) => s.setMemorySubTab);

    const [content, setContent] = React.useState('');
    const [history, setHistory] = React.useState<BotMemoryHistoryEntry[]>([]);
    const [topics, setTopics] = React.useState<BotMemoryTopicFile[]>([]);
    const [hasLegacyUndo, setHasLegacyUndo] = React.useState(false);
    const [loading, setLoading] = React.useState(false);
    const [hasLoaded, setHasLoaded] = React.useState(false);
    const [busy, setBusy] = React.useState(false);

    const [quickAdd, setQuickAdd] = React.useState('');
    const [rawMode, setRawMode] = React.useState(false);
    const [rawDraft, setRawDraft] = React.useState('');
    const [editingFact, setEditingFact] = React.useState<BotMemoryFact | null>(null);
    const [editDraft, setEditDraft] = React.useState('');
    const [openHistoryId, setOpenHistoryId] = React.useState<string | null>(null);
    const [activeTopic, setActiveTopic] = React.useState<BotMemoryTopicFile | null>(null);
    const [notice, setNotice] = React.useState<{ text: string; undoHistoryId?: string } | null>(null);

    const rawModeRef = React.useRef(rawMode);
    rawModeRef.current = rawMode;
    const prevActiveRef = React.useRef(active);
    const loadSeqRef = React.useRef(0);

    const noticeTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const showNotice = React.useCallback((text: string, undoHistoryId?: string) => {
        setNotice({ text, undoHistoryId });
        if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
        noticeTimerRef.current = setTimeout(() => setNotice(null), 4200);
    }, []);

    React.useEffect(() => {
        return () => {
            if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
        };
    }, []);

    const fetchWorkspace = React.useCallback((opts: { silent: boolean }) => {
        const seq = ++loadSeqRef.current;
        if (!opts.silent) {
            setLoading(true);
        }
        void loadBotMemoryWorkspace(bot.id)
            .then((ws) => {
                if (loadSeqRef.current !== seq) return;
                setContent(ws.content);
                if (!opts.silent || !rawModeRef.current) {
                    setRawDraft(ws.content);
                }
                setHistory(ws.history);
                setTopics(ws.topics);
                setHasLegacyUndo(ws.hasUndo);
                if (ws.history.length > 0) {
                    setOpenHistoryId((prev) => prev ?? ws.history[0].id);
                }
                setHasLoaded(true);
            })
            .catch(() => {
                if (loadSeqRef.current !== seq) return;
                setHasLoaded(true);
            })
            .finally(() => {
                if (loadSeqRef.current === seq && !opts.silent) {
                    setLoading(false);
                }
            });
    }, [bot.id]);

    React.useEffect(() => {
        setContent('');
        setRawDraft('');
        setHistory([]);
        setTopics([]);
        setHasLegacyUndo(false);
        setEditingFact(null);
        setRawMode(false);
        setHasLoaded(false);
        fetchWorkspace({ silent: false });
    }, [bot.id, fetchWorkspace]);

    React.useEffect(() => {
        const wasActive = prevActiveRef.current;
        prevActiveRef.current = active;
        if (!wasActive && active && hasLoaded) {
            fetchWorkspace({ silent: true });
        }
    }, [active, hasLoaded, fetchWorkspace]);

    const facts = React.useMemo(() => parseBotMemoryFacts(content), [content]);
    const lineCount = React.useMemo(() => countBotMemoryLines(content), [content]);
    const gaugePct = Math.min(100, lineCount > 0 ? Math.max(4, Math.round((lineCount / BOT_MEMORY_INDEX_LINE_CAP) * 100)) : 0);
    const gaugeOverWarn = lineCount / BOT_MEMORY_INDEX_LINE_CAP >= 0.8;

    const handleQuickAdd = async () => {
        const text = quickAdd.trim();
        if (!text || busy) return;
        setBusy(true);
        try {
            const res = await addBotMemoryFactOp(bot.id, text);
            if (!res.ok) {
                Modal.alert('已拦截写入', res.error);
                return;
            }
            setContent(res.content);
            setRawDraft(res.content);
            setHistory(res.history);
            if (res.historyEntryId) setOpenHistoryId(res.historyEntryId);
            setHasLegacyUndo(true);
            setQuickAdd('');
            if (res.alreadyExists) {
                showNotice('这条事实已经在记忆里了');
            } else {
                showNotice('已记住并加密同步');
            }
        } catch (err) {
            Modal.alert('添加失败', err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    const handleSaveEdit = async () => {
        if (!editingFact || busy) return;
        const nextText = editDraft.trim();
        if (!nextText) return;
        setBusy(true);
        try {
            const res = await editBotMemoryFactOp(bot.id, editingFact.text, nextText);
            if (!res.ok) {
                Modal.alert('已拦截写入', res.error);
                return;
            }
            setContent(res.content);
            setRawDraft(res.content);
            setHistory(res.history);
            if (res.historyEntryId) setOpenHistoryId(res.historyEntryId);
            setHasLegacyUndo(true);
            setEditingFact(null);
            showNotice('记忆已更新并同步');
        } catch (err) {
            Modal.alert('保存失败', err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    const handleForget = async (fact: BotMemoryFact) => {
        if (busy) return;
        setBusy(true);
        try {
            const res = await forgetBotMemoryFactOp(bot.id, fact.text);
            if (!res.ok) {
                Modal.alert('遗忘失败', res.error);
                return;
            }
            setContent(res.content);
            setRawDraft(res.content);
            setHistory(res.history);
            if (res.historyEntryId) setOpenHistoryId(res.historyEntryId);
            setHasLegacyUndo(true);
            if (editingFact?.id === fact.id) {
                setEditingFact(null);
            }
            showNotice('已遗忘（14 天内不重复写入）', res.historyEntryId);
        } catch (err) {
            Modal.alert('遗忘失败', err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    const handleSaveRaw = async () => {
        if (busy) return;
        setBusy(true);
        try {
            const res = await saveBotMemoryRawOp(bot.id, rawDraft);
            if (!res.ok) {
                Modal.alert('已拦截写入', res.error);
                return;
            }
            setContent(res.content);
            setRawDraft(res.content);
            setHistory(res.history);
            if (res.historyEntryId) setOpenHistoryId(res.historyEntryId);
            setHasLegacyUndo(true);
            setRawMode(false);
            showNotice('MEMORY.md 已加密同步');
        } catch (err) {
            Modal.alert('保存失败', err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    const handleUndoHistory = async (historyId: string) => {
        if (busy) return;
        setBusy(true);
        try {
            const res = await undoBotMemoryHistoryOp(bot.id, historyId);
            if (!res.ok) {
                Modal.alert('撤销失败', res.error);
                return;
            }
            setContent(res.content);
            setRawDraft(res.content);
            setHistory(res.history);
            if (res.undone === false) {
                showNotice('这些行之后已被修改，无需撤销');
            } else {
                showNotice('已精准撤销该条变更');
            }
        } catch (err) {
            Modal.alert('撤销失败', err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    const handleLegacyUndo = async () => {
        if (busy) return;
        setBusy(true);
        try {
            const res = await undoBotMemoryDoc(bot.id);
            if (res.ok && typeof res.content === 'string') {
                setContent(res.content);
                setRawDraft(res.content);
                showNotice('MEMORY.md 已恢复到上一版本快照');
            } else {
                showNotice('暂无可恢复的历史快照');
            }
        } catch (err) {
            Modal.alert('撤销失败', err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    const groupedHistory = React.useMemo(() => {
        const now = new Date();
        const groups: Array<{ day: string; rows: BotMemoryHistoryEntry[] }> = [];
        for (const row of history) {
            const day = formatMemoryDayLabel(row.at, now);
            const last = groups[groups.length - 1];
            if (last && last.day === day) {
                last.rows.push(row);
            } else {
                groups.push({ day, rows: [row] });
            }
        }
        return groups;
    }, [history]);

    const subTabs: Array<{ key: BotMemorySubTab; label: string; count: number }> = [
        { key: 'facts', label: '当前记忆', count: facts.length },
        { key: 'history', label: '变更历史', count: history.length },
    ];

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
                            <View style={[styles.subTabCount, active && styles.subTabCountActive]}>
                                <Text style={[styles.subTabCountText, active && styles.subTabCountTextActive]}>
                                    {t.count}
                                </Text>
                            </View>
                        </Pressable>
                    );
                })}
            </View>

            {subTab === 'facts' ? (
                <>
                    <View style={styles.quickAddWrap}>
                        <View style={styles.quickAddBox}>
                            <Ionicons name="add" size={searchFieldMetrics.iconSize} color={theme.colors.textSecondary} />
                            <TextInput
                                style={styles.quickAddInput}
                                value={quickAdd}
                                onChangeText={setQuickAdd}
                                placeholder="记住新事情…"
                                placeholderTextColor={theme.colors.textSecondary}
                                editable={!busy}
                                autoCorrect={false}
                                autoCapitalize="none"
                                underlineColorAndroid="transparent"
                                returnKeyType="done"
                                onSubmitEditing={() => void handleQuickAdd()}
                            />
                            {quickAdd.trim().length > 0 ? (
                                <Pressable
                                    style={[styles.quickAddBtn, busy && { opacity: 0.5 }]}
                                    disabled={busy}
                                    onPress={() => void handleQuickAdd()}
                                >
                                    <Text style={styles.quickAddBtnText}>添加</Text>
                                </Pressable>
                            ) : null}
                        </View>
                    </View>

                    <ItemGroup
                        headerStyle={{ paddingTop: 20 }}
                        title={
                            <View style={styles.headerTitleRow}>
                                <View style={styles.headerTitleLeft}>
                                    <Text style={styles.headerTitleMono}>MEMORY.md</Text>
                                    {(loading || busy) ? (
                                        <ActivityIndicator
                                            size="small"
                                            color={theme.colors.textSecondary}
                                            style={{ transform: [{ scale: 0.7 }] }}
                                        />
                                    ) : null}
                                </View>
                                <View style={styles.gaugeRow}>
                                    <Text style={styles.gaugeText}>
                                        {lineCount} / {BOT_MEMORY_INDEX_LINE_CAP} 行
                                    </Text>
                                    <View style={styles.gaugeTrack}>
                                        <View
                                            style={[
                                                styles.gaugeFill,
                                                { width: `${gaugePct}%` as any },
                                                gaugeOverWarn && { backgroundColor: '#FF9500' },
                                            ]}
                                        />
                                    </View>
                                    <Pressable
                                        style={[styles.rawToggleBtn, rawMode && styles.rawToggleBtnActive]}
                                        onPress={() => {
                                            if (!rawMode) setRawDraft(content);
                                            setEditingFact(null);
                                            setRawMode((v) => !v);
                                        }}
                                    >
                                        <Ionicons
                                            name={rawMode ? 'list-outline' : 'code-slash-outline'}
                                            size={12}
                                            color={rawMode ? theme.colors.textLink : theme.colors.textSecondary}
                                        />
                                        <Text style={[styles.rawToggleText, rawMode && styles.rawToggleTextActive]}>
                                            {rawMode ? '列表' : '源码'}
                                        </Text>
                                    </Pressable>
                                </View>
                            </View>
                        }
                        footer="每次会话载入前 200 行索引；已端到端加密同步，写入前自动拦截疑似密钥。"
                    >
                        {rawMode ? (
                            <View>
                                <View style={styles.rawWrap}>
                                    <TextInput
                                        style={styles.rawEditor}
                                        multiline
                                        editable={!busy}
                                        value={rawDraft}
                                        onChangeText={setRawDraft}
                                        placeholder="记录长期研发偏好、项目约定…"
                                        placeholderTextColor={theme.colors.textSecondary}
                                    />
                                </View>
                                <View style={styles.rawFooter}>
                                    <Text style={styles.rawFooterHint}>纯文本 Markdown 模式</Text>
                                    <Pressable
                                        style={[styles.primarySmallBtn, busy && { opacity: 0.5 }]}
                                        disabled={busy}
                                        onPress={() => void handleSaveRaw()}
                                    >
                                        <Text style={styles.primarySmallBtnText}>
                                            {busy ? '保存中…' : '加密保存'}
                                        </Text>
                                    </Pressable>
                                </View>
                            </View>
                        ) : facts.length === 0 ? (
                            <View style={styles.emptyBox}>
                                <Text style={styles.emptyText}>
                                    {!hasLoaded ? '正在加载...' : '暂无长期记忆'}
                                </Text>
                            </View>
                        ) : (
                            facts.map((fact, idx) => {
                                const isLast = idx === facts.length - 1;
                                const isEditing = editingFact?.id === fact.id;
                                if (isEditing) {
                                    return (
                                        <View
                                            key={fact.id}
                                            style={[styles.inlineEditWrap, !isLast && styles.factRowDivider]}
                                        >
                                            <TextInput
                                                style={styles.inlineEditInput}
                                                multiline
                                                autoFocus
                                                editable={!busy}
                                                value={editDraft}
                                                onChangeText={setEditDraft}
                                            />
                                            <View style={styles.inlineEditBtns}>
                                                <Pressable
                                                    style={styles.ghostBtn}
                                                    onPress={() => setEditingFact(null)}
                                                >
                                                    <Text style={styles.ghostBtnText}>取消</Text>
                                                </Pressable>
                                                <Pressable
                                                    style={[
                                                        styles.primarySmallBtn,
                                                        (busy || !editDraft.trim()) && { opacity: 0.5 },
                                                    ]}
                                                    disabled={busy || !editDraft.trim()}
                                                    onPress={() => void handleSaveEdit()}
                                                >
                                                    <Text style={styles.primarySmallBtnText}>保存修改</Text>
                                                </Pressable>
                                            </View>
                                        </View>
                                    );
                                }

                                const shortDate = formatMemoryShortDate(fact.date);
                                const metaParts = [
                                    shortDate,
                                    fact.source ? `来自 ${fact.source}` : '手动记录',
                                ].filter(Boolean);

                                return (
                                    <Pressable
                                        key={fact.id}
                                        style={[styles.factRow, !isLast && styles.factRowDivider]}
                                        onPress={() => {
                                            setEditingFact(fact);
                                            setEditDraft(fact.text);
                                        }}
                                    >
                                        <View style={styles.factBody}>
                                            <Text style={styles.factText}>{fact.text}</Text>
                                            <Text style={styles.factMeta}>{metaParts.join(' · ')}</Text>
                                        </View>
                                        <View style={styles.factActions}>
                                            <Pressable
                                                style={styles.factIconBtn}
                                                hitSlop={6}
                                                disabled={busy}
                                                onPress={(e) => {
                                                    e.stopPropagation?.();
                                                    setEditingFact(fact);
                                                    setEditDraft(fact.text);
                                                }}
                                                accessibilityLabel="编辑记忆"
                                            >
                                                <Ionicons
                                                    name="pencil-outline"
                                                    size={15}
                                                    color={theme.colors.textSecondary}
                                                />
                                            </Pressable>
                                            <Pressable
                                                style={styles.factIconBtn}
                                                hitSlop={6}
                                                disabled={busy}
                                                onPress={(e) => {
                                                    e.stopPropagation?.();
                                                    void handleForget(fact);
                                                }}
                                                accessibilityLabel="遗忘记忆"
                                            >
                                                <Ionicons
                                                    name="trash-outline"
                                                    size={15}
                                                    color={theme.colors.textDestructive}
                                                />
                                            </Pressable>
                                        </View>
                                    </Pressable>
                                );
                            })
                        )}
                    </ItemGroup>

                    {topics.length > 0 ? (
                        <ItemGroup title="专题笔记与归档">
                            {topics.map((topic) => (
                                <Item
                                    key={topic.name}
                                    title={`memory/${topic.name}`}
                                    subtitle={`${topic.lines} 行 · ${topic.isArchive ? '夜间整理归档' : '按需检索的专题笔记'}`}
                                    icon={
                                        <Ionicons
                                            name={topic.isArchive ? 'time-outline' : 'document-text-outline'}
                                            size={22}
                                            color={topic.isArchive ? theme.colors.textSecondary : theme.colors.textLink}
                                        />
                                    }
                                    onPress={() => setActiveTopic(topic)}
                                />
                            ))}
                        </ItemGroup>
                    ) : null}
                </>
            ) : (
                <>
                    {groupedHistory.length === 0 ? (
                        <ItemGroup headerStyle={{ paddingTop: 18 }}>
                            <View style={styles.emptyBox}>
                                <Text style={styles.emptyText}>
                                    {!hasLoaded ? '正在加载...' : '暂无变更记录'}
                                </Text>
                            </View>
                            {hasLegacyUndo ? (
                                <Item
                                    title="恢复到上一版本快照（Undo）"
                                    subtitle="兼容恢复上一次保存前的旧快照"
                                    icon={<Ionicons name="arrow-undo-outline" size={22} color="#FF9500" />}
                                    showChevron={false}
                                    onPress={() => void handleLegacyUndo()}
                                />
                            ) : null}
                        </ItemGroup>
                    ) : (
                        groupedHistory.map((group, gIdx) => (
                            <ItemGroup
                                key={group.day}
                                title={group.day}
                                headerStyle={gIdx === 0 ? { paddingTop: 18 } : undefined}
                            >
                                {group.rows.map((row, idx) => {
                                    const isLast = idx === group.rows.length - 1;
                                    const expanded = openHistoryId === row.id;
                                    const badge = historyBadgeConfig(row.kind, theme.dark);
                                    return (
                                        <View key={row.id} style={!isLast && styles.factRowDivider}>
                                            <Pressable
                                                style={styles.histRowHead}
                                                onPress={() => setOpenHistoryId(expanded ? null : row.id)}
                                            >
                                                <View style={[styles.histIconCircle, { backgroundColor: badge.bg }]}>
                                                    <Ionicons name={badge.icon} size={13} color={badge.fg} />
                                                </View>
                                                <View style={styles.histBody}>
                                                    <Text style={styles.histTitle}>{row.summary}</Text>
                                                    <Text style={styles.histSub}>
                                                        {authorLabel(row.author, bot.config.name)} · {formatMemoryTime(row.at)}
                                                    </Text>
                                                </View>
                                                <Ionicons
                                                    name={expanded ? 'chevron-up' : 'chevron-down'}
                                                    size={15}
                                                    color={theme.colors.textSecondary}
                                                    style={{ marginTop: 2 }}
                                                />
                                            </Pressable>

                                            {expanded ? (
                                                <View style={styles.histDetail}>
                                                    {(row.removed.length > 0 || row.added.length > 0) ? (
                                                        <View style={styles.diffBox}>
                                                            {row.removed.map((line, i) => (
                                                                <Text key={`r-${i}`} style={[styles.diffLine, styles.diffRemoved]}>
                                                                    {`− ${line}`}
                                                                </Text>
                                                            ))}
                                                            {row.added.map((line, i) => (
                                                                <Text key={`a-${i}`} style={[styles.diffLine, styles.diffAdded]}>
                                                                    {`+ ${line}`}
                                                                </Text>
                                                            ))}
                                                        </View>
                                                    ) : null}

                                                    {row.undoable ? (
                                                        <Pressable
                                                            style={[styles.undoChip, busy && { opacity: 0.5 }]}
                                                            disabled={busy}
                                                            onPress={() => void handleUndoHistory(row.id)}
                                                        >
                                                            <Ionicons
                                                                name="arrow-undo-outline"
                                                                size={13}
                                                                color={theme.colors.textLink}
                                                            />
                                                            <Text style={styles.undoChipText}>撤销此更改</Text>
                                                        </Pressable>
                                                    ) : (
                                                        <Text style={styles.undoneLabel}>已撤销</Text>
                                                    )}
                                                </View>
                                            ) : null}
                                        </View>
                                    );
                                })}
                            </ItemGroup>
                        ))
                    )}
                </>
            )}

            <RNModal
                visible={activeTopic !== null}
                transparent
                animationType="slide"
                onRequestClose={() => setActiveTopic(null)}
            >
                <Pressable style={styles.topicModalBackdrop} onPress={() => setActiveTopic(null)}>
                    <Pressable style={styles.topicModalSheet} onPress={(e) => e.stopPropagation?.()}>
                        <View style={styles.topicModalHead}>
                            <Text style={styles.topicModalTitle}>
                                {activeTopic ? `memory/${activeTopic.name}` : ''}
                            </Text>
                            <Pressable hitSlop={8} onPress={() => setActiveTopic(null)}>
                                <Text style={{ color: theme.colors.textLink, fontSize: 15, ...Typography.default('semiBold') }}>
                                    完成
                                </Text>
                            </Pressable>
                        </View>
                        <ScrollView style={styles.topicModalBody}>
                            <Text style={styles.topicModalCode} selectable>
                                {activeTopic?.content ?? ''}
                            </Text>
                        </ScrollView>
                    </Pressable>
                </Pressable>
            </RNModal>

            {notice ? (
                <View style={styles.noticeBanner}>
                    <Text style={styles.noticeText}>{notice.text}</Text>
                    {notice.undoHistoryId ? (
                        <Pressable
                            hitSlop={8}
                            onPress={() => {
                                const id = notice.undoHistoryId!;
                                setNotice(null);
                                void handleUndoHistory(id);
                            }}
                        >
                            <Text style={styles.noticeUndoText}>撤销</Text>
                        </Pressable>
                    ) : null}
                </View>
            ) : null}
        </View>
    );
});
