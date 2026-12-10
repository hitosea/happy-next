import React from 'react';
import { Pressable, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { Modal } from '@/modal';
import { storage } from '@/sync/storage';
import { useMachineNameMap } from '@/hooks/useMachineNameMap';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { getSessionName } from '@/utils/sessionUtils';
import { findBotByHomeSessionId, useBotStore } from '@/sync/bots/botStore';
import { undoBotMemoryDoc } from '@/sync/bots/botOps';
import { BotHeaderStatusIcon } from './BotVisuals';
import {
    describeItemEventKind,
    describeLifecycleEvent,
    type BotActivityEntry,
    type BotActivityFoldGroup,
    type ParsedBotMemoryPatch,
    type ParsedBotSystemPrompt,
} from './botMessagePresentation';

type EventTone = 'amber' | 'blue' | 'purple' | 'green' | 'gray';

interface EventPresentation {
    tone: EventTone;
    icon: keyof typeof Ionicons.glyphMap;
    leadText: string;
    highlightText?: string;
    tailText?: string;
    targetSessionId?: string;
    detailLines: string[];
    metaLine: string;
}

function formatShortTime(ts: number): string {
    if (!ts) return '';
    const d = new Date(ts);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
}

function useEventPresentationResolver() {
    const machineNames = useMachineNameMap();
    const bots = useBotStore((s) => s.bots);
    const itemsByBotId = useBotStore((s) => s.itemsByBotId);

    const resolveSessionDisplay = React.useCallback(
        (sessionId: string): { title: string; machineLabel: string | null } => {
            const session = storage.getState().sessions[sessionId];
            if (!session) {
                return { title: `会话 ${sessionId.slice(0, 8)}`, machineLabel: null };
            }
            const title = getSessionName(session);
            const machineId = session.metadata?.machineId;
            const machineLabel = machineId ? (machineNames.get(machineId) ?? null) : null;
            return { title, machineLabel };
        },
        [machineNames],
    );

    const resolveItemTitle = React.useCallback(
        (itemId: string): string | null => {
            for (const botId of Object.keys(itemsByBotId)) {
                const found = itemsByBotId[botId]?.find((it) => it.id === itemId);
                if (found?.body?.title) {
                    return found.body.title;
                }
            }
            return null;
        },
        [itemsByBotId],
    );

    const resolvePrompt = React.useCallback(
        (parsed: ParsedBotSystemPrompt, quiet: boolean): EventPresentation => {
            if (parsed.kind === 'look_around') {
                return {
                    tone: 'gray',
                    icon: 'flash-outline',
                    leadText: 'Look around 只读巡检',
                    tailText: quiet ? ' · 无异常' : '',
                    detailLines: [`后台只读巡检触发（@${parsed.botSlug}）`],
                    metaLine: `runMode=look_around · @${parsed.botSlug}`,
                };
            }

            if (parsed.kind === 'tidy_up') {
                return {
                    tone: 'green',
                    icon: 'sparkles-outline',
                    leadText: '夜间记忆整理',
                    tailText: quiet ? ' · MEMORY.md 无需变更' : ' · 整理 MEMORY.md',
                    detailLines: [`零工具夜间记忆整理触发（@${parsed.botSlug}）`],
                    metaLine: `runMode=tidy_up · @${parsed.botSlug}`,
                };
            }

            // `wakeup`
            const primaryDigest = parsed.digests[0];
            const primaryItemEvent = parsed.itemEvents[0];

            if (parsed.reason === 'soft_takeover' && primaryDigest) {
                const { title, machineLabel } = resolveSessionDisplay(primaryDigest.sessionId);
                return {
                    tone: 'amber',
                    icon: 'pause-circle-outline',
                    leadText: '你已接管 ',
                    highlightText: title,
                    tailText: '，Bot 暂停自动发言',
                    targetSessionId: primaryDigest.sessionId,
                    detailLines: [
                        `来源会话：${title}${machineLabel ? `（${machineLabel}）` : ''} · 托管已由人类接管暂停`,
                        quiet ? 'Bot 处理结果：无需打扰用户（已静默）' : 'Bot 已收到接管通知',
                    ],
                    metaLine: `reason=soft_takeover · session=${primaryDigest.sessionId}`,
                };
            }

            if (parsed.reason === 'item_event' && primaryItemEvent) {
                const itemTitle = resolveItemTitle(primaryItemEvent.itemId);
                const actionDesc = describeItemEventKind(primaryItemEvent.kind);
                return {
                    tone: 'purple',
                    icon: 'checkmark-circle-outline',
                    leadText: itemTitle ? `${actionDesc} · ` : actionDesc,
                    highlightText: itemTitle ?? undefined,
                    tailText: parsed.itemEvents.length > 1 ? ` 等 ${parsed.itemEvents.length} 项` : '',
                    detailLines: parsed.itemEvents.map((ev) => {
                        const t = resolveItemTitle(ev.itemId);
                        return `${describeItemEventKind(ev.kind)}：${t ?? ev.itemId}`;
                    }),
                    metaLine: `reason=item_event · item=${primaryItemEvent.itemId} · kind=${primaryItemEvent.kind}`,
                };
            }

            if (primaryDigest) {
                const { title, machineLabel } = resolveSessionDisplay(primaryDigest.sessionId);
                const evText = describeLifecycleEvent(primaryDigest.event);
                const isErr = primaryDigest.event === 'error' || primaryDigest.event === 'waiting_permission';
                const extraCount = parsed.digests.length > 1 ? ` 等 ${parsed.digests.length} 个会话` : '';
                return {
                    tone: isErr ? 'amber' : 'blue',
                    icon: isErr ? 'alert-circle-outline' : 'checkmark-circle-outline',
                    leadText: '',
                    highlightText: title,
                    tailText: ` ${evText}${machineLabel ? `（${machineLabel}）` : ''}${extraCount}`,
                    targetSessionId: primaryDigest.sessionId,
                    detailLines: parsed.digests.map((d) => {
                        const info = resolveSessionDisplay(d.sessionId);
                        const hint = d.summaryHint ? ` · ${d.summaryHint}` : '';
                        return `${info.title}${info.machineLabel ? `（${info.machineLabel}）` : ''}：${describeLifecycleEvent(d.event)}${hint}`;
                    }),
                    metaLine: `reason=${parsed.reason} · session=${primaryDigest.sessionId} · event=${primaryDigest.event}`,
                };
            }

            return {
                tone: 'gray',
                icon: 'flash-outline',
                leadText: 'Bot 后台同步',
                tailText: `（${parsed.reason}）`,
                detailLines: [parsed.rawText],
                metaLine: `reason=${parsed.reason}`,
            };
        },
        [resolveSessionDisplay, resolveItemTitle],
    );

    const resolveBotDisplayName = React.useCallback(
        (botSlug: string): string => {
            for (const bot of Object.values(bots)) {
                if (bot.slug === botSlug) {
                    return bot.config?.name || bot.slug;
                }
            }
            return botSlug;
        },
        [bots],
    );

    return { resolvePrompt, resolveBotDisplayName };
}

function getTonePalette(tone: EventTone, isDark: boolean) {
    switch (tone) {
        case 'amber':
            return {
                fg: isDark ? '#FBBF24' : '#D97706',
                bg: isDark ? 'rgba(251, 191, 36, 0.15)' : 'rgba(245, 158, 11, 0.12)',
            };
        case 'blue':
            return {
                fg: isDark ? '#60A5FA' : '#2563EB',
                bg: isDark ? 'rgba(96, 165, 250, 0.15)' : 'rgba(37, 99, 235, 0.10)',
            };
        case 'purple':
            return {
                fg: isDark ? '#A78BFA' : '#7C3AED',
                bg: isDark ? 'rgba(167, 139, 250, 0.15)' : 'rgba(124, 58, 237, 0.11)',
            };
        case 'green':
            return {
                fg: isDark ? '#34D399' : '#059669',
                bg: isDark ? 'rgba(52, 211, 153, 0.15)' : 'rgba(16, 185, 129, 0.12)',
            };
        case 'gray':
        default:
            return {
                fg: isDark ? '#9CA3AF' : '#6B7280',
                bg: isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(15, 23, 42, 0.06)',
            };
    }
}

/**
 * Scheme A (Orca minimal quiet line) for a single system-generated Bot prompt
 * (`[BOT WAKEUP]`, `Look around`, or `Tidy-up`).
 */
export const BotSystemEventRow = React.memo(function BotSystemEventRow({
    parsed,
    quiet,
    createdAt,
}: {
    parsed: ParsedBotSystemPrompt;
    quiet: boolean;
    createdAt: number;
}) {
    const { theme } = useUnistyles();
    const navigateToSession = useNavigateToSession();
    const { resolvePrompt } = useEventPresentationResolver();
    const [expanded, setExpanded] = React.useState(false);

    const view = React.useMemo(() => resolvePrompt(parsed, quiet), [resolvePrompt, parsed, quiet]);
    const palette = getTonePalette(view.tone, theme.dark);
    const timeStr = formatShortTime(createdAt);

    return (
        <View style={styles.rowWrap}>
            <Pressable
                style={({ pressed }) => [styles.singleLine, pressed && styles.singleLinePressed]}
                onPress={() => setExpanded((v) => !v)}
            >
                <View style={[styles.iconBadge, { backgroundColor: palette.bg }]}>
                    <Ionicons name={view.icon} size={13} color={palette.fg} />
                </View>

                <Text style={styles.lineText} numberOfLines={1}>
                    {view.leadText}
                    {view.highlightText ? (
                        <Text style={styles.lineHighlight}>{view.highlightText}</Text>
                    ) : null}
                    {view.tailText ?? ''}
                </Text>

                {quiet ? (
                    <View style={styles.quietTag}>
                        <Text style={styles.quietTagText}>已静默</Text>
                    </View>
                ) : null}

                {view.targetSessionId ? (
                    <Pressable
                        hitSlop={6}
                        style={({ pressed }) => [styles.jumpBtn, pressed && { opacity: 0.7 }]}
                        onPress={(e) => {
                            e.stopPropagation?.();
                            navigateToSession(view.targetSessionId!);
                        }}
                    >
                        <Text style={styles.jumpBtnText}>查看会话</Text>
                    </Pressable>
                ) : null}

                <Ionicons
                    name={expanded ? 'chevron-down' : 'chevron-forward'}
                    size={12}
                    color={theme.colors.textSecondary}
                />
            </Pressable>

            {expanded ? (
                <View style={styles.rail}>
                    <View style={styles.detailCard}>
                        {view.detailLines.map((line, idx) => (
                            <Text key={idx} style={styles.detailLine}>
                                {line}
                            </Text>
                        ))}
                        <Text style={styles.detailMeta}>
                            {view.metaLine}
                            {timeStr ? ` · ${timeStr}` : ''}
                        </Text>
                    </View>
                </View>
            ) : null}
        </View>
    );
});

/**
 * Scheme A collapsed fold row for 2+ consecutive quiet Bot background updates.
 */
export const BotActivityFoldRow = React.memo(function BotActivityFoldRow({
    fold,
}: {
    fold: BotActivityFoldGroup;
}) {
    const { theme } = useUnistyles();
    const navigateToSession = useNavigateToSession();
    const { resolvePrompt } = useEventPresentationResolver();
    const [expanded, setExpanded] = React.useState(false);

    const resolvedItems = React.useMemo(
        () => fold.items.map((entry) => ({ entry, view: resolvePrompt(entry.parsed, entry.quiet) })),
        [fold.items, resolvePrompt],
    );

    const newest = resolvedItems[resolvedItems.length - 1];
    const oldest = resolvedItems[0];

    // Pick up to 3 distinct tones/icons from newest backward, rendered oldest-to-newest.
    const stackedIcons = React.useMemo(() => {
        const seen = new Set<string>();
        const picked: Array<{ key: string; icon: keyof typeof Ionicons.glyphMap; tone: EventTone }> = [];
        for (let i = resolvedItems.length - 1; i >= 0; i--) {
            const v = resolvedItems[i].view;
            const k = `${v.tone}:${v.icon}`;
            if (seen.has(k)) continue;
            seen.add(k);
            picked.push({ key: k, icon: v.icon, tone: v.tone });
            if (picked.length >= 3) break;
        }
        return picked.reverse();
    }, [resolvedItems]);

    const newestSummary = newest
        ? `${newest.view.leadText}${newest.view.highlightText ?? ''}${newest.view.tailText ?? ''}`.trim()
        : '';
    const startTime = oldest ? formatShortTime(oldest.entry.createdAt) : '';
    const endTime = newest ? formatShortTime(newest.entry.createdAt) : '';
    const timeRange = startTime && endTime && startTime !== endTime ? `${startTime}–${endTime}` : endTime;

    return (
        <View style={styles.rowWrap}>
            <Pressable
                style={({ pressed }) => [styles.singleLine, pressed && styles.singleLinePressed]}
                onPress={() => setExpanded((v) => !v)}
            >
                <View style={styles.iconStack}>
                    {stackedIcons.map((item, idx) => {
                        const p = getTonePalette(item.tone, theme.dark);
                        return (
                            <View
                                key={item.key}
                                style={[
                                    styles.iconBadge,
                                    styles.iconStackItem,
                                    idx > 0 && { marginLeft: -5 },
                                    { backgroundColor: p.bg, borderColor: theme.colors.surface },
                                ]}
                            >
                                <Ionicons name={item.icon} size={12} color={p.fg} />
                            </View>
                        );
                    })}
                </View>

                <Text style={styles.lineText} numberOfLines={1}>
                    <Text style={styles.lineHighlight}>{fold.items.length} 条后台动态</Text>
                    {newestSummary ? ` · 最新：${newestSummary}` : ''}
                </Text>

                {timeRange ? (
                    <View style={styles.quietTag}>
                        <Text style={styles.quietTagText}>{timeRange}</Text>
                    </View>
                ) : null}

                <Ionicons
                    name={expanded ? 'chevron-down' : 'chevron-forward'}
                    size={12}
                    color={theme.colors.textSecondary}
                />
            </Pressable>

            {expanded ? (
                <View style={styles.rail}>
                    {resolvedItems.map(({ entry, view }) => {
                        const p = getTonePalette(view.tone, theme.dark);
                        return (
                            <View key={entry.messageId} style={styles.railMemberRow}>
                                <View style={[styles.iconBadge, { backgroundColor: p.bg }]}>
                                    <Ionicons name={view.icon} size={12} color={p.fg} />
                                </View>
                                <Text style={styles.railMemberText} numberOfLines={2}>
                                    {view.leadText}
                                    {view.highlightText ? (
                                        <Text style={styles.lineHighlight}>{view.highlightText}</Text>
                                    ) : null}
                                    {view.tailText ?? ''}
                                </Text>
                                {view.targetSessionId ? (
                                    <Pressable
                                        hitSlop={6}
                                        style={styles.jumpBtn}
                                        onPress={() => navigateToSession(view.targetSessionId!)}
                                    >
                                        <Text style={styles.jumpBtnText}>查看</Text>
                                    </Pressable>
                                ) : null}
                                <Text style={styles.railMemberTime}>{formatShortTime(entry.createdAt)}</Text>
                            </View>
                        );
                    })}
                </View>
            ) : null}
        </View>
    );
});

/**
 * Structured Diff card for `<memory_patch>{...}</memory_patch>` Tidy-up replies with 1-click Undo.
 */
export const BotMemoryPatchCard = React.memo(function BotMemoryPatchCard({
    patch,
    sessionId,
}: {
    patch: ParsedBotMemoryPatch;
    sessionId: string;
}) {
    const { theme } = useUnistyles();
    const bots = useBotStore((s) => s.bots);
    const homeBot = React.useMemo(() => findBotByHomeSessionId(bots, sessionId), [bots, sessionId]);
    const [undoing, setUndoing] = React.useState(false);
    const [undone, setUndone] = React.useState(false);
    const greenPalette = getTonePalette('green', theme.dark);

    const handleUndo = React.useCallback(async () => {
        if (!homeBot || undoing || undone) return;
        setUndoing(true);
        try {
            const res = await undoBotMemoryDoc(homeBot.id);
            if (res.ok) {
                setUndone(true);
            } else {
                Modal.alert('无法撤销', '当前没有可用的上一版本 MEMORY.md 快照。');
            }
        } catch (err) {
            Modal.alert('撤销失败', err instanceof Error ? err.message : String(err));
        } finally {
            setUndoing(false);
        }
    }, [homeBot, undoing, undone]);

    return (
        <View style={styles.patchWrap}>
            <View style={styles.patchHeader}>
                <View style={styles.patchHeaderLeft}>
                    <View style={[styles.iconBadge, { backgroundColor: greenPalette.bg }]}>
                        <Ionicons name="sparkles-outline" size={12} color={greenPalette.fg} />
                    </View>
                    <Text style={styles.patchSummary} numberOfLines={2}>
                        {patch.summary}
                    </Text>
                </View>
                {homeBot ? (
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                        <Pressable
                            onPress={() => useBotStore.getState().openBotPanel(homeBot.id, 'memory', 'history')}
                            style={({ pressed }) => [styles.jumpBtn, pressed && { opacity: 0.7 }]}
                        >
                            <Text style={styles.jumpBtnText}>查看历史</Text>
                        </Pressable>
                        <Pressable
                            disabled={undoing || undone}
                            onPress={handleUndo}
                            style={({ pressed }) => [styles.jumpBtn, pressed && { opacity: 0.7 }]}
                        >
                            <Text style={[styles.jumpBtnText, undone && { color: theme.colors.textSecondary }]}>
                                {undone ? '已撤销' : undoing ? '撤销中…' : '撤销 Undo'}
                            </Text>
                        </Pressable>
                    </View>
                ) : null}
            </View>

            {patch.remove.map((line, i) => (
                <View key={`rem-${i}`} style={[styles.patchDiffLine, styles.patchDiffDel]}>
                    <Text style={[styles.patchDiffText, styles.patchDiffDelText]}>
                        {line.startsWith('-') ? line : `- ${line}`}
                    </Text>
                </View>
            ))}

            {patch.add.map((line, i) => (
                <View key={`add-${i}`} style={[styles.patchDiffLine, styles.patchDiffAdd]}>
                    <Text style={[styles.patchDiffText, styles.patchDiffAddText]}>
                        {line.startsWith('+') ? line : `+ ${line}`}
                    </Text>
                </View>
            ))}
        </View>
    );
});

/**
 * Scheme A header label + left-aligned light-blue container for Bot-delegated commands
 * inside a managed regular session (`sentByName: "bot:<slug>"`).
 */
export const BotDelegatedBubbleFrame = React.memo(function BotDelegatedBubbleFrame({
    botSlug,
    children,
}: {
    botSlug: string;
    children: React.ReactNode;
}) {
    const { theme } = useUnistyles();
    const { resolveBotDisplayName } = useEventPresentationResolver();
    const botName = resolveBotDisplayName(botSlug);
    const accentColor = theme.dark ? '#60A5FA' : '#2563EB';

    return (
        <View style={styles.delegatedWrap}>
            <View style={styles.delegatedLabelRow}>
                <BotHeaderStatusIcon variant="managed" size={14} color={accentColor} />
                <Text style={[styles.delegatedLabelText, { color: accentColor }]}>
                    {botName} · 代发指令
                </Text>
            </View>
            <View style={styles.delegatedBubble}>{children}</View>
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    rowWrap: {
        width: '100%',
        paddingHorizontal: 16,
        paddingVertical: 4,
    },
    singleLine: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingVertical: 5,
        paddingHorizontal: 0,
        borderRadius: 8,
    },
    singleLinePressed: {
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(15, 23, 42, 0.05)',
    },
    iconBadge: {
        width: 20,
        height: 20,
        borderRadius: 6,
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
    },
    iconStack: {
        flexDirection: 'row',
        alignItems: 'center',
        flexShrink: 0,
    },
    iconStackItem: {
        borderWidth: 1.5,
    },
    lineText: {
        flex: 1,
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    lineHighlight: {
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    quietTag: {
        paddingHorizontal: 6,
        paddingVertical: 1.5,
        borderRadius: 99,
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(15, 23, 42, 0.05)',
        flexShrink: 0,
    },
    quietTagText: {
        fontSize: 11,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    jumpBtn: {
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 6,
        flexShrink: 0,
    },
    jumpBtnText: {
        fontSize: 12,
        color: theme.dark ? '#60A5FA' : '#2563EB',
        ...Typography.default('semiBold'),
    },
    rail: {
        marginLeft: 9,
        paddingLeft: 13,
        marginTop: 4,
        marginBottom: 4,
        borderLeftWidth: 1.5,
        borderLeftColor: theme.dark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(15, 23, 42, 0.12)',
        gap: 6,
    },
    detailCard: {
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.04)' : 'rgba(15, 23, 42, 0.035)',
        borderRadius: 8,
        paddingHorizontal: 11,
        paddingVertical: 8,
        gap: 3,
    },
    detailLine: {
        fontSize: 12.5,
        lineHeight: 18,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    detailMeta: {
        fontSize: 11,
        lineHeight: 16,
        color: theme.colors.textSecondary,
        opacity: 0.72,
        marginTop: 2,
        ...Typography.mono(),
    },
    railMemberRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingVertical: 2,
    },
    railMemberText: {
        flex: 1,
        fontSize: 12.5,
        lineHeight: 17,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    railMemberTime: {
        fontSize: 11,
        color: theme.colors.textSecondary,
        opacity: 0.7,
        ...Typography.default(),
    },
    patchWrap: {
        width: '100%',
        marginVertical: 6,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.divider,
        backgroundColor: theme.colors.surface,
        overflow: 'hidden',
    },
    patchHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.04)' : 'rgba(15, 23, 42, 0.03)',
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.divider,
    },
    patchHeaderLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        flex: 1,
        minWidth: 0,
    },
    patchSummary: {
        flex: 1,
        fontSize: 12.5,
        lineHeight: 17,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    patchDiffLine: {
        paddingHorizontal: 10,
        paddingVertical: 5,
    },
    patchDiffDel: {
        backgroundColor: theme.dark ? 'rgba(248, 113, 113, 0.13)' : 'rgba(220, 38, 38, 0.08)',
    },
    patchDiffAdd: {
        backgroundColor: theme.dark ? 'rgba(52, 211, 153, 0.14)' : 'rgba(16, 185, 129, 0.10)',
    },
    patchDiffText: {
        fontSize: 12,
        lineHeight: 17,
        ...Typography.mono(),
    },
    patchDiffDelText: {
        color: theme.dark ? '#F87171' : '#DC2626',
        textDecorationLine: 'line-through',
    },
    patchDiffAddText: {
        color: theme.dark ? '#34D399' : '#059669',
    },
    delegatedWrap: {
        alignSelf: 'flex-start',
        maxWidth: '88%',
        gap: 4,
    },
    delegatedLabelRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        paddingLeft: 2,
    },
    delegatedLabelText: {
        fontSize: 12,
        ...Typography.default('semiBold'),
    },
    delegatedBubble: {
        backgroundColor: theme.dark ? 'rgba(59, 130, 246, 0.14)' : '#EEF4FF',
        borderWidth: 1,
        borderColor: theme.dark ? 'rgba(96, 165, 250, 0.28)' : 'rgba(37, 99, 235, 0.20)',
        borderRadius: 12,
        paddingHorizontal: 12,
        paddingVertical: 6,
    },
}));
