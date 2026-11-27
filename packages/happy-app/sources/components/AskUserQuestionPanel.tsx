import * as React from 'react';
import { Keyboard, Pressable, ScrollView, Text, useWindowDimensions, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Ionicons } from '@expo/vector-icons';
import Feather from '@expo/vector-icons/Feather';
import { layout } from '@/components/layout';
import { Typography } from '@/constants/Typography';
import { hapticsLight } from '@/components/haptics';
import { Modal } from '@/modal';
import { t } from '@/text';
import { sessionAllow, sessionDeny } from '@/sync/ops';
import { storage } from '@/sync/storage';
import type { ToolCall } from '@/sync/typesMessage';
import { askUserQuestionDraftKey } from '@/sync/askUserQuestionDraft';
import { useAskUserQuestionDraft } from '@/hooks/useAskUserQuestionDraft';
import { useAskUserQuestionHotkeys, type AskUserQuestionHotkeyHandlers } from '@/hooks/useAskUserQuestionHotkeys';
import { Tooltip } from '@/components/Tooltip';
import { AskUserQuestionAnswerInput, type AnswerInputHandle } from '@/components/AskUserQuestionAnswerInput';
import {
    answerFor,
    buildAnswers,
    firstUnanswered,
    hasFreeText,
    otherIndexOf,
    parseAskQuestions,
    splitRecommended,
    type AskQuestion,
} from '@/sync/askUserQuestionAnswers';

/**
 * Docks the pending `AskUserQuestion` over the composer: the panel grows up from the composer's
 * bottom edge and covers it, while the composer stays laid out underneath (invisible, untouchable)
 * so neither the composer slot nor the list's bottom inset changes size and nothing on the screen
 * jumps. The chat row of the call only shows the outcome (see AskUserQuestionView).
 *
 * The panel collapses into a pill above the composer, to read the conversation or type a message
 * instead. Submitting or skipping hides the panel at once; a failed request brings it back with
 * the answers still ticked (they live in the question's draft).
 */
export const AskUserQuestionDock = React.memo((props: {
    sessionId: string;
    tool: ToolCall | null;
    children: React.ReactNode;
}) => {
    const { sessionId, tool, children } = props;
    const toolKey = askUserQuestionDraftKey(tool);
    const [collapsedKey, setCollapsedKey] = React.useState<string | null>(null);
    const [inFlightKey, setInFlightKey] = React.useState<string | null>(null);
    const { width: screenWidth } = useWindowDimensions();
    const { theme } = useUnistyles();

    const active = !!tool && !!toolKey && inFlightKey !== toolKey && !!children;
    const collapsed = active && collapsedKey === toolKey;
    const expanded = active && !collapsed;

    // A question arriving while the composer has the keyboard up would leave the user typing into
    // a field they can no longer see.
    React.useEffect(() => {
        if (toolKey) Keyboard.dismiss();
    }, [toolKey]);

    const respond = React.useCallback(async (key: string, request: () => Promise<void>) => {
        setInFlightKey(key);
        try {
            await request();
            storage.getState().setAskUserQuestionDraft(sessionId, key, null);
        } catch (error) {
            console.error('Failed to answer question:', error);
            setInFlightKey((current) => (current === key ? null : current));
            Modal.alert(t('common.error'), t('status.operationFailed'));
        }
    }, [sessionId]);

    const handleSubmit = React.useCallback((answers: Record<string, string>) => {
        const permissionId = tool?.permission?.id;
        if (!toolKey || !permissionId) return;
        respond(toolKey, () => sessionAllow(sessionId, permissionId, undefined, undefined, undefined, answers));
    }, [respond, sessionId, tool?.permission?.id, toolKey]);

    // Declines the whole call: the agent hears the user doesn't want to answer and waits for them.
    const handleDismiss = React.useCallback(() => {
        const permissionId = tool?.permission?.id;
        if (!toolKey || !permissionId) return;
        respond(toolKey, () => sessionDeny(sessionId, permissionId));
    }, [respond, sessionId, tool?.permission?.id, toolKey]);

    const sidePadding = (screenWidth > 700 ? 16 : 8) + 8;
    const firstHeader = React.useMemo(() => {
        const first = parseAskQuestions(tool?.input)[0];
        return first ? (first.header || first.question) : '';
    }, [tool?.input]);

    return (
        <View>
            <View
                style={expanded ? styles.hiddenComposer : undefined}
                pointerEvents={expanded ? 'none' : 'auto'}
                accessibilityElementsHidden={expanded}
                importantForAccessibility={expanded ? 'no-hide-descendants' : 'auto'}
            >
                {children}
            </View>
            {collapsed && (
                <View style={[styles.pillRow, { paddingHorizontal: sidePadding }]} pointerEvents="box-none">
                    <Pressable
                        style={({ pressed }) => [styles.pill, pressed && styles.pressed]}
                        onPress={() => { hapticsLight(); setCollapsedKey(null); }}
                        accessibilityRole="button"
                    >
                        <Ionicons name="help-circle-outline" size={16} color={theme.colors.textSecondary} />
                        <Text style={styles.pillText} numberOfLines={1}>
                            {t('tools.askUserQuestion.pending', { question: firstHeader })}
                        </Text>
                        <Ionicons name="chevron-up" size={14} color={theme.colors.textSecondary} />
                    </Pressable>
                </View>
            )}
            {expanded && tool && toolKey && (
                <View style={[styles.overlay, { paddingHorizontal: sidePadding - 8 }]} pointerEvents="box-none">
                    <View style={styles.overlayInner}>
                        <AskUserQuestionPanel
                            key={toolKey}
                            sessionId={sessionId}
                            tool={tool}
                            onCollapse={() => setCollapsedKey(toolKey)}
                            onSubmit={handleSubmit}
                            onDismiss={handleDismiss}
                        />
                    </View>
                </View>
            )}
        </View>
    );
});

const AskUserQuestionPanel = React.memo((props: {
    sessionId: string;
    tool: ToolCall;
    onCollapse: () => void;
    onSubmit: (answers: Record<string, string>) => void;
    onDismiss: () => void;
}) => {
    const { sessionId, tool, onCollapse, onSubmit, onDismiss } = props;
    const { theme } = useUnistyles();
    const { height: screenHeight } = useWindowDimensions();
    const questions = React.useMemo(() => parseAskQuestions(tool.input), [tool.input]);
    // The answers in progress are the question's draft, so collapsing the panel, leaving the
    // session or restarting the app keeps what was ticked and typed.
    const { selections, otherTexts, toggleOption, setOtherText } = useAskUserQuestionDraft(sessionId, askUserQuestionDraftKey(tool));
    const [index, setIndex] = React.useState(0);
    // Questions passed over with "Skip": they go out without an answer unless answered later.
    const [skipped, setSkipped] = React.useState<ReadonlySet<number>>(() => new Set());
    const [otherFocused, setOtherFocused] = React.useState(false);
    // The arrow-key cursor (web): a row of the question it was set on, the free-text row being
    // the one past the options. Only the keyboard sets it, so clicking leaves no ring behind.
    const [cursor, setCursor] = React.useState<{ question: number; row: number } | null>(null);
    const hotkeys = React.useRef<AskUserQuestionHotkeyHandlers | null>(null);
    const answerInputRef = React.useRef<AnswerInputHandle>(null);
    useAskUserQuestionHotkeys(hotkeys);
    const advanceTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    React.useEffect(() => () => {
        if (advanceTimer.current) clearTimeout(advanceTimer.current);
    }, []);

    if (questions.length === 0) return null;
    const current = Math.min(index, questions.length - 1);
    const question = questions[current];
    const isLast = current === questions.length - 1;
    const selected = selections.get(current);
    const otherIndex = otherIndexOf(question);
    const otherText = otherTexts.get(current) ?? '';
    const isOtherSelected = !!selected?.has(otherIndex);
    // The typed answer counts as picked: ticked "Other", or the only answer a free-form question has.
    const otherPicked = question.options.length === 0 ? otherText.trim().length > 0 : isOtherSelected;
    const currentAnswered = answerFor(question, selected, otherText) !== null;
    const freeText = hasFreeText(question);
    const rowCount = question.options.length + (freeText ? 1 : 0);
    const activeRow = cursor?.question === current ? cursor.row : null;

    const goTo = (next: number) => {
        if (advanceTimer.current) {
            clearTimeout(advanceTimer.current);
            advanceTimer.current = null;
        }
        setIndex(Math.max(0, Math.min(questions.length - 1, next)));
    };

    const handleOption = (optionIndex: number, fromKeyboard = false) => {
        hapticsLight();
        if (!fromKeyboard) setCursor(null);
        // Picking a listed answer over a typed one leaves the text field: its highlight goes with it.
        if (!question.multiSelect && optionIndex !== otherIndex) {
            answerInputRef.current?.blur();
            setOtherFocused(false);
        }
        toggleOption(current, optionIndex, question.multiSelect);
        // A single choice is the whole answer: move on to the next question by itself.
        if (!question.multiSelect && !isLast) {
            if (advanceTimer.current) clearTimeout(advanceTimer.current);
            advanceTimer.current = setTimeout(() => {
                advanceTimer.current = null;
                setIndex(current + 1);
            }, 180);
        }
    };

    // The free-text row is an answer of its own: typing into it picks it, and in a multi-select
    // emptying it unpicks it again.
    const handleOtherText = (text: string) => {
        setOtherText(current, text);
        if (question.options.length === 0) return;
        const hasText = text.trim().length > 0;
        if (hasText && !isOtherSelected) toggleOption(current, otherIndex, question.multiSelect);
        else if (!hasText && isOtherSelected && question.multiSelect) toggleOption(current, otherIndex, true);
    };

    // Entering the row picks it: always in a single choice, and in a multi-select when it
    // already holds an answer (an empty one is picked by the first keystroke).
    const handleOtherFocus = () => {
        setOtherFocused(true);
        if (question.options.length === 0 || isOtherSelected) return;
        if (!question.multiSelect || otherText.trim().length > 0) {
            toggleOption(current, otherIndex, question.multiSelect);
        }
    };

    // The free-text row's icon / checkbox leads into its field; a ticked checkbox unticks instead.
    const handleOtherMarker = () => {
        if (question.multiSelect && question.options.length > 0 && isOtherSelected) {
            handleOption(otherIndex);
            return;
        }
        answerInputRef.current?.focus();
    };

    // Moving only points at a row; Space then picks it (or enters the free-text field), so passing
    // over the free-text row doesn't swap a single choice for the typed answer.
    const moveCursor = (row: number) => {
        setCursor({ question: current, row });
        answerInputRef.current?.blur();
    };

    // The first press starts from the picked row (or the top / bottom); the cursor wraps around.
    const handleMove = (delta: -1 | 1) => {
        if (rowCount === 0) return;
        if (activeRow === null) {
            const firstPicked = selected && selected.size > 0 ? Math.min(...selected) : null;
            moveCursor(firstPicked ?? (delta > 0 ? 0 : rowCount - 1));
            return;
        }
        moveCursor((activeRow + delta + rowCount) % rowCount);
    };

    const handleActivate = () => {
        if (activeRow === null) return false;
        if (freeText && activeRow === otherIndex) answerInputRef.current?.focus();
        else handleOption(activeRow, true);
        return true;
    };

    const handleDigit = (optionIndex: number) => {
        setCursor({ question: current, row: optionIndex });
        handleOption(optionIndex, true);
    };

    // Sends what there is once every question is answered or skipped; otherwise goes to the first
    // one still open. Nothing answered at all is the same as giving up on the call.
    const finish = (skippedNow: ReadonlySet<number>) => {
        const answers = buildAnswers(questions, selections, otherTexts, skippedNow);
        if (!answers) {
            goTo(firstUnanswered(questions, selections, otherTexts, skippedNow));
            return;
        }
        Keyboard.dismiss();
        if (Object.keys(answers).length === 0) onDismiss();
        else onSubmit(answers);
    };

    const handlePrimary = () => {
        if (!currentAnswered) return;
        if (!isLast) {
            goTo(current + 1);
            return;
        }
        finish(skipped);
    };

    hotkeys.current = {
        optionCount: question.options.length,
        onOption: handleDigit,
        onPrimary: handlePrimary,
        onMove: handleMove,
        onPage: (delta) => goTo(current + delta),
        onActivate: handleActivate,
    };

    const handleSkip = () => {
        const next = new Set(skipped);
        next.add(current);
        setSkipped(next);
        if (!isLast) goTo(current + 1);
        else finish(next);
    };

    return (
        <View style={styles.card}>
            <View style={styles.headerRow}>
                <View style={styles.headerText}>
                    {!!question.header && <Text style={styles.headerLabel} numberOfLines={1}>{question.header}</Text>}
                    <Text style={styles.questionText}>{question.question}</Text>
                </View>
                <Tooltip label={t('tools.askUserQuestion.collapse')}>
                    {(tooltip) => (
                        <Pressable {...tooltip} onPress={onCollapse} hitSlop={8} style={({ pressed }) => [styles.iconButton, pressed && styles.pressed]} accessibilityRole="button" accessibilityLabel={t('tools.askUserQuestion.collapse')}>
                            <Ionicons name="chevron-down" size={18} color={theme.colors.textSecondary} />
                        </Pressable>
                    )}
                </Tooltip>
                <Tooltip label={t('tools.askUserQuestion.dismiss')}>
                    {(tooltip) => (
                        <Pressable {...tooltip} onPress={onDismiss} hitSlop={8} style={({ pressed }) => [styles.iconButton, pressed && styles.pressed]} accessibilityRole="button" accessibilityLabel={t('tools.askUserQuestion.dismiss')}>
                            <Ionicons name="close" size={18} color={theme.colors.textSecondary} />
                        </Pressable>
                    )}
                </Tooltip>
            </View>

            <ScrollView
                style={{ maxHeight: Math.max(180, screenHeight * 0.45) }}
                contentContainerStyle={styles.options}
                keyboardShouldPersistTaps="handled"
                alwaysBounceVertical={false}
            >
                {question.options.map((option, optionIndex) => {
                    const isSelected = !!selected?.has(optionIndex);
                    const { label, recommended } = splitRecommended(option.label);
                    return (
                        <View key={optionIndex}>
                            <Pressable
                                style={({ pressed }) => [styles.option, isSelected && styles.optionSelected, activeRow === optionIndex && styles.optionActive, pressed && styles.optionPressed]}
                                onPress={() => handleOption(optionIndex)}
                                accessibilityRole={question.multiSelect ? 'checkbox' : 'radio'}
                                accessibilityState={{ checked: isSelected }}
                            >
                                <OptionMarker multiSelect={question.multiSelect} selected={isSelected} number={optionIndex + 1} />
                                <Text style={styles.optionText}>
                                    <Text style={styles.optionLabel}>{label}</Text>
                                    {recommended && <Text style={styles.recommended}>{`  ${t('tools.askUserQuestion.recommended')}`}</Text>}
                                    {!!option.description && <Text style={styles.optionDescription}>{`  ${option.description}`}</Text>}
                                </Text>
                            </Pressable>
                            {isSelected && !!option.markdown && (
                                <View style={styles.markdownPreview}>
                                    <Text style={styles.markdownPreviewText}>{option.markdown}</Text>
                                </View>
                            )}
                        </View>
                    );
                })}
                {freeText && (
                    // A single choice highlights only what is picked; a multi-select also lights the
                    // row while it is being typed into, since focusing it picks nothing there.
                    <View style={[styles.option, (otherPicked || (question.multiSelect && otherFocused)) && styles.optionSelected, activeRow === otherIndex && styles.optionActive]}>
                        {question.multiSelect && question.options.length > 0 ? (
                            <Pressable onPress={handleOtherMarker} hitSlop={8} accessibilityRole="checkbox" accessibilityState={{ checked: isOtherSelected }}>
                                <OptionMarker multiSelect selected={isOtherSelected} number={0} />
                            </Pressable>
                        ) : (
                            <Pressable onPress={handleOtherMarker} hitSlop={8} style={[styles.badge, otherPicked && styles.badgeSelected]} accessible={false}>
                                <Feather name="edit-3" size={11} color={otherPicked ? theme.colors.surface : theme.colors.textSecondary} />
                            </Pressable>
                        )}
                        <AskUserQuestionAnswerInput
                            key={current}
                            ref={answerInputRef}
                            defaultValue={otherText}
                            onChangeText={handleOtherText}
                            onFocus={handleOtherFocus}
                            onBlur={() => setOtherFocused(false)}
                            placeholder={t('tools.askUserQuestion.answerPlaceholder')}
                            secure={question.isSecret}
                            onSubmit={handlePrimary}
                            onExitUp={question.options.length > 0 ? () => moveCursor(otherIndex - 1) : undefined}
                        />
                    </View>
                )}
            </ScrollView>

            <View style={styles.footer}>
                {questions.length > 1 ? (
                    <View style={styles.pager}>
                        <Pressable onPress={() => goTo(current - 1)} disabled={current === 0} hitSlop={6} style={({ pressed, hovered }: any) => [styles.pagerButton, hovered && current > 0 && styles.pagerButtonHovered, current === 0 && styles.pagerButtonDisabled, pressed && styles.pressed]} accessibilityRole="button">
                            <Ionicons name="chevron-back" size={15} color={theme.colors.text} />
                        </Pressable>
                        <View style={styles.pagerCount}>
                            <Text style={styles.pagerCurrent}>{current + 1}</Text>
                            <View style={styles.pagerSlash} />
                            <Text style={styles.pagerTotal}>{questions.length}</Text>
                        </View>
                        <Pressable onPress={() => goTo(current + 1)} disabled={isLast} hitSlop={6} style={({ pressed, hovered }: any) => [styles.pagerButton, hovered && !isLast && styles.pagerButtonHovered, isLast && styles.pagerButtonDisabled, pressed && styles.pressed]} accessibilityRole="button">
                            <Ionicons name="chevron-forward" size={15} color={theme.colors.text} />
                        </Pressable>
                    </View>
                ) : <View />}
                <View style={styles.actions}>
                    <Pressable onPress={handleSkip} style={({ pressed }) => [styles.secondaryButton, pressed && styles.pressed]} accessibilityRole="button">
                        <Text style={styles.secondaryButtonText}>{t('tools.askUserQuestion.skip')}</Text>
                    </Pressable>
                    <Pressable
                        onPress={handlePrimary}
                        disabled={!currentAnswered}
                        style={({ pressed }) => [styles.primaryButton, !currentAnswered && styles.primaryButtonDisabled, pressed && styles.pressed]}
                        accessibilityRole="button"
                    >
                        <Text style={styles.primaryButtonText}>
                            {isLast ? t('tools.askUserQuestion.submitShort') : t('tools.askUserQuestion.next')}
                        </Text>
                    </Pressable>
                </View>
            </View>
        </View>
    );
});

function OptionMarker(props: { multiSelect: boolean; selected: boolean; number: number }) {
    const { theme } = useUnistyles();
    if (props.multiSelect) {
        return (
            <View style={[styles.checkbox, props.selected && styles.checkboxSelected]}>
                {props.selected && <Ionicons name="checkmark" size={13} color={theme.colors.surface} />}
            </View>
        );
    }
    return (
        <View style={[styles.badge, props.selected && styles.badgeSelected]}>
            <Text style={[styles.badgeText, props.selected && styles.badgeTextSelected]}>{props.number}</Text>
        </View>
    );
}

const styles = StyleSheet.create((theme) => ({
    hiddenComposer: {
        opacity: 0,
    },
    overlay: {
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 0,
        paddingBottom: 8,
        alignItems: 'center',
    },
    overlayInner: {
        width: '100%',
        maxWidth: layout.maxWidth,
        paddingHorizontal: 8,
    },
    card: {
        backgroundColor: theme.colors.input.background,
        borderRadius: 16,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        paddingTop: 14,
        paddingBottom: 12,
        paddingHorizontal: 12,
        gap: 10,
        shadowColor: '#000',
        shadowOpacity: 0.18,
        shadowRadius: 16,
        shadowOffset: { width: 0, height: 4 },
        elevation: 8,
    },
    headerRow: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 4,
        paddingHorizontal: 4,
    },
    headerText: {
        flex: 1,
        gap: 4,
    },
    headerLabel: {
        fontSize: 12,
        color: theme.colors.textSecondary,
    },
    questionText: {
        fontSize: 16,
        fontWeight: '600',
        lineHeight: 22,
        color: theme.colors.text,
    },
    iconButton: {
        width: 28,
        height: 28,
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 14,
    },
    pressed: {
        opacity: 0.6,
    },
    options: {
        gap: 4,
    },
    // Top-aligned so a wrapping label keeps its number or checkbox beside the first line; the
    // markers are offset to sit centred on that line (20pt line height, 2pt above the badge).
    // 1 + 11 + 20 + 11 + 1 = 44: a one-line row is exactly the minimum height, so its first line
    // sits in the middle of the border instead of 4pt above it.
    option: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 10,
        paddingHorizontal: 8,
        paddingVertical: 11,
        minHeight: 44,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: 'transparent',
    },
    optionSelected: {
        backgroundColor: theme.colors.surfaceHighest,
        borderColor: theme.colors.divider,
    },
    // The arrow-key cursor (web only, see useAskUserQuestionHotkeys).
    optionActive: {
        borderColor: theme.colors.textSecondary,
    },
    optionPressed: {
        backgroundColor: theme.colors.surfaceHigh,
    },
    optionText: {
        flex: 1,
        lineHeight: 20,
        // react-native-web makes pressables unselectable; keep the option text copyable there.
        _web: {
            userSelect: 'text',
            WebkitUserSelect: 'text',
        },
    },
    optionLabel: {
        fontSize: 14,
        fontWeight: '600',
        color: theme.colors.text,
    },
    recommended: {
        fontSize: 12,
        fontWeight: '600',
        color: theme.colors.radio.active,
    },
    optionDescription: {
        fontSize: 13,
        color: theme.colors.textSecondary,
    },
    badge: {
        width: 22,
        height: 22,
        marginTop: -1,
        borderRadius: 6,
        backgroundColor: theme.colors.surfaceHighest,
        alignItems: 'center',
        justifyContent: 'center',
    },
    badgeSelected: {
        backgroundColor: theme.colors.text,
    },
    badgeText: {
        fontSize: 12,
        fontWeight: '600',
        color: theme.colors.textSecondary,
    },
    badgeTextSelected: {
        color: theme.colors.surface,
    },
    checkbox: {
        width: 18,
        height: 18,
        marginHorizontal: 2,
        marginTop: 1,
        borderRadius: 4,
        borderWidth: 1.5,
        borderColor: theme.colors.textSecondary,
        alignItems: 'center',
        justifyContent: 'center',
    },
    checkboxSelected: {
        backgroundColor: theme.colors.text,
        borderColor: theme.colors.text,
    },
    markdownPreview: {
        marginTop: 4,
        marginLeft: 40,
        backgroundColor: theme.colors.surfaceHighest,
        borderRadius: 6,
        padding: 10,
    },
    markdownPreviewText: {
        fontFamily: Typography.mono().fontFamily,
        fontSize: 12,
        lineHeight: 18,
        color: theme.colors.text,
    },
    footer: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 4,
    },
    pager: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 2,
        marginLeft: -6,
    },
    pagerButton: {
        width: 28,
        height: 28,
        borderRadius: 14,
        alignItems: 'center',
        justifyContent: 'center',
    },
    pagerButtonHovered: {
        backgroundColor: theme.colors.surfaceHighest,
    },
    // Dimmed, but still drawn in the text colour so it reads as an arrow on every background.
    pagerButtonDisabled: {
        opacity: 0.25,
    },
    pagerCount: {
        flexDirection: 'row',
        alignItems: 'center',
        minWidth: 34,
        justifyContent: 'center',
        // Measured on the web: the digits (and the slash beside them) land half a pixel to a pixel
        // under the chevrons' centre, which reads as sitting low; native lines up as is.
        _web: {
            position: 'relative',
            top: -1,
        },
    },
    pagerCurrent: {
        fontSize: 13,
        lineHeight: 16,
        fontWeight: '600',
        color: theme.colors.text,
        fontVariant: ['tabular-nums'],
    },
    // A short, light slash with room on both sides, rather than a full-height glyph jammed between
    // digits. Drawn as a tilted line, not a "/" glyph: the glyph hangs below the baseline and so sat
    // lower than the digits and the chevrons; a view centres exactly.
    pagerSlash: {
        width: 1,
        height: 10,
        borderRadius: 0.5,
        backgroundColor: theme.colors.textSecondary,
        opacity: 0.6,
        marginHorizontal: 5,
        transform: [{ rotate: '20deg' }],
    },
    pagerTotal: {
        fontSize: 13,
        lineHeight: 16,
        color: theme.colors.textSecondary,
        fontVariant: ['tabular-nums'],
    },
    actions: {
        flexDirection: 'row',
        gap: 8,
    },
    secondaryButton: {
        height: 36,
        paddingHorizontal: 14,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.divider,
        alignItems: 'center',
        justifyContent: 'center',
    },
    secondaryButtonText: {
        fontSize: 14,
        color: theme.colors.text,
    },
    primaryButton: {
        height: 36,
        paddingHorizontal: 16,
        borderRadius: 10,
        backgroundColor: theme.colors.button.primary.background,
        alignItems: 'center',
        justifyContent: 'center',
    },
    primaryButtonDisabled: {
        opacity: 0.4,
    },
    primaryButtonText: {
        fontSize: 14,
        fontWeight: '600',
        color: theme.colors.button.primary.tint,
    },
    pillRow: {
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: '100%',
        marginBottom: 4,
        alignItems: 'center',
    },
    pill: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        maxWidth: '100%',
        paddingHorizontal: 12,
        paddingVertical: 7,
        borderRadius: 16,
        backgroundColor: theme.colors.input.background,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        shadowColor: '#000',
        shadowOpacity: 0.12,
        shadowRadius: 8,
        shadowOffset: { width: 0, height: 2 },
        elevation: 4,
    },
    pillText: {
        flexShrink: 1,
        fontSize: 13,
        color: theme.colors.text,
    },
}));
