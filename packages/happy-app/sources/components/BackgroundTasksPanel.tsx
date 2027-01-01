import { Ionicons } from '@expo/vector-icons';
import { BottomSheetModal, BottomSheetScrollView, BottomSheetView } from '@gorhom/bottom-sheet';
import * as Clipboard from 'expo-clipboard';
import { useRouter } from 'expo-router';
import * as React from 'react';
import { ActivityIndicator, Platform, Pressable, ScrollView, Text, useWindowDimensions, View } from 'react-native';
import Animated, {
    cancelAnimation,
    Easing,
    interpolate,
    useAnimatedStyle,
    useSharedValue,
    withRepeat,
    withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { AppBottomSheet } from './AppBottomSheet';
import { GlassSurface, liquidGlassAvailable } from './GlassSurface';
import { sheetSafeAreaBottom } from './glassSheet';
import { hapticsLight } from './haptics';
import { layout } from './layout';
import { showCopiedToast } from './Toast';
import { findBackgroundTaskMessageTarget } from '@/hooks/backgroundTasksUtils';
import { storage } from '@/sync/storage';
import { sync } from '@/sync/sync';
import { t } from '@/text';

export type BackgroundTaskKind = 'exec' | 'transfer';
export type BackgroundTaskMachineStatus = 'queued' | 'running' | 'completed' | 'failed';

export type BackgroundTaskMachine = {
    machineId: string;
    name: string;
    status: BackgroundTaskMachineStatus;
};

export type BackgroundTaskItem = {
    runId: string;
    kind: BackgroundTaskKind;
    title: string;
    command: string;
    cwd?: string | null;
    startedAt: number;
    machines: BackgroundTaskMachine[];
    latestOutput?: string | null;
};

export type BackgroundTasksDropdownProps = {
    sessionId: string;
    visible: boolean;
    topOffset: number;
    tasks: BackgroundTaskItem[];
    glass: boolean;
    onClose: () => void;
    onCancelTask?: (runId: string) => Promise<void> | void;
};

const RADIUS = 20;
const ANIM_MS = 200;

function formatElapsed(ms: number): string {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const hours = Math.floor(totalSec / 3600);
    const minutes = Math.floor((totalSec % 3600) / 60);
    const seconds = totalSec % 60;
    const mm = String(minutes).padStart(2, '0');
    const ss = String(seconds).padStart(2, '0');
    if (hours > 0) {
        return `${hours}:${mm}:${ss}`;
    }
    return `${mm}:${ss}`;
}

const PulsingIndicator: React.FC<{ color: string }> = React.memo(({ color }) => {
    const pulse = useSharedValue(0);

    React.useEffect(() => {
        pulse.value = 0;
        pulse.value = withRepeat(
            withTiming(1, { duration: 1600, easing: Easing.out(Easing.cubic) }),
            -1,
            false,
        );
        return () => cancelAnimation(pulse);
    }, [pulse]);

    const ringStyle = useAnimatedStyle(() => ({
        transform: [{ scale: interpolate(pulse.value, [0, 1], [0.7, 1.85]) }],
        opacity: interpolate(pulse.value, [0, 0.75, 1], [0.55, 0.08, 0]),
    }));

    return (
        <View style={styles.pulseWrap}>
            <Animated.View style={[styles.pulseRing, { backgroundColor: color }, ringStyle]} />
            <View style={[styles.pulseCore, { backgroundColor: color }]} />
        </View>
    );
});

type DetailSheetProps = {
    sessionId: string;
    task: BackgroundTaskItem;
    now: number;
    cancelling: boolean;
    onCancel?: (runId: string) => void;
    onCloseDropdown: () => void;
    onClosed: () => void;
};

const BackgroundTaskDetailSheet: React.FC<DetailSheetProps> = React.memo(({ sessionId, task, now, cancelling, onCancel, onCloseDropdown, onClosed }) => {
    const { theme } = useUnistyles();
    const router = useRouter();
    const insets = useSafeAreaInsets();
    const { height: screenHeight } = useWindowDimensions();
    const sheetRef = React.useRef<BottomSheetModal>(null);
    const [confirmCancel, setConfirmCancel] = React.useState(false);
    const [openingDetail, setOpeningDetail] = React.useState(false);
    const mountedRef = React.useRef(true);

    React.useEffect(() => () => {
        mountedRef.current = false;
    }, []);

    const targetKey = storage((state) => {
        const sessionMessages = state.sessionMessages[sessionId];
        if (!sessionMessages) return null;
        const target = findBackgroundTaskMessageTarget(sessionMessages.messages, sessionMessages.folds, task.runId);
        if (!target) return null;
        return target.kind === 'message' ? `message:${target.messageId}` : `fold:${target.foldId}`;
    });

    React.useEffect(() => {
        sheetRef.current?.present();
    }, []);

    const handleCopyCommand = React.useCallback(async () => {
        hapticsLight();
        await Clipboard.setStringAsync(task.command);
        showCopiedToast();
    }, [task.command]);

    const handleCancelPress = React.useCallback(() => {
        if (!onCancel) return;
        hapticsLight();
        if (!confirmCancel) {
            setConfirmCancel(true);
            return;
        }
        onCancel(task.runId);
        sheetRef.current?.dismiss();
    }, [confirmCancel, onCancel, task.runId]);

    const handlePrimaryPress = React.useCallback(async () => {
        if (openingDetail) return;
        hapticsLight();
        if (!targetKey) {
            sheetRef.current?.dismiss();
            return;
        }

        let messageId: string | null = null;
        if (targetKey.startsWith('message:')) {
            messageId = targetKey.slice('message:'.length);
        } else if (targetKey.startsWith('fold:')) {
            const foldId = targetKey.slice('fold:'.length);
            setOpeningDetail(true);
            try {
                await sync.expandFold(sessionId, foldId);
                if (!mountedRef.current) return;
                const latest = storage.getState().sessionMessages[sessionId];
                const resolved = latest
                    ? findBackgroundTaskMessageTarget(latest.messages, latest.folds, task.runId)
                    : null;
                if (resolved?.kind === 'message') {
                    messageId = resolved.messageId;
                }
            } finally {
                if (mountedRef.current) {
                    setOpeningDetail(false);
                }
            }
        }

        if (!mountedRef.current) return;
        sheetRef.current?.dismiss();
        if (messageId) {
            onCloseDropdown();
            router.push(`/session/${sessionId}/message/${messageId}`);
        }
    }, [onCloseDropdown, openingDetail, router, sessionId, targetKey, task.runId]);

    const body = (
        <View style={styles.sheetInner}>
            <View style={styles.sheetHeader}>
                <View style={styles.sheetTitleWrap}>
                    <PulsingIndicator color={theme.colors.success} />
                    <Text style={styles.sheetTitle} numberOfLines={2}>{task.title}</Text>
                </View>
                <Pressable
                    style={styles.sheetCloseBtn}
                    onPress={() => sheetRef.current?.dismiss()}
                    accessibilityRole="button"
                    accessibilityLabel={t('backgroundTasks.gotIt')}
                >
                    <Ionicons name="close" size={18} color={theme.colors.textSecondary} />
                </Pressable>
            </View>

            <View style={styles.metaGrid}>
                <View style={styles.metaBox}>
                    <Text style={styles.metaLabel}>{t('backgroundTasks.runId')}</Text>
                    <Text style={styles.metaValue} numberOfLines={1}>{task.runId}</Text>
                </View>
                <View style={styles.metaBox}>
                    <Text style={styles.metaLabel}>{t('backgroundTasks.elapsed')}</Text>
                    <Text style={styles.metaValue}>{formatElapsed(now - task.startedAt)}</Text>
                </View>
            </View>

            {task.command !== task.title || task.cwd ? (
                <Pressable style={styles.commandBox} onPress={handleCopyCommand}>
                    <View style={styles.commandBoxHeader}>
                        <Text style={styles.metaLabel}>{t('backgroundTasks.command')}</Text>
                        <View style={styles.copyHint}>
                            <Ionicons name="copy-outline" size={12} color={theme.colors.textSecondary} />
                            <Text style={styles.copyHintText}>{t('common.copy')}</Text>
                        </View>
                    </View>
                    <Text style={styles.commandText} selectable>{task.command}</Text>
                    {task.cwd ? <Text style={styles.cwdText} numberOfLines={2}>{task.cwd}</Text> : null}
                </Pressable>
            ) : null}

            <View style={styles.machinesSection}>
                <Text style={styles.metaLabel}>{t('backgroundTasks.machines')}</Text>
                <View style={styles.machineChips}>
                    {task.machines.map((m) => {
                        const isDone = m.status === 'completed';
                        const isFailed = m.status === 'failed';
                        const dotColor = isDone
                            ? theme.colors.textLink
                            : isFailed
                                ? theme.colors.warningCritical
                                : theme.colors.success;
                        return (
                            <View key={m.machineId} style={styles.machineChip}>
                                <Ionicons
                                    name={isDone ? 'checkmark-circle' : isFailed ? 'close-circle' : 'ellipse'}
                                    size={isDone || isFailed ? 13 : 8}
                                    color={dotColor}
                                />
                                <Text style={styles.machineChipText}>{m.name}</Text>
                            </View>
                        );
                    })}
                </View>
            </View>

            {task.latestOutput ? (
                <View style={styles.outputSection}>
                    <Text style={styles.metaLabel}>{t('backgroundTasks.latestOutput')}</Text>
                    <View style={styles.outputBox}>
                        <Text style={styles.outputText} selectable>{task.latestOutput}</Text>
                    </View>
                </View>
            ) : null}

            <View style={styles.sheetFooter}>
                {onCancel ? (
                    <Pressable
                        style={[
                            styles.sheetCancelAction,
                            confirmCancel && styles.sheetCancelActionConfirm,
                            cancelling && styles.disabledBtn,
                        ]}
                        onPress={handleCancelPress}
                        disabled={cancelling}
                    >
                        {cancelling ? (
                            <ActivityIndicator size="small" color={confirmCancel ? '#FFFFFF' : theme.colors.warningCritical} />
                        ) : (
                            <Text style={[styles.sheetCancelActionText, confirmCancel && styles.sheetCancelActionTextConfirm]}>
                                {confirmCancel ? t('backgroundTasks.confirmCancelDetail') : t('backgroundTasks.cancelTask')}
                            </Text>
                        )}
                    </Pressable>
                ) : null}
                <Pressable
                    style={[styles.sheetDoneAction, openingDetail && styles.disabledBtn]}
                    disabled={openingDetail}
                    onPress={() => void handlePrimaryPress()}
                >
                    {openingDetail ? (
                        <ActivityIndicator size="small" color="#FFFFFF" />
                    ) : (
                        <Text style={styles.sheetDoneActionText}>
                            {targetKey ? t('backgroundTasks.viewDetails') : t('backgroundTasks.gotIt')}
                        </Text>
                    )}
                </Pressable>
            </View>
        </View>
    );

    const bottomPadding = sheetSafeAreaBottom(insets.bottom) + 20;
    const maxHeight = Math.round(screenHeight * 0.72);

    return (
        <AppBottomSheet
            ref={sheetRef}
            enableDynamicSizing
            maxDynamicContentSize={maxHeight}
            onDismiss={onClosed}
        >
            {Platform.OS === 'web' ? (
                <BottomSheetView>
                    <ScrollView style={{ maxHeight }} contentContainerStyle={{ paddingBottom: bottomPadding }}>
                        {body}
                    </ScrollView>
                </BottomSheetView>
            ) : (
                <BottomSheetScrollView contentContainerStyle={{ paddingBottom: bottomPadding }}>
                    {body}
                </BottomSheetScrollView>
            )}
        </AppBottomSheet>
    );
});

export const BackgroundTasksDropdown: React.FC<BackgroundTasksDropdownProps> = React.memo((props) => {
    const { sessionId, visible, topOffset, tasks, glass, onClose, onCancelTask } = props;
    const { theme } = useUnistyles();
    const { width: screenWidth, height: screenHeight } = useWindowDimensions();
    const [now, setNow] = React.useState(() => Date.now());
    const [confirmCancelId, setConfirmCancelId] = React.useState<string | null>(null);
    const [cancellingId, setCancellingId] = React.useState<string | null>(null);
    const [detailRunId, setDetailRunId] = React.useState<string | null>(null);

    const open = visible && tasks.length > 0;
    const useLiquidGlass = glass && liquidGlassAvailable;
    const useGlass = useLiquidGlass || (glass && Platform.OS === 'web');

    React.useEffect(() => {
        if (!open && !detailRunId) return;
        setNow(Date.now());
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [open, detailRunId]);

    React.useEffect(() => {
        if (!open) {
            setConfirmCancelId(null);
        }
    }, [open]);

    const listMaxHeight = Math.min(300, screenHeight * 0.4);
    const progress = useSharedValue(0);
    React.useEffect(() => {
        progress.value = withTiming(open ? 1 : 0, {
            duration: ANIM_MS,
            easing: Easing.out(Easing.cubic),
        });
    }, [open, progress]);

    const cardAnimatedStyle = useAnimatedStyle(() => ({
        transform: [{ translateY: interpolate(progress.value, [0, 1], [-8, 0]) }],
    }));
    const contentOpacityStyle = useAnimatedStyle(() => ({
        opacity: progress.value,
    }));

    const handleCancel = React.useCallback(async (runId: string) => {
        if (!onCancelTask || cancellingId !== null) return;
        setCancellingId(runId);
        try {
            await onCancelTask(runId);
        } finally {
            setCancellingId((curr) => (curr === runId ? null : curr));
            setConfirmCancelId((curr) => (curr === runId ? null : curr));
        }
    }, [cancellingId, onCancelTask]);

    const detailTask = detailRunId ? tasks.find((t) => t.runId === detailRunId) ?? null : null;

    if (!open && !detailTask) {
        return null;
    }

    const surfaceColor = theme.colors.surfaceHigh ?? theme.colors.input.background;
    const taskRows = open ? tasks.map((task, index) => {
        const isConfirming = confirmCancelId === task.runId;
        const isCancelling = cancellingId === task.runId;
        const multiMachine = task.machines.length > 1;
        const doneCount = task.machines.filter((m) => m.status === 'completed').length;
        const machineNames = task.machines
            .map((m) => (m.status === 'completed' ? `✓ ${m.name}` : m.name))
            .join(' · ');

        return (
            <View key={task.runId} style={[styles.row, index > 0 && styles.rowDivider]}>
                <View style={styles.kindIcon}>
                    <Ionicons
                        name={task.kind === 'transfer' ? 'swap-horizontal-outline' : 'terminal-outline'}
                        size={15}
                        color={theme.colors.textSecondary}
                    />
                </View>
                <Pressable
                    style={styles.rowBody}
                    onPress={() => {
                        hapticsLight();
                        setDetailRunId(task.runId);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={t('backgroundTasks.viewDetail', { title: task.title })}
                >
                    <View style={styles.rowTitleLine}>
                        <Text style={styles.rowTitle} numberOfLines={1}>{task.title}</Text>
                        {multiMachine ? (
                            <View style={styles.progressTag}>
                                <Text style={styles.progressTagText}>
                                    {t('backgroundTasks.machinesProgress', { done: doneCount, total: task.machines.length })}
                                </Text>
                            </View>
                        ) : null}
                    </View>
                    <Text style={styles.rowSubtitle} numberOfLines={1}>
                        {machineNames} · {formatElapsed(now - task.startedAt)}
                    </Text>
                </Pressable>
                {onCancelTask ? (
                    <Pressable
                        style={[
                            styles.cancelBtn,
                            isConfirming && styles.cancelBtnConfirm,
                            isCancelling && styles.disabledBtn,
                        ]}
                        disabled={isCancelling}
                        onPress={() => {
                            hapticsLight();
                            if (isConfirming) {
                                void handleCancel(task.runId);
                            } else {
                                setConfirmCancelId(task.runId);
                            }
                        }}
                        accessibilityRole="button"
                        accessibilityLabel={isConfirming ? t('backgroundTasks.confirmCancel') : t('backgroundTasks.cancelTask')}
                    >
                        {isCancelling ? (
                            <ActivityIndicator size="small" color={isConfirming ? '#FFFFFF' : theme.colors.warningCritical} />
                        ) : (
                            <Text style={[styles.cancelBtnText, isConfirming && styles.cancelBtnTextConfirm]}>
                                {isConfirming ? t('backgroundTasks.confirmCancel') : t('common.cancel')}
                            </Text>
                        )}
                    </Pressable>
                ) : null}
            </View>
        );
    }) : null;

    return (
        <>
            {open ? (
                <View pointerEvents="box-none" style={styles.overlayRoot}>
                    <Pressable
                        style={styles.backdrop}
                        onPress={() => {
                            hapticsLight();
                            onClose();
                        }}
                        accessibilityLabel={t('backgroundTasks.collapse')}
                    />
                    <View
                        pointerEvents="box-none"
                        style={[
                            styles.dropdownPositioner,
                            {
                                top: topOffset,
                                paddingHorizontal: screenWidth > 700 ? 16 : 8,
                            },
                        ]}
                    >
                        <View pointerEvents="box-none" style={styles.innerContainer}>
                            <Animated.View style={cardAnimatedStyle}>
                                <GlassSurface
                                    glass={useGlass}
                                    color={surfaceColor}
                                    style={[
                                        styles.cardShell,
                                        useLiquidGlass && styles.cardGlass,
                                        Platform.OS === 'web' && styles.cardWeb,
                                        !useGlass && styles.cardSolid,
                                    ]}
                                >
                                    <Animated.View style={contentOpacityStyle}>
                                        <Pressable
                                            style={styles.cardHeader}
                                            onPress={() => {
                                                hapticsLight();
                                                onClose();
                                            }}
                                            accessibilityRole="button"
                                            accessibilityLabel={t('backgroundTasks.collapse')}
                                        >
                                            <PulsingIndicator color={theme.colors.success} />
                                            <View style={styles.cardHeaderText}>
                                                <Text style={styles.cardTitle}>
                                                    {tasks.length === 1
                                                        ? t('backgroundTasks.runningSingle')
                                                        : t('backgroundTasks.runningMultiple', { count: tasks.length })}
                                                </Text>
                                            </View>
                                            <Ionicons name="chevron-up" size={16} color={theme.colors.textSecondary} />
                                        </Pressable>

                                        {tasks.length <= 4 ? (
                                            <View style={styles.listContent}>{taskRows}</View>
                                        ) : (
                                            <ScrollView
                                                style={{ maxHeight: listMaxHeight }}
                                                contentContainerStyle={styles.listContent}
                                                keyboardShouldPersistTaps="handled"
                                                showsVerticalScrollIndicator
                                            >
                                                {taskRows}
                                            </ScrollView>
                                        )}
                                    </Animated.View>
                                </GlassSurface>
                            </Animated.View>
                        </View>
                    </View>
                </View>
            ) : null}

            {detailTask ? (
                <BackgroundTaskDetailSheet
                    key={detailTask.runId}
                    sessionId={sessionId}
                    task={detailTask}
                    now={now}
                    cancelling={cancellingId === detailTask.runId}
                    onCancel={onCancelTask ? (runId) => void handleCancel(runId) : undefined}
                    onCloseDropdown={onClose}
                    onClosed={() => setDetailRunId(null)}
                />
            ) : null}
        </>
    );
});

const styles = StyleSheet.create((theme) => ({
    overlayRoot: {
        ...StyleSheet.absoluteFillObject,
        zIndex: 990,
    },
    backdrop: {
        ...StyleSheet.absoluteFillObject,
    },
    dropdownPositioner: {
        position: 'absolute',
        left: 0,
        right: 0,
        alignItems: 'center',
    },
    innerContainer: {
        width: '100%',
        maxWidth: layout.maxWidth,
        paddingHorizontal: 8,
    },
    cardShell: {
        borderRadius: RADIUS,
        paddingBottom: 6,
    },
    cardGlass: {
        backgroundColor: 'transparent',
        overflow: 'visible',
    },
    cardWeb: {
        overflow: 'hidden',
    },
    cardSolid: {
        overflow: 'hidden',
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        shadowColor: theme.colors.shadow.color,
        shadowOffset: { width: 0, height: 6 },
        shadowOpacity: 0.16,
        shadowRadius: 16,
        elevation: 8,
    },
    pulseWrap: {
        width: 18,
        height: 18,
        alignItems: 'center',
        justifyContent: 'center',
    },
    pulseRing: {
        position: 'absolute',
        width: 12,
        height: 12,
        borderRadius: 6,
    },
    pulseCore: {
        width: 8,
        height: 8,
        borderRadius: 4,
    },
    cardHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        paddingLeft: 14,
        paddingRight: 14,
        paddingTop: 12,
        paddingBottom: 8,
    },
    cardHeaderText: {
        flex: 1,
        minWidth: 0,
    },
    cardTitle: {
        color: theme.colors.text,
        fontSize: 15,
        fontWeight: '700',
    },
    listContent: {
        paddingHorizontal: 8,
    },
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        paddingVertical: 9,
        paddingHorizontal: 6,
    },
    rowDivider: {
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: theme.colors.divider,
    },
    kindIcon: {
        width: 28,
        height: 28,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.colors.surfaceRipple,
    },
    rowBody: {
        flex: 1,
        minWidth: 0,
    },
    rowTitleLine: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    rowTitle: {
        flexShrink: 1,
        color: theme.colors.text,
        fontSize: 14,
        fontWeight: '600',
    },
    progressTag: {
        paddingHorizontal: 6,
        paddingVertical: 1,
        borderRadius: 6,
        backgroundColor: `${theme.colors.textLink}1F`,
    },
    progressTagText: {
        color: theme.colors.textLink,
        fontSize: 11,
        fontWeight: '600',
    },
    rowSubtitle: {
        color: theme.colors.textSecondary,
        fontSize: 12,
        marginTop: 2,
        fontVariant: ['tabular-nums'],
    },
    cancelBtn: {
        paddingHorizontal: 10,
        height: 28,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.colors.surfaceRipple,
    },
    cancelBtnConfirm: {
        backgroundColor: theme.colors.warningCritical,
    },
    cancelBtnText: {
        color: theme.colors.warningCritical,
        fontSize: 12,
        fontWeight: '600',
    },
    cancelBtnTextConfirm: {
        color: '#FFFFFF',
    },
    disabledBtn: {
        opacity: 0.5,
    },
    // Detail Sheet
    sheetInner: {
        paddingHorizontal: 18,
        paddingTop: 6,
        gap: 12,
    },
    sheetHeader: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        justifyContent: 'space-between',
        gap: 12,
    },
    sheetTitleWrap: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        minHeight: 30,
    },
    sheetTitle: {
        flex: 1,
        color: theme.colors.text,
        fontSize: 16,
        lineHeight: 22,
        fontWeight: '700',
    },
    sheetCloseBtn: {
        width: 30,
        height: 30,
        borderRadius: 15,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.colors.surfaceRipple,
    },
    metaGrid: {
        flexDirection: 'row',
        gap: 8,
    },
    metaBox: {
        flex: 1,
        backgroundColor: theme.colors.surfaceRipple,
        borderRadius: 10,
        paddingHorizontal: 10,
        paddingVertical: 8,
    },
    metaLabel: {
        color: theme.colors.textSecondary,
        fontSize: 11,
        fontWeight: '600',
        marginBottom: 3,
    },
    metaValue: {
        color: theme.colors.text,
        fontSize: 13,
        fontWeight: '600',
        fontVariant: ['tabular-nums'],
    },
    commandBox: {
        backgroundColor: theme.colors.surfaceRipple,
        borderRadius: 10,
        paddingHorizontal: 10,
        paddingVertical: 8,
        gap: 4,
    },
    commandBoxHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
    },
    copyHint: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 3,
    },
    copyHintText: {
        color: theme.colors.textSecondary,
        fontSize: 11,
    },
    commandText: {
        color: theme.colors.text,
        fontSize: 12,
        lineHeight: 18,
        fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' }),
    },
    cwdText: {
        color: theme.colors.textSecondary,
        fontSize: 11,
        lineHeight: 16,
    },
    machinesSection: {
        gap: 6,
    },
    machineChips: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 6,
    },
    machineChip: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        paddingHorizontal: 9,
        paddingVertical: 5,
        borderRadius: 8,
        backgroundColor: theme.colors.surfaceRipple,
    },
    machineChipText: {
        color: theme.colors.text,
        fontSize: 12,
        fontWeight: '500',
    },
    outputSection: {
        gap: 6,
    },
    outputBox: {
        backgroundColor: theme.dark ? '#111114' : '#1C1C1E',
        borderRadius: 10,
        paddingHorizontal: 10,
        paddingVertical: 8,
    },
    outputText: {
        color: '#E4E4E7',
        fontSize: 11.5,
        lineHeight: 17,
        fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' }),
    },
    sheetFooter: {
        flexDirection: 'row',
        justifyContent: 'flex-end',
        gap: 10,
        paddingTop: 6,
    },
    sheetCancelAction: {
        paddingHorizontal: 16,
        height: 40,
        borderRadius: 12,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: `${theme.colors.warningCritical}1F`,
    },
    sheetCancelActionConfirm: {
        backgroundColor: theme.colors.warningCritical,
    },
    sheetCancelActionText: {
        color: theme.colors.warningCritical,
        fontSize: 14,
        fontWeight: '600',
    },
    sheetCancelActionTextConfirm: {
        color: '#FFFFFF',
    },
    sheetDoneAction: {
        paddingHorizontal: 18,
        height: 40,
        borderRadius: 12,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.colors.textLink,
    },
    sheetDoneActionText: {
        color: '#FFFFFF',
        fontSize: 14,
        fontWeight: '600',
    },
}));
