import React from 'react';
import {
    Keyboard,
    Pressable,
    ScrollView,
    TextInput,
    useWindowDimensions,
    View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import type { BotItemAnswerEntry } from 'happy-wire';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { layout } from '@/components/layout';
import { hapticsLight } from '@/components/haptics';
import { Modal } from '@/modal';
import type { PendingBotAsk } from '@/sync/bots/botStore';
import { submitBotAskAnswers } from '@/sync/bots/botOps';

const styles = StyleSheet.create((theme) => ({
    hiddenComposer: {
        opacity: 0,
    },
    pillRow: {
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: '100%',
        alignItems: 'center',
        paddingBottom: 8,
    },
    pill: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        paddingHorizontal: 12,
        height: 32,
        borderRadius: 16,
        backgroundColor: theme.colors.surface,
        borderWidth: 1,
        borderColor: theme.colors.divider,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.12,
        shadowRadius: 6,
        elevation: 3,
    },
    pillText: {
        fontSize: 12.5,
        color: theme.colors.text,
        maxWidth: 260,
        ...Typography.default('medium'),
    },
    overlay: {
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 0,
        alignItems: 'center',
    },
    overlayInner: {
        width: '100%',
        maxWidth: layout.maxWidth,
    },
    card: {
        borderRadius: 18,
        backgroundColor: theme.colors.surface,
        borderWidth: 1,
        borderColor: theme.colors.divider,
        padding: 14,
        gap: 10,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 4 },
        shadowOpacity: 0.14,
        shadowRadius: 12,
        elevation: 6,
    },
    headerRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    headerLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        flex: 1,
        minWidth: 0,
    },
    stepBadge: {
        paddingHorizontal: 7,
        height: 20,
        borderRadius: 10,
        backgroundColor: theme.dark ? 'rgba(245, 158, 11, 0.20)' : 'rgba(245, 158, 11, 0.14)',
        alignItems: 'center',
        justifyContent: 'center',
    },
    stepText: {
        fontSize: 11,
        color: theme.dark ? '#FBBF24' : '#B45309',
        ...Typography.default('semiBold'),
    },
    summaryText: {
        fontSize: 12.5,
        color: theme.colors.textSecondary,
        flex: 1,
        ...Typography.default(),
    },
    collapseBtn: {
        width: 28,
        height: 28,
        borderRadius: 14,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.colors.input.background,
    },
    questionText: {
        fontSize: 14.5,
        color: theme.colors.text,
        lineHeight: 20,
        ...Typography.default('semiBold'),
    },
    optionsList: {
        maxHeight: 220,
    },
    optionRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        paddingHorizontal: 11,
        paddingVertical: 9,
        borderRadius: 10,
        backgroundColor: theme.colors.input.background,
        borderWidth: 1,
        borderColor: 'transparent',
        marginBottom: 6,
    },
    optionRowSelected: {
        backgroundColor: theme.dark ? 'rgba(59, 130, 246, 0.20)' : 'rgba(37, 99, 235, 0.09)',
        borderColor: theme.dark ? 'rgba(96, 165, 250, 0.5)' : 'rgba(37, 99, 235, 0.4)',
    },
    numBadge: {
        width: 20,
        height: 20,
        borderRadius: 6,
        backgroundColor: theme.colors.surface,
        alignItems: 'center',
        justifyContent: 'center',
    },
    numText: {
        fontSize: 11,
        color: theme.colors.textSecondary,
        ...Typography.default('semiBold'),
    },
    optionLabel: {
        fontSize: 13.5,
        color: theme.colors.text,
        ...Typography.default('medium'),
    },
    optionDetail: {
        fontSize: 11.5,
        color: theme.colors.textSecondary,
        marginTop: 1,
        ...Typography.default(),
    },
    recTag: {
        paddingHorizontal: 6,
        height: 18,
        borderRadius: 9,
        backgroundColor: theme.dark ? 'rgba(34, 197, 94, 0.20)' : 'rgba(22, 163, 74, 0.12)',
        alignItems: 'center',
        justifyContent: 'center',
    },
    recText: {
        fontSize: 10.5,
        color: theme.dark ? '#4ADE80' : '#15803D',
        ...Typography.default('semiBold'),
    },
    customInput: {
        height: 36,
        borderRadius: 9,
        paddingHorizontal: 10,
        backgroundColor: theme.colors.input.background,
        color: theme.colors.text,
        fontSize: 13,
        ...Typography.default(),
    },
    footerRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        paddingTop: 2,
    },
    ghostBtn: {
        paddingHorizontal: 10,
        height: 32,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
    },
    ghostText: {
        fontSize: 12.5,
        color: theme.colors.textSecondary,
        ...Typography.default('medium'),
    },
    submitBtn: {
        paddingHorizontal: 14,
        height: 34,
        borderRadius: 9,
        backgroundColor: theme.colors.textLink,
        alignItems: 'center',
        justifyContent: 'center',
    },
    submitText: {
        fontSize: 13,
        color: '#FFFFFF',
        ...Typography.default('semiBold'),
    },
}));

/**
 * Overlay decision card mirroring `AskUserQuestionDock` 1:1:
 * sits directly over `<AgentInput />` with pixel-aligned bottom edge (safe-area handled outside),
 * supports 1..5 questions, multi-select, recommended tags, custom input, skip, and `⌄` pill collapse.
 */
export const BotAskCardDock = React.memo(({
    pendingAsk,
    children,
}: {
    pendingAsk: PendingBotAsk | null;
    children: React.ReactNode;
}) => {
    const { theme } = useUnistyles();
    const { width: screenWidth } = useWindowDimensions();

    const askKey = pendingAsk ? `${pendingAsk.item.id}:${pendingAsk.askEventId}` : null;
    const [collapsedKey, setCollapsedKey] = React.useState<string | null>(null);
    const [submittingKey, setSubmittingKey] = React.useState<string | null>(null);
    const [step, setStep] = React.useState(0);
    const [selectedByQ, setSelectedByQ] = React.useState<Record<string, string[]>>({});
    const [customByQ, setCustomByQ] = React.useState<Record<string, string>>({});
    const [skippedByQ, setSkippedByQ] = React.useState<Record<string, boolean>>({});

    React.useEffect(() => {
        if (!askKey) return;
        Keyboard.dismiss();
        setStep(0);
        setSelectedByQ({});
        setCustomByQ({});
        setSkippedByQ({});
    }, [askKey]);

    const active = Boolean(pendingAsk && askKey && submittingKey !== askKey);
    const collapsed = active && collapsedKey === askKey;
    const expanded = active && !collapsed;

    const questions = pendingAsk?.ask.questions ?? [];
    const currentQ = questions[Math.min(step, Math.max(0, questions.length - 1))];
    const sidePadding = screenWidth > 700 ? 16 : 8;

    const toggleOption = (questionId: string, optionId: string, multiSelect: boolean) => {
        hapticsLight();
        setSkippedByQ((prev) => ({ ...prev, [questionId]: false }));
        setSelectedByQ((prev) => {
            const cur = prev[questionId] ?? [];
            if (multiSelect) {
                return {
                    ...prev,
                    [questionId]: cur.includes(optionId)
                        ? cur.filter((id) => id !== optionId)
                        : [...cur, optionId],
                };
            }
            return { ...prev, [questionId]: [optionId] };
        });
    };

    const handleSubmit = async () => {
        if (!pendingAsk || !askKey) return;
        const answers: BotItemAnswerEntry[] = questions.map((q) => {
            const selectedOptionIds = selectedByQ[q.id] ?? [];
            const customText = customByQ[q.id]?.trim();
            const skipped = skippedByQ[q.id] || (selectedOptionIds.length === 0 && !customText);
            return {
                questionId: q.id,
                selectedOptionIds,
                ...(customText ? { customText } : {}),
                ...(skipped ? { skipped: true } : {}),
            };
        });

        setSubmittingKey(askKey);
        try {
            await submitBotAskAnswers(pendingAsk.bot.id, pendingAsk.item.id, {
                askEventId: pendingAsk.askEventId,
                answers,
            });
        } catch (error) {
            setSubmittingKey(null);
            Modal.alert('提交失败', error instanceof Error ? error.message : String(error));
        }
    };

    return (
        <View>
            <View
                style={expanded ? styles.hiddenComposer : undefined}
                pointerEvents={expanded ? 'none' : 'auto'}
            >
                {children}
            </View>

            {collapsed && pendingAsk && (
                <View style={[styles.pillRow, { paddingHorizontal: sidePadding }]} pointerEvents="box-none">
                    <Pressable
                        style={styles.pill}
                        onPress={() => {
                            hapticsLight();
                            setCollapsedKey(null);
                        }}
                    >
                        <Ionicons name="sparkles" size={14} color="#F59E0B" />
                        <Text style={styles.pillText} numberOfLines={1}>
                            {pendingAsk.bot.config.name} 等待拍板：{questions[0]?.question}
                        </Text>
                        <Ionicons name="chevron-up" size={14} color={theme.colors.textSecondary} />
                    </Pressable>
                </View>
            )}

            {expanded && pendingAsk && currentQ && (
                <View style={[styles.overlay, { paddingHorizontal: sidePadding }]} pointerEvents="box-none">
                    <View style={styles.overlayInner}>
                        <View style={styles.card}>
                            <View style={styles.headerRow}>
                                <View style={styles.headerLeft}>
                                    <View style={styles.stepBadge}>
                                        <Text style={styles.stepText}>
                                            {pendingAsk.bot.config.name} · {step + 1}/{questions.length}
                                        </Text>
                                    </View>
                                    {pendingAsk.ask.summary ? (
                                        <Text style={styles.summaryText} numberOfLines={1}>
                                            {pendingAsk.ask.summary}
                                        </Text>
                                    ) : null}
                                </View>
                                <Pressable
                                    style={styles.collapseBtn}
                                    onPress={() => {
                                        hapticsLight();
                                        setCollapsedKey(askKey);
                                    }}
                                    accessibilityRole="button"
                                    accessibilityLabel="收起拍板卡"
                                >
                                    <Ionicons name="chevron-down" size={16} color={theme.colors.textSecondary} />
                                </Pressable>
                            </View>

                            <Text style={styles.questionText}>{currentQ.question}</Text>

                            <ScrollView style={styles.optionsList}>
                                {currentQ.options.map((opt, idx) => {
                                    const selected = (selectedByQ[currentQ.id] ?? []).includes(opt.id);
                                    return (
                                        <Pressable
                                            key={opt.id}
                                            style={[styles.optionRow, selected && styles.optionRowSelected]}
                                            onPress={() => toggleOption(currentQ.id, opt.id, currentQ.multiSelect)}
                                        >
                                            <View style={styles.numBadge}>
                                                {currentQ.multiSelect ? (
                                                    <Ionicons
                                                        name={selected ? 'checkbox' : 'square-outline'}
                                                        size={14}
                                                        color={selected ? theme.colors.textLink : theme.colors.textSecondary}
                                                    />
                                                ) : (
                                                    <Text style={styles.numText}>{idx + 1}</Text>
                                                )}
                                            </View>
                                            <View style={{ flex: 1 }}>
                                                <Text style={styles.optionLabel}>{opt.label}</Text>
                                                {opt.detail ? (
                                                    <Text style={styles.optionDetail}>{opt.detail}</Text>
                                                ) : null}
                                            </View>
                                            {opt.recommended && (
                                                <View style={styles.recTag}>
                                                    <Text style={styles.recText}>推荐</Text>
                                                </View>
                                            )}
                                        </Pressable>
                                    );
                                })}
                            </ScrollView>

                            {currentQ.allowCustom && (
                                <TextInput
                                    style={styles.customInput}
                                    value={customByQ[currentQ.id] ?? ''}
                                    onChangeText={(text) =>
                                        setCustomByQ((prev) => ({ ...prev, [currentQ.id]: text }))
                                    }
                                    placeholder="或者补充你的自定义指令…"
                                    placeholderTextColor={theme.colors.textSecondary}
                                />
                            )}

                            <View style={styles.footerRow}>
                                <View style={{ flexDirection: 'row', gap: 4 }}>
                                    {step > 0 && (
                                        <Pressable
                                            style={styles.ghostBtn}
                                            onPress={() => setStep((s) => Math.max(0, s - 1))}
                                        >
                                            <Text style={styles.ghostText}>上一题</Text>
                                        </Pressable>
                                    )}
                                    <Pressable
                                        style={styles.ghostBtn}
                                        onPress={() => {
                                            setSkippedByQ((prev) => ({ ...prev, [currentQ.id]: true }));
                                            if (step < questions.length - 1) {
                                                setStep((s) => s + 1);
                                            } else {
                                                void handleSubmit();
                                            }
                                        }}
                                    >
                                        <Text style={styles.ghostText}>跳过</Text>
                                    </Pressable>
                                </View>

                                {step < questions.length - 1 ? (
                                    <Pressable
                                        style={styles.submitBtn}
                                        onPress={() => setStep((s) => s + 1)}
                                    >
                                        <Text style={styles.submitText}>下一题</Text>
                                    </Pressable>
                                ) : (
                                    <Pressable style={styles.submitBtn} onPress={() => void handleSubmit()}>
                                        <Text style={styles.submitText}>确认提交</Text>
                                    </Pressable>
                                )}
                            </View>
                        </View>
                    </View>
                </View>
            )}
        </View>
    );
});
