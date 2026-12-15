import * as React from 'react';
import {
    ActivityIndicator,
    Keyboard,
    Platform,
    Pressable,
    TextInput,
    View,
} from 'react-native';
import {
    BottomSheetModal,
    BottomSheetScrollView,
    BottomSheetTextInput,
    type BottomSheetScrollViewMethods,
} from '@gorhom/bottom-sheet';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import type {
    SideQuestionAskResponse,
    SideQuestionErrorCode,
    SideQuestionMode,
    SideQuestionProgressEvent,
} from 'happy-wire';
import { AppBottomSheet } from './AppBottomSheet';
import { sheetFill, sheetSafeAreaBottom } from './glassSheet';
import { Text } from './StyledText';
import { MarkdownView } from './markdown/MarkdownView';
import { showCopiedToast } from './Toast';
import {
    sessionSideQuestionAsk,
    sessionSideQuestionCancel,
    sessionSideQuestionClose,
    sessionSideQuestionPoll,
} from '@/sync/sideQuestionOps';
import { t } from '@/text';

export interface SideQuestionSheetProps {
    visible: boolean;
    sessionId: string;
    mode?: SideQuestionMode;
    initialQuestion?: string | null;
    openNonce: number;
    onClose: () => void;
}

interface SideQuestionTurn {
    id: string;
    requestId: string;
    question: string;
    response: string;
    status: 'running' | 'completed' | 'cancelled' | 'error';
    progressText?: string;
    error?: string;
}

function formatProgressLabel(progress?: SideQuestionProgressEvent[]): string | undefined {
    if (!progress || progress.length === 0) return undefined;
    for (let i = progress.length - 1; i >= 0; i--) {
        const event = progress[i];
        if (event.type === 'api_retry') {
            return typeof event.attempt === 'number'
                ? t('sideQuestion.retrying', { attempt: event.attempt })
                : t('sideQuestion.retryingGeneric');
        }
        if (event.type === 'started') {
            return t('sideQuestion.thinking');
        }
    }
    return undefined;
}

function formatErrorMessage(code: SideQuestionErrorCode, fallback?: string): string {
    switch (code) {
        case 'side_question_busy':
            return t('sideQuestion.busyError');
        case 'side_question_cancelled':
            return t('sideQuestion.cancelled');
        case 'no_conversation':
            return t('sideQuestion.noConversationError');
        case 'unsupported':
            return t('sideQuestion.unsupportedMessage');
        default:
            return fallback && fallback.trim().length > 0 ? fallback : t('sideQuestion.genericError');
    }
}

const SheetTextInput = Platform.OS === 'web' ? TextInput : BottomSheetTextInput;
const SNAP_POINTS = ['80%'];
const BODY_SCROLL_CONTENT_STYLE = { flexGrow: 1 } as const;

interface SideQuestionComposerProps {
    activeRequestId: string | null;
    cancelling: boolean;
    resetNonce: number;
    bottomPadding: number;
    controlFill: string;
    onSubmit: (text: string) => void;
    onCancel: () => void;
}

// Keep composer input state inside AppBottomSheet so controlled TextInput updates stay inside
// @gorhom/portal's PortalHost subtree instead of crossing BottomSheetModal's passive useEffect.
const SideQuestionComposer = React.memo(function SideQuestionComposer({
    activeRequestId,
    cancelling,
    resetNonce,
    bottomPadding,
    controlFill,
    onSubmit,
    onCancel,
}: SideQuestionComposerProps) {
    const { theme } = useUnistyles();
    const [input, setInput] = React.useState('');

    const lastResetNonceRef = React.useRef(resetNonce);
    React.useEffect(() => {
        if (lastResetNonceRef.current === resetNonce) return;
        lastResetNonceRef.current = resetNonce;
        setInput('');
    }, [resetNonce]);

    const handleSubmit = React.useCallback(() => {
        const text = input.trim();
        if (!text || activeRequestId) return;
        setInput('');
        onSubmit(text);
    }, [input, activeRequestId, onSubmit]);

    const hasText = input.trim().length > 0;

    return (
        <View style={[styles.composer, { borderTopColor: theme.colors.divider, paddingBottom: bottomPadding }]}>
            <SheetTextInput
                value={input}
                onChangeText={setInput}
                placeholder={t('sideQuestion.placeholder')}
                placeholderTextColor={theme.colors.textSecondary}
                maxLength={8000}
                editable={!activeRequestId}
                returnKeyType="send"
                blurOnSubmit={false}
                onSubmitEditing={handleSubmit}
                style={[
                    styles.composerInput,
                    {
                        color: theme.colors.text,
                        backgroundColor: controlFill,
                        borderColor: theme.colors.divider,
                    },
                ]}
            />
            {activeRequestId ? (
                <Pressable
                    onPress={onCancel}
                    disabled={cancelling}
                    style={[styles.sendButton, { backgroundColor: controlFill }]}
                    accessibilityRole="button"
                    accessibilityLabel={t('sideQuestion.cancel')}
                >
                    <Ionicons name="stop" size={18} color={theme.colors.text} />
                </Pressable>
            ) : (
                <Pressable
                    onPress={handleSubmit}
                    disabled={!hasText}
                    style={[
                        styles.sendButton,
                        {
                            backgroundColor: hasText
                                ? theme.colors.button.primary.background
                                : controlFill,
                        },
                    ]}
                    accessibilityRole="button"
                >
                    <Ionicons
                        name="arrow-up"
                        size={18}
                        color={hasText ? theme.colors.button.primary.tint : theme.colors.textSecondary}
                    />
                </Pressable>
            )}
        </View>
    );
});

export const SideQuestionSheet = React.memo(function SideQuestionSheet({
    visible,
    sessionId,
    mode,
    initialQuestion,
    openNonce,
    onClose,
}: SideQuestionSheetProps) {
    const { theme } = useUnistyles();
    const insets = useSafeAreaInsets();
    const sheetRef = React.useRef<BottomSheetModal>(null);
    const presentedRef = React.useRef(false);

    const [turns, setTurns] = React.useState<SideQuestionTurn[]>([]);
    const [composerResetNonce, setComposerResetNonce] = React.useState(0);
    const [activeRequestId, setActiveRequestId] = React.useState<string | null>(null);
    const [cancelling, setCancelling] = React.useState(false);

    const turnsRef = React.useRef<SideQuestionTurn[]>([]);
    turnsRef.current = turns;
    const activeRequestIdRef = React.useRef<string | null>(null);
    const pendingCloseRef = React.useRef<Promise<void> | null>(null);
    const runEpochRef = React.useRef(0);
    const scrollViewRef = React.useRef<BottomSheetScrollViewMethods | null>(null);

    const scrollToBottom = React.useCallback(() => {
        requestAnimationFrame(() => {
            scrollViewRef.current?.scrollToEnd({ animated: true });
        });
    }, []);

    const notifyClose = React.useCallback((reason: string) => {
        const previous = pendingCloseRef.current;
        const next = (previous ? previous.catch(() => {}) : Promise.resolve())
            .then(() => sessionSideQuestionClose(sessionId, { reason }))
            .then(() => undefined)
            .catch(() => {
                // Best-effort cleanup; ignore offline/disconnected errors
            })
            .finally(() => {
                if (pendingCloseRef.current === next) {
                    pendingCloseRef.current = null;
                }
            });
        pendingCloseRef.current = next;
        return next;
    }, [sessionId]);

    const cleanupOnClose = React.useCallback(() => {
        runEpochRef.current += 1;
        activeRequestIdRef.current = null;
        setActiveRequestId(null);
        setCancelling(false);
        setTurns([]);
        setComposerResetNonce((n) => n + 1);
        notifyClose('sheet_closed');
    }, [notifyClose]);

    const handleDismiss = React.useCallback(() => {
        if (!presentedRef.current) return;
        presentedRef.current = false;
        cleanupOnClose();
        onClose();
    }, [cleanupOnClose, onClose]);

    const handleClose = React.useCallback(() => {
        sheetRef.current?.dismiss();
    }, []);

    const handleClear = React.useCallback(() => {
        runEpochRef.current += 1;
        activeRequestIdRef.current = null;
        setActiveRequestId(null);
        setCancelling(false);
        setTurns([]);
        notifyClose('cleared');
    }, [notifyClose]);

    const handleCancel = React.useCallback(async () => {
        const currentId = activeRequestIdRef.current;
        if (!currentId) return;
        setCancelling(true);
        try {
            await sessionSideQuestionCancel(sessionId, { requestId: currentId });
        } catch {
            // Ignore cancel RPC errors; the poll loop will also settle
        }
    }, [sessionId]);

    const askQuestion = React.useCallback(async (rawQuestion: string) => {
        const question = rawQuestion.trim();
        if (!question || activeRequestIdRef.current) {
            return;
        }

        const epoch = runEpochRef.current;
        const requestId = `sq-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        // Synchronously claim the active request slot before any await to prevent double-submit races.
        activeRequestIdRef.current = requestId;
        const history = turnsRef.current
            .filter((item) => item.status === 'completed' && item.response.length > 0)
            .map((item) => ({ question: item.question, response: item.response }));

        const newTurn: SideQuestionTurn = {
            id: requestId,
            requestId,
            question,
            response: '',
            status: 'running',
            progressText: t('sideQuestion.thinking'),
        };

        setActiveRequestId(requestId);
        setCancelling(false);
        setTurns((prev) => [...prev, newTurn]);
        scrollToBottom();

        const updateTurn = (patch: Partial<SideQuestionTurn>) => {
            setTurns((prev) => prev.map((item) => (
                item.id === requestId ? { ...item, ...patch } : item
            )));
        };

        const applyResponse = (res: SideQuestionAskResponse): { done: boolean; seq: number } => {
            if (res.status === 'running') {
                const progressText = formatProgressLabel(res.progress);
                updateTurn({
                    ...(res.partialResponse !== undefined ? { response: res.partialResponse } : {}),
                    ...(progressText ? { progressText } : {}),
                });
                scrollToBottom();
                return { done: false, seq: res.seq };
            }
            if (res.status === 'completed') {
                updateTurn({
                    status: 'completed',
                    response: res.response,
                    progressText: undefined,
                    error: undefined,
                });
                scrollToBottom();
                return { done: true, seq: res.seq };
            }
            if (res.status === 'cancelled') {
                updateTurn({
                    status: 'cancelled',
                    progressText: undefined,
                    error: t('sideQuestion.cancelled'),
                });
                return { done: true, seq: 0 };
            }
            updateTurn({
                status: 'error',
                progressText: undefined,
                error: formatErrorMessage(res.code, res.error),
            });
            return { done: true, seq: 0 };
        };

        try {
            const pendingClose = pendingCloseRef.current;
            if (pendingClose) {
                await pendingClose;
                if (runEpochRef.current !== epoch || activeRequestIdRef.current !== requestId) return;
            }
            let response = await sessionSideQuestionAsk(sessionId, {
                requestId,
                question,
                ...(history.length > 0 ? { history } : {}),
                waitMs: 1500,
            });
            if (runEpochRef.current !== epoch || activeRequestIdRef.current !== requestId) return;

            let step = applyResponse(response);
            while (!step.done && runEpochRef.current === epoch && activeRequestIdRef.current === requestId) {
                response = await sessionSideQuestionPoll(sessionId, {
                    requestId,
                    afterSeq: step.seq,
                    waitMs: 12000,
                });
                if (runEpochRef.current !== epoch || activeRequestIdRef.current !== requestId) return;
                step = applyResponse(response);
            }
        } catch (error) {
            if (runEpochRef.current !== epoch || activeRequestIdRef.current !== requestId) return;
            updateTurn({
                status: 'error',
                progressText: undefined,
                error: error instanceof Error && error.message
                    ? error.message
                    : t('sideQuestion.genericError'),
            });
        } finally {
            if (runEpochRef.current === epoch && activeRequestIdRef.current === requestId) {
                activeRequestIdRef.current = null;
                setActiveRequestId(null);
                setCancelling(false);
            }
        }
    }, [sessionId, scrollToBottom]);

    const handleSubmitInput = React.useCallback((text: string) => {
        if (!text || activeRequestIdRef.current) return;
        void askQuestion(text);
    }, [askQuestion]);

    // Present / dismiss AppBottomSheet in sync with `visible`
    React.useEffect(() => {
        if (visible && !presentedRef.current) {
            presentedRef.current = true;
            Keyboard.dismiss();
            sheetRef.current?.present();
        } else if (!visible && presentedRef.current) {
            presentedRef.current = false;
            cleanupOnClose();
            sheetRef.current?.dismiss();
        }
    }, [visible, cleanupOnClose]);

    // Trigger initial question whenever the overlay opens with a prompt
    React.useEffect(() => {
        if (!visible) return;
        const initial = initialQuestion?.trim();
        if (initial) {
            void askQuestion(initial);
        }
    }, [visible, openNonce]);

    // Escape key closes the floating drawer on Web/Desktop
    React.useEffect(() => {
        if (!visible || Platform.OS !== 'web') return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                handleClose();
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [visible, handleClose]);

    // Clean up ephemeral server-side state if the host unmounts while open
    React.useEffect(() => {
        return () => {
            if (presentedRef.current) {
                presentedRef.current = false;
                runEpochRef.current += 1;
                activeRequestIdRef.current = null;
                notifyClose('unmount');
            }
        };
    }, [notifyClose]);

    const modeLabel = mode === 'ephemeral-fork'
        ? t('sideQuestion.modeEphemeralFork')
        : t('sideQuestion.modeCacheSafe');

    const handleCopyResponse = React.useCallback(async (text: string) => {
        await Clipboard.setStringAsync(text);
        showCopiedToast();
    }, []);

    const controlFill = sheetFill(theme.colors.surface);
    const composerBottomPadding = Math.max(sheetSafeAreaBottom(insets.bottom), 14);

    return (
        <AppBottomSheet
            ref={sheetRef}
            snapPoints={SNAP_POINTS}
            enableDynamicSizing={false}
            onDismiss={handleDismiss}
        >
            <View style={styles.container}>
                {/* Header */}
                <View style={[styles.header, { borderBottomColor: theme.colors.divider }]}>
                    <View style={styles.headerTitleGroup}>
                        <View style={styles.headerTitleRow}>
                            <Ionicons name="chatbubble-ellipses-outline" size={18} color={theme.colors.text} />
                            <Text style={[styles.headerTitle, { color: theme.colors.text }]}>
                                {t('sideQuestion.title')}
                            </Text>
                        </View>
                        <View style={[styles.modeBadge, { backgroundColor: controlFill }]}>
                            <Text style={[styles.modeBadgeText, { color: theme.colors.textSecondary }]}>
                                {modeLabel}
                            </Text>
                        </View>
                    </View>
                    <View style={styles.headerActions}>
                        {turns.length > 0 && (
                            <Pressable
                                onPress={handleClear}
                                style={[styles.iconButton, { backgroundColor: controlFill }]}
                                accessibilityRole="button"
                                accessibilityLabel={t('sideQuestion.clear')}
                            >
                                <Ionicons name="trash-outline" size={16} color={theme.colors.textSecondary} />
                            </Pressable>
                        )}
                        <Pressable
                            onPress={handleClose}
                            style={[styles.iconButton, { backgroundColor: controlFill }]}
                            accessibilityRole="button"
                            accessibilityLabel={t('common.cancel')}
                        >
                            <Ionicons name="close" size={18} color={theme.colors.textSecondary} />
                        </Pressable>
                    </View>
                </View>

                {/* Body */}
                <BottomSheetScrollView
                    ref={scrollViewRef}
                    style={styles.body}
                    contentContainerStyle={BODY_SCROLL_CONTENT_STYLE}
                    keyboardShouldPersistTaps="handled"
                >
                    <View style={styles.bodyContent}>
                        {turns.length === 0 ? (
                            <View style={styles.emptyState}>
                                <Ionicons
                                    name="sparkles-outline"
                                    size={28}
                                    color={theme.colors.textSecondary}
                                />
                                <Text style={[styles.emptyTitle, { color: theme.colors.text }]}>
                                    {t('sideQuestion.emptyTitle')}
                                </Text>
                                <Text style={[styles.emptySubtitle, { color: theme.colors.textSecondary }]}>
                                    {t('sideQuestion.emptySubtitle')}
                                </Text>
                            </View>
                        ) : (
                            turns.map((turn) => (
                                <View key={turn.id} style={styles.turnBlock}>
                                    <View style={[styles.questionBubble, { backgroundColor: controlFill }]}>
                                        <Text style={[styles.questionText, { color: theme.colors.text }]}>
                                            {turn.question}
                                        </Text>
                                    </View>

                                    <View style={styles.answerArea}>
                                        {turn.response.length > 0 && (
                                            <MarkdownView markdown={turn.response} hideOptions />
                                        )}

                                        {turn.status === 'running' && (
                                            <View style={styles.progressRow}>
                                                <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                                                <Text style={[styles.progressText, { color: theme.colors.textSecondary }]}>
                                                    {turn.progressText ?? t('sideQuestion.thinking')}
                                                </Text>
                                                <Pressable
                                                    onPress={handleCancel}
                                                    disabled={cancelling}
                                                    style={[
                                                        styles.cancelPill,
                                                        { borderColor: theme.colors.divider },
                                                        cancelling && { opacity: 0.5 },
                                                    ]}
                                                    accessibilityRole="button"
                                                >
                                                    <Text style={[styles.cancelPillText, { color: theme.colors.text }]}>
                                                        {t('sideQuestion.cancel')}
                                                    </Text>
                                                </Pressable>
                                            </View>
                                        )}

                                        {turn.status === 'completed' && turn.response.length > 0 && (
                                            <View style={styles.answerActions}>
                                                <Pressable
                                                    onPress={() => void handleCopyResponse(turn.response)}
                                                    style={styles.copyButton}
                                                    accessibilityRole="button"
                                                >
                                                    <Ionicons name="copy-outline" size={14} color={theme.colors.textSecondary} />
                                                    <Text style={[styles.copyButtonText, { color: theme.colors.textSecondary }]}>
                                                        {t('sideQuestion.copy')}
                                                    </Text>
                                                </Pressable>
                                            </View>
                                        )}

                                        {(turn.status === 'cancelled' || turn.status === 'error') && (
                                            <View style={[styles.statusNotice, { backgroundColor: controlFill }]}>
                                                <Ionicons
                                                    name={turn.status === 'cancelled' ? 'stop-circle-outline' : 'alert-circle-outline'}
                                                    size={16}
                                                    color={turn.status === 'cancelled' ? theme.colors.textSecondary : theme.colors.status.error}
                                                />
                                                <Text
                                                    style={[
                                                        styles.statusNoticeText,
                                                        {
                                                            color: turn.status === 'cancelled'
                                                                ? theme.colors.textSecondary
                                                                : theme.colors.status.error,
                                                        },
                                                    ]}
                                                >
                                                    {turn.error ?? (turn.status === 'cancelled' ? t('sideQuestion.cancelled') : t('sideQuestion.genericError'))}
                                                </Text>
                                            </View>
                                        )}
                                    </View>
                                </View>
                            ))
                        )}
                    </View>
                </BottomSheetScrollView>

                {/* Plain-text follow-up composer */}
                <SideQuestionComposer
                    activeRequestId={activeRequestId}
                    cancelling={cancelling}
                    resetNonce={composerResetNonce}
                    bottomPadding={composerBottomPadding}
                    controlFill={controlFill}
                    onSubmit={handleSubmitInput}
                    onCancel={handleCancel}
                />
            </View>
        </AppBottomSheet>
    );
});

const styles = StyleSheet.create({
    container: {
        flex: 1,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 16,
        paddingVertical: 12,
        borderBottomWidth: StyleSheet.hairlineWidth,
        gap: 12,
    },
    headerTitleGroup: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: 8,
    },
    headerTitleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    headerTitle: {
        fontSize: 16,
        fontWeight: '600',
    },
    modeBadge: {
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 999,
    },
    modeBadgeText: {
        fontSize: 11,
        fontWeight: '500',
    },
    headerActions: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
    },
    iconButton: {
        width: 32,
        height: 32,
        borderRadius: 16,
        alignItems: 'center',
        justifyContent: 'center',
    },
    body: {
        flex: 1,
    },
    bodyContent: {
        padding: 16,
        gap: 16,
        flexGrow: 1,
    },
    emptyState: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingVertical: 36,
        paddingHorizontal: 20,
        gap: 8,
    },
    emptyTitle: {
        fontSize: 15,
        fontWeight: '600',
        textAlign: 'center',
    },
    emptySubtitle: {
        fontSize: 13,
        lineHeight: 19,
        textAlign: 'center',
    },
    turnBlock: {
        gap: 10,
    },
    questionBubble: {
        alignSelf: 'flex-end',
        maxWidth: '88%',
        paddingHorizontal: 12,
        paddingVertical: 9,
        borderRadius: 14,
    },
    questionText: {
        fontSize: 14,
        lineHeight: 20,
    },
    answerArea: {
        gap: 8,
    },
    progressRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingVertical: 4,
    },
    progressText: {
        fontSize: 13,
        flex: 1,
    },
    cancelPill: {
        paddingHorizontal: 10,
        paddingVertical: 4,
        borderRadius: 999,
        borderWidth: 1,
    },
    cancelPillText: {
        fontSize: 12,
        fontWeight: '500',
    },
    answerActions: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    copyButton: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        paddingVertical: 4,
        paddingRight: 8,
        borderRadius: 6,
    },
    copyButtonText: {
        fontSize: 12,
    },
    statusNotice: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingHorizontal: 12,
        paddingVertical: 9,
        borderRadius: 10,
    },
    statusNoticeText: {
        fontSize: 13,
        flex: 1,
    },
    composer: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        paddingHorizontal: 16,
        paddingTop: 12,
        borderTopWidth: StyleSheet.hairlineWidth,
    },
    composerInput: {
        flex: 1,
        height: 40,
        borderRadius: 20,
        borderWidth: StyleSheet.hairlineWidth,
        paddingHorizontal: 14,
        paddingVertical: 0,
        fontSize: 14,
    },
    sendButton: {
        width: 40,
        height: 40,
        borderRadius: 20,
        alignItems: 'center',
        justifyContent: 'center',
    },
});
