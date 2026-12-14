import * as React from 'react';
import {
    Keyboard,
    Platform,
    Pressable,
    ScrollView,
    Text,
    View,
    useWindowDimensions,
} from 'react-native';
import { BottomSheetModal, BottomSheetScrollView, BottomSheetView } from '@gorhom/bottom-sheet';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { AppBottomSheet } from '@/components/AppBottomSheet';
import { sheetFill, sheetSafeAreaBottom } from '@/components/glassSheet';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import {
    formatTokenCountCompact,
    formatTokenCountExact,
    type ContextDiagnosticsSnapshot,
} from '@/utils/contextDiagnostics';

export interface ContextDiagnosticsSheetProps {
    visible: boolean;
    snapshot: ContextDiagnosticsSnapshot | null;
    agentName: string;
    onClose: () => void;
}

function SheetContent({ children, bottomPadding, maxHeight }: {
    children: React.ReactNode;
    bottomPadding: number;
    maxHeight: number;
}) {
    const contentContainerStyle = [styles.bodyContent, { paddingBottom: bottomPadding }];
    if (Platform.OS === 'web') {
        return (
            <BottomSheetView>
                <ScrollView
                    style={{ maxHeight }}
                    contentContainerStyle={contentContainerStyle}
                    keyboardShouldPersistTaps="handled"
                >
                    {children}
                </ScrollView>
            </BottomSheetView>
        );
    }
    return (
        <BottomSheetScrollView
            contentContainerStyle={contentContainerStyle}
            keyboardShouldPersistTaps="handled"
        >
            {children}
        </BottomSheetScrollView>
    );
}

export const ContextDiagnosticsSheet = React.memo(({
    visible,
    snapshot,
    agentName,
    onClose,
}: ContextDiagnosticsSheetProps) => {
    const { theme } = useUnistyles();
    const safeArea = useSafeAreaInsets();
    const { height: windowHeight } = useWindowDimensions();
    const sheetRef = React.useRef<BottomSheetModal>(null);
    const presentedRef = React.useRef(false);

    const shouldPresent = visible && Boolean(snapshot);

    React.useEffect(() => {
        if (shouldPresent && !presentedRef.current) {
            presentedRef.current = true;
            Keyboard.dismiss();
            sheetRef.current?.present();
        } else if (!shouldPresent && presentedRef.current) {
            presentedRef.current = false;
            sheetRef.current?.dismiss();
        }
    }, [shouldPresent]);

    const handleDismiss = React.useCallback(() => {
        if (!presentedRef.current) return;
        presentedRef.current = false;
        onClose();
    }, [onClose]);

    const handleClosePress = React.useCallback(() => {
        sheetRef.current?.dismiss();
    }, []);

    const barColor = snapshot
        ? snapshot.usageLevel === 'critical'
            ? theme.colors.status.error
            : snapshot.usageLevel === 'warning'
                ? theme.colors.warning
                : theme.colors.textLink
        : theme.colors.textLink;

    const compactStatusText = snapshot
        ? snapshot.compactSupport === 'unsupported'
            ? t('session.contextCard.compactUnsupported')
            : snapshot.compactionCount > 0
                ? t('session.contextCard.compactedCount', { count: snapshot.compactionCount })
                : snapshot.isNearCompactThreshold
                    ? t('session.contextCard.compactRecommended')
                    : t('session.contextCard.compactReady')
        : '';

    const cacheStatusText = snapshot
        ? snapshot.cacheHitPercent !== null
            ? t('session.contextCard.cacheHitSummary', {
                percent: `${snapshot.cacheHitPercent}%`,
                read: formatTokenCountCompact(snapshot.cacheRead),
                write: formatTokenCountCompact(snapshot.cacheCreation),
            })
            : t('session.contextCard.cacheNone')
        : '';

    const modelSummary = snapshot
        ? [
            snapshot.effectiveModelLabel,
            snapshot.effectiveEffortLabel,
            snapshot.fastMode ? 'Fast' : null,
        ].filter(Boolean).join(' · ')
        : '';

    const surfaceFill = sheetFill(theme.colors.surface);

    return (
        <AppBottomSheet
            ref={sheetRef}
            enableDynamicSizing
            onDismiss={handleDismiss}
        >
            <SheetContent
                bottomPadding={sheetSafeAreaBottom(safeArea.bottom) + 16}
                maxHeight={Math.max(0, windowHeight - safeArea.top - 48)}
            >
                {snapshot ? (
                    <>
                        <View style={styles.header}>
                            <View style={styles.headerLeft}>
                                <Ionicons
                                    name="analytics-outline"
                                    size={18}
                                    color={theme.colors.textLink}
                                />
                                <Text style={styles.title}>{t('session.contextCard.title')}</Text>
                            </View>
                            <Pressable
                                onPress={handleClosePress}
                                hitSlop={10}
                                accessibilityRole="button"
                                accessibilityLabel={t('common.cancel')}
                                style={({ pressed }) => [
                                    styles.closeButton,
                                    { backgroundColor: surfaceFill },
                                    pressed && styles.pressed,
                                ]}
                            >
                                <Ionicons name="close" size={18} color={theme.colors.textSecondary} />
                            </Pressable>
                        </View>

                        <View style={[styles.heroBlock, { backgroundColor: surfaceFill }]}>
                            <View style={styles.heroRow}>
                                <Text style={styles.heroUsed}>
                                    {formatTokenCountExact(snapshot.usedTokens)}
                                </Text>
                                <Text style={styles.heroWindow}>
                                    {' / '}
                                    {formatTokenCountExact(snapshot.windowTokens)}
                                </Text>
                            </View>
                            <View style={styles.progressTrack}>
                                <View
                                    style={[
                                        styles.progressFill,
                                        {
                                            width: `${Math.min(100, Math.max(snapshot.usedTokens > 0 ? 2 : 0, snapshot.usedPercent))}%`,
                                            backgroundColor: barColor,
                                        },
                                    ]}
                                />
                            </View>
                            <View style={styles.heroMetaRow}>
                                <Text style={[styles.heroPercent, { color: barColor }]}>
                                    {t('session.contextCard.remainingPercent', { percent: `${snapshot.remainingPercent}%` })}
                                </Text>
                                <Text style={styles.heroSubtext}>
                                    {t('session.contextCard.remainingTokens', {
                                        tokens: formatTokenCountCompact(snapshot.remainingTokens),
                                    })}
                                </Text>
                            </View>
                            {!snapshot.hasUsageData && (
                                <Text style={styles.noDataHint}>
                                    {t('session.contextCard.noUsageYet')}
                                </Text>
                            )}
                        </View>

                        <View style={[styles.rowsContainer, { backgroundColor: surfaceFill }]}>
                            <DiagnosticRow
                                label={t('session.contextCard.agentLabel')}
                                value={agentName}
                            />
                            <DiagnosticRow
                                label={t('session.contextCard.modelLabel')}
                                value={modelSummary}
                            />
                            <DiagnosticRow
                                label={t('session.contextCard.tokensBreakdownLabel')}
                                value={t('session.contextCard.tokensBreakdownValue', {
                                    input: formatTokenCountCompact(snapshot.inputTokens),
                                    output: formatTokenCountCompact(snapshot.outputTokens),
                                })}
                            />
                            <DiagnosticRow
                                label={t('session.contextCard.cacheLabel')}
                                value={cacheStatusText}
                            />
                            <DiagnosticRow
                                label={t('session.contextCard.compactionLabel')}
                                value={compactStatusText}
                                isLast
                            />
                        </View>

                        <Text style={styles.footerNote}>
                            {t('session.contextCard.localOnlyHint')}
                        </Text>
                    </>
                ) : null}
            </SheetContent>
        </AppBottomSheet>
    );
});

function DiagnosticRow({ label, value, isLast }: { label: string; value: string; isLast?: boolean }) {
    return (
        <View style={[styles.row, !isLast && styles.rowDivider]}>
            <Text style={styles.rowLabel}>{label}</Text>
            <Text style={styles.rowValue} numberOfLines={2}>{value}</Text>
        </View>
    );
}

const styles = StyleSheet.create((theme) => ({
    bodyContent: {
        paddingHorizontal: 18,
        paddingTop: 4,
        gap: 14,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
    },
    headerLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    title: {
        fontSize: 16,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    closeButton: {
        width: 30,
        height: 30,
        borderRadius: 15,
        alignItems: 'center',
        justifyContent: 'center',
    },
    pressed: {
        opacity: 0.7,
    },
    heroBlock: {
        borderRadius: 12,
        padding: 14,
        gap: 8,
    },
    heroRow: {
        flexDirection: 'row',
        alignItems: 'baseline',
        flexWrap: 'wrap',
    },
    heroUsed: {
        fontSize: 20,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    heroWindow: {
        fontSize: 14,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    progressTrack: {
        height: 8,
        borderRadius: 4,
        backgroundColor: theme.colors.surfaceHighest,
        overflow: 'hidden',
    },
    progressFill: {
        height: '100%',
        borderRadius: 4,
    },
    heroMetaRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
    },
    heroPercent: {
        fontSize: 13,
        ...Typography.default('semiBold'),
    },
    heroSubtext: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    noDataHint: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    rowsContainer: {
        borderRadius: 12,
        paddingHorizontal: 14,
    },
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingVertical: 10,
        gap: 12,
    },
    rowDivider: {
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    rowLabel: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        flexShrink: 0,
        ...Typography.default(),
    },
    rowValue: {
        fontSize: 13,
        color: theme.colors.text,
        textAlign: 'right',
        flexShrink: 1,
        ...Typography.default('semiBold'),
    },
    footerNote: {
        fontSize: 11,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        ...Typography.default(),
    },
}));
