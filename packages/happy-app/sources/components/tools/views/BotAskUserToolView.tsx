import * as React from 'react';
import { View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { ToolSectionView } from '../ToolSectionView';
import { useBotStore } from '@/sync/bots/botStore';
import { extractBotAskInput, type ResolvedBotMcpToolCall } from '../botToolPresentation';

interface BotAskAnswerSnapshot {
    answers: Record<string, string | string[]>;
    note?: string;
}

function findAnswerForItem(
    itemsByBotId: Record<string, Array<{ id: string; status: string; events?: Array<{ kind: string; payload?: any }> }>>,
    itemId: string,
): { status: string | null; answer: BotAskAnswerSnapshot | null } {
    if (!itemId) return { status: null, answer: null };
    for (const botId of Object.keys(itemsByBotId)) {
        const item = itemsByBotId[botId]?.find((it) => it.id === itemId);
        if (!item) continue;
        const events = item.events ?? [];
        for (let i = events.length - 1; i >= 0; i--) {
            const ev = events[i];
            if (ev.kind === 'answer' && ev.payload) {
                const rawAns = ev.payload.answer ?? ev.payload;
                if (rawAns && typeof rawAns === 'object') {
                    return {
                        status: item.status,
                        answer: {
                            answers: (rawAns.answers && typeof rawAns.answers === 'object') ? rawAns.answers : {},
                            note: typeof rawAns.note === 'string' && rawAns.note.trim() ? rawAns.note.trim() : undefined,
                        },
                    };
                }
            }
        }
        return { status: item.status, answer: null };
    }
    return { status: null, answer: null };
}

function isOptionSelected(
    chosen: string | string[] | undefined,
    label: string,
): boolean {
    if (!chosen) return false;
    if (Array.isArray(chosen)) return chosen.includes(label);
    return chosen === label;
}

/**
 * Inline decision-history body rendered inside Happy's native `ToolView` card for `bot_ask_user`.
 * Mirrors `AskUserQuestionView`: stays visible in the main conversation stream as a permanent
 * record of what the Bot asked and which option the owner selected.
 */
export const BotAskUserToolView = React.memo(function BotAskUserToolView({
    resolved,
}: {
    resolved: ResolvedBotMcpToolCall;
}) {
    const { theme } = useUnistyles();
    const itemsByBotId = useBotStore((s) => s.itemsByBotId);
    const ask = React.useMemo(() => extractBotAskInput(resolved), [resolved]);

    const live = React.useMemo(
        () => (ask ? findAnswerForItem(itemsByBotId, ask.itemId) : { status: null, answer: null }),
        [itemsByBotId, ask],
    );

    if (!ask) return null;

    const answered = live.answer !== null;
    const isPending = !answered && live.status === 'needs_you';
    const greenFg = theme.dark ? '#34D399' : '#059669';
    const amberFg = theme.dark ? '#FBBF24' : '#D97706';

    return (
        <ToolSectionView>
            <View style={styles.root}>
                <View style={styles.statusRow}>
                    <View
                        style={[
                            styles.statusPill,
                            answered
                                ? styles.statusPillAnswered
                                : isPending
                                    ? styles.statusPillPending
                                    : styles.statusPillNeutral,
                        ]}
                    >
                        <Ionicons
                            name={answered ? 'checkmark-circle' : isPending ? 'alert-circle' : 'time-outline'}
                            size={13}
                            color={answered ? greenFg : isPending ? amberFg : theme.colors.textSecondary}
                        />
                        <Text
                            style={[
                                styles.statusPillText,
                                { color: answered ? greenFg : isPending ? amberFg : theme.colors.textSecondary },
                            ]}
                        >
                            {answered ? '已拍板' : isPending ? '待你拍板（请在底部面板确认）' : '已发送拍板请求'}
                        </Text>
                    </View>
                </View>

                {ask.questions.map((q, qIdx) => {
                    const chosen = live.answer?.answers[q.id] ?? live.answer?.answers[q.question];
                    const chosenText = Array.isArray(chosen) ? chosen.join('、') : chosen;
                    return (
                        <View key={q.id} style={styles.questionBlock}>
                            <Text style={styles.questionTitle}>
                                {ask.questions.length > 1 ? `${qIdx + 1}. ` : ''}
                                {q.question}
                            </Text>
                            {q.options.length > 0 ? (
                                <View style={styles.optionsWrap}>
                                    {q.options.map((opt, oIdx) => {
                                        const selected = isOptionSelected(chosen, opt.label);
                                        return (
                                            <View
                                                key={`${q.id}-${oIdx}`}
                                                style={[
                                                    styles.optionChip,
                                                    selected && styles.optionChipSelected,
                                                ]}
                                            >
                                                {selected ? (
                                                    <Ionicons name="checkmark" size={12} color={greenFg} />
                                                ) : null}
                                                <Text
                                                    style={[
                                                        styles.optionChipText,
                                                        selected && { color: greenFg, ...Typography.default('semiBold') },
                                                    ]}
                                                >
                                                    {opt.label}
                                                </Text>
                                            </View>
                                        );
                                    })}
                                </View>
                            ) : chosenText ? (
                                <Text style={[styles.freeformAnswer, { color: greenFg }]}>
                                    ✓ {chosenText}
                                </Text>
                            ) : null}
                        </View>
                    );
                })}

                {live.answer?.note ? (
                    <View style={styles.noteBox}>
                        <Text style={styles.noteLabel}>补充说明：</Text>
                        <Text style={styles.noteText}>{live.answer.note}</Text>
                    </View>
                ) : null}
            </View>
        </ToolSectionView>
    );
});

const styles = StyleSheet.create((theme) => ({
    root: {
        gap: 10,
    },
    statusRow: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    statusPill: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 99,
    },
    statusPillAnswered: {
        backgroundColor: theme.dark ? 'rgba(52, 211, 153, 0.14)' : 'rgba(16, 185, 129, 0.11)',
    },
    statusPillPending: {
        backgroundColor: theme.dark ? 'rgba(251, 191, 36, 0.15)' : 'rgba(245, 158, 11, 0.12)',
    },
    statusPillNeutral: {
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(15, 23, 42, 0.05)',
    },
    statusPillText: {
        fontSize: 12,
        ...Typography.default('semiBold'),
    },
    questionBlock: {
        gap: 6,
    },
    questionTitle: {
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    optionsWrap: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 6,
    },
    optionChip: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        paddingHorizontal: 9,
        paddingVertical: 4,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.divider,
        backgroundColor: theme.colors.surface,
    },
    optionChipSelected: {
        borderColor: theme.dark ? 'rgba(52, 211, 153, 0.45)' : 'rgba(5, 150, 105, 0.38)',
        backgroundColor: theme.dark ? 'rgba(52, 211, 153, 0.14)' : 'rgba(16, 185, 129, 0.10)',
    },
    optionChipText: {
        fontSize: 12.5,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    freeformAnswer: {
        fontSize: 13,
        ...Typography.default('semiBold'),
    },
    noteBox: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 4,
        paddingHorizontal: 9,
        paddingVertical: 6,
        borderRadius: 8,
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(15, 23, 42, 0.04)',
    },
    noteLabel: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default('semiBold'),
    },
    noteText: {
        fontSize: 12,
        color: theme.colors.text,
        ...Typography.default(),
    },
}));
