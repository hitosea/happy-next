import React from 'react';
import { View, Pressable, ActivityIndicator } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Ionicons } from '@expo/vector-icons';
import type { AccountQuotaSnapshot, AccountQuotaWindow, UsageProvider } from 'happy-wire';
import { Text } from '@/components/StyledText';
import { sheetFill } from '@/components/glassSheet';
import { t } from '@/text';
import {
    formatProviderDisplayName,
    formatQuotaBalance,
    formatQuotaResetTime,
    getQuotaErrorDisplayMeta,
    getWindowSeverity,
    groupQuotaWindows,
} from './accountQuotaFormatting';

export interface AccountQuotaCardProps {
    provider: UsageProvider;
    snapshot: AccountQuotaSnapshot | null;
    loading?: boolean;
    refreshing?: boolean;
    onRefresh?: () => void;
    compact?: boolean;
    /** Omit outer card chrome/padding when rendered directly inside a modal surface. */
    embedded?: boolean;
    subtitle?: string | null;
}

const stylesheet = StyleSheet.create((theme) => ({
    card: {
        backgroundColor: theme.colors.surface,
        borderRadius: 14,
        padding: 16,
        gap: 14,
        borderWidth: 1,
        borderColor: theme.colors.divider,
    },
    cardCompact: {
        padding: 14,
        gap: 12,
    },
    cardEmbedded: {
        backgroundColor: 'transparent',
        borderRadius: 0,
        borderWidth: 0,
        padding: 0,
        gap: 14,
    },
    headerRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
    },
    headerLeft: {
        flex: 1,
        minWidth: 0,
        gap: 4,
    },
    titleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: 8,
    },
    providerName: {
        fontSize: 16,
        fontWeight: '700',
        color: theme.colors.text,
    },
    planBadge: {
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: 999,
        backgroundColor: theme.colors.surfaceHigh,
        borderWidth: 1,
        borderColor: theme.colors.divider,
    },
    planBadgeText: {
        fontSize: 11,
        fontWeight: '600',
        color: theme.colors.textSecondary,
    },
    accountLabel: {
        fontSize: 12,
        color: theme.colors.textSecondary,
    },
    refreshButton: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        backgroundColor: theme.colors.surfaceHigh,
        borderWidth: 1,
        borderColor: theme.colors.divider,
    },
    refreshButtonPressed: {
        opacity: 0.7,
    },
    refreshButtonText: {
        fontSize: 12,
        fontWeight: '600',
        color: theme.colors.text,
    },
    loadingBox: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 10,
        paddingVertical: 20,
    },
    loadingText: {
        fontSize: 13,
        color: theme.colors.textSecondary,
    },
    groupBlock: {
        gap: 10,
    },
    groupTitle: {
        fontSize: 12,
        fontWeight: '700',
        textTransform: 'uppercase',
        letterSpacing: 0.4,
        color: theme.colors.textSecondary,
    },
    windowItem: {
        gap: 6,
    },
    windowHeader: {
        flexDirection: 'row',
        alignItems: 'baseline',
        justifyContent: 'space-between',
        gap: 8,
    },
    windowLabel: {
        fontSize: 14,
        fontWeight: '600',
        color: theme.colors.text,
        flexShrink: 1,
    },
    windowPercent: {
        fontSize: 13,
        fontWeight: '600',
        color: theme.colors.textSecondary,
    },
    track: {
        height: 8,
        borderRadius: 4,
        backgroundColor: theme.colors.surfaceHigh,
        overflow: 'hidden',
    },
    fill: {
        height: '100%',
        borderRadius: 4,
    },
    windowFooter: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: 6,
    },
    windowMetaText: {
        fontSize: 12,
        color: theme.colors.textSecondary,
    },
    balanceBox: {
        padding: 12,
        borderRadius: 10,
        backgroundColor: theme.colors.surfaceHigh,
        gap: 8,
    },
    balanceHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    balanceTitle: {
        fontSize: 12,
        fontWeight: '600',
        color: theme.colors.textSecondary,
    },
    balancePrimary: {
        fontSize: 18,
        fontWeight: '700',
        color: theme.colors.text,
    },
    balanceDetailsRow: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 12,
    },
    balanceDetailText: {
        fontSize: 12,
        color: theme.colors.textSecondary,
    },
    sessionContextBox: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: 8,
        paddingTop: 10,
        borderTopWidth: 1,
        borderTopColor: theme.colors.divider,
    },
    sessionContextText: {
        fontSize: 12,
        color: theme.colors.textSecondary,
    },
    errorBox: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 10,
        padding: 12,
        borderRadius: 10,
        backgroundColor: theme.colors.surfaceHigh,
        borderWidth: 1,
        borderColor: theme.colors.divider,
    },
    errorTextWrap: {
        flex: 1,
        gap: 4,
    },
    errorTitle: {
        fontSize: 14,
        fontWeight: '600',
        color: theme.colors.text,
    },
    errorMessage: {
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.textSecondary,
    },
    emptyBox: {
        paddingVertical: 10,
    },
    emptyText: {
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.textSecondary,
    },
    footerRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingTop: 8,
        borderTopWidth: 1,
        borderTopColor: theme.colors.divider,
    },
    footerText: {
        fontSize: 11,
        color: theme.colors.textSecondary,
    },
    cachedPill: {
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 6,
        backgroundColor: theme.colors.surfaceHigh,
    },
    cachedPillText: {
        fontSize: 10,
        fontWeight: '600',
        color: theme.colors.textSecondary,
    },
}));

function formatUpdatedClock(timestampMs: number): string {
    const date = new Date(timestampMs);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export const AccountQuotaCard: React.FC<AccountQuotaCardProps> = ({
    provider,
    snapshot,
    loading = false,
    refreshing = false,
    onRefresh,
    compact = false,
    embedded = false,
    subtitle,
}) => {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const controlFill = embedded ? sheetFill(theme.colors.surface) : theme.colors.surfaceHigh;

    const effectiveProvider = snapshot?.provider ?? provider;
    const providerLabel = formatProviderDisplayName(effectiveProvider);
    const groupedWindows = React.useMemo(
        () => groupQuotaWindows(snapshot?.windows ?? []),
        [snapshot?.windows],
    );

    const resolveBarColor = (win: AccountQuotaWindow): string => {
        const severity = getWindowSeverity(win.usedPercent, win.status);
        if (severity === 'danger') return theme.colors.status.error;
        if (severity === 'warning') return theme.colors.status.connecting;
        return theme.colors.status.connected;
    };

    const renderWindow = (win: AccountQuotaWindow, index: number) => {
        const reset = formatQuotaResetTime(win.resetsAt);
        const barColor = resolveBarColor(win);
        const fillWidth = `${Math.max(0, Math.min(100, win.usedPercent))}%` as const;
        return (
            <View key={win.id ?? `${win.label}-${index}`} style={styles.windowItem}>
                <View style={styles.windowHeader}>
                    <Text style={styles.windowLabel}>{win.label}</Text>
                    <Text style={styles.windowPercent}>
                        {t('accountQuota.usedPercent', { percent: win.usedPercent })}
                        {' · '}
                        {t('accountQuota.remainingPercent', { percent: win.remainingPercent })}
                    </Text>
                </View>
                <View style={styles.track}>
                    <View style={[styles.fill, { width: fillWidth, backgroundColor: barColor }]} />
                </View>
                <View style={styles.windowFooter}>
                    {win.usedText && win.limitText ? (
                        <Text style={styles.windowMetaText}>
                            {win.usedText} / {win.limitText}
                        </Text>
                    ) : null}
                    {reset ? (
                        <Text style={styles.windowMetaText}>
                            {t('accountQuota.resetsIn', { relative: reset.relative, absolute: reset.absolute })}
                        </Text>
                    ) : null}
                </View>
            </View>
        );
    };

    const renderBalance = () => {
        if (!snapshot?.balance) return null;
        const formatted = formatQuotaBalance(snapshot.balance);
        const detailLabelMap = {
            granted: t('accountQuota.balanceGranted'),
            toppedUp: t('accountQuota.balanceToppedUp'),
            resetCredits: t('accountQuota.resetCredits'),
            status: '',
        };
        return (
            <View style={[styles.balanceBox, { backgroundColor: controlFill }]}>
                <View style={styles.balanceHeader}>
                    <Text style={styles.balanceTitle}>{t('accountQuota.balanceTitle')}</Text>
                    <Text style={styles.balancePrimary}>{formatted.primary}</Text>
                </View>
                {formatted.details.length > 0 && (
                    <View style={styles.balanceDetailsRow}>
                        {formatted.details.map((detail) => (
                            <Text key={detail.label} style={styles.balanceDetailText}>
                                {detailLabelMap[detail.label]}: {detail.value}
                            </Text>
                        ))}
                    </View>
                )}
            </View>
        );
    };

    const renderError = () => {
        if (!snapshot?.errorKind) return null;
        const meta = getQuotaErrorDisplayMeta(snapshot.errorKind);
        const iconColor = meta.tone === 'error'
            ? theme.colors.status.error
            : meta.tone === 'warning'
                ? theme.colors.status.connecting
                : theme.colors.textSecondary;

        return (
            <View style={[styles.errorBox, { backgroundColor: controlFill }]}>
                <Ionicons name={meta.icon} size={20} color={iconColor} style={{ marginTop: 1 }} />
                <View style={styles.errorTextWrap}>
                    <Text style={styles.errorTitle}>{t(meta.translationKey)}</Text>
                    {snapshot.errorMessage ? (
                        <Text style={styles.errorMessage}>{snapshot.errorMessage}</Text>
                    ) : null}
                </View>
            </View>
        );
    };

    const renderSessionContext = () => {
        const ctx = snapshot?.sessionContext;
        if (!ctx) return null;
        const hasCost = typeof ctx.totalCostUsd === 'number';
        const hasTokens = typeof ctx.totalTokens === 'number' && ctx.totalTokens > 0;
        if (!hasCost && !hasTokens) return null;
        return (
            <View style={styles.sessionContextBox}>
                <Text style={styles.sessionContextText}>{t('accountQuota.sessionContextTitle')}</Text>
                <View style={{ flexDirection: 'row', gap: 12 }}>
                    {hasCost && (
                        <Text style={styles.sessionContextText}>
                            {t('accountQuota.sessionCost')}: ${ctx.totalCostUsd!.toFixed(4)}
                        </Text>
                    )}
                    {hasTokens && (
                        <Text style={styles.sessionContextText}>
                            {t('accountQuota.sessionTokens')}: {ctx.totalTokens!.toLocaleString()}
                        </Text>
                    )}
                </View>
            </View>
        );
    };

    const showLoading = loading && !snapshot;
    const hasContent = Boolean(snapshot && (snapshot.windows.length > 0 || snapshot.balance || snapshot.errorKind));

    return (
        <View style={embedded ? styles.cardEmbedded : [styles.card, compact && styles.cardCompact]}>
            <View style={styles.headerRow}>
                <View style={styles.headerLeft}>
                    <View style={styles.titleRow}>
                        <Text style={styles.providerName}>{providerLabel}</Text>
                        {snapshot?.planType ? (
                            <View style={[styles.planBadge, { backgroundColor: controlFill }]}>
                                <Text style={styles.planBadgeText}>{snapshot.planType}</Text>
                            </View>
                        ) : null}
                    </View>
                    {(snapshot?.accountLabel || subtitle) ? (
                        <Text style={styles.accountLabel} numberOfLines={1}>
                            {snapshot?.accountLabel || subtitle}
                        </Text>
                    ) : null}
                </View>
                {onRefresh ? (
                    <Pressable
                        onPress={onRefresh}
                        disabled={loading || refreshing}
                        style={({ pressed }) => [
                            styles.refreshButton,
                            { backgroundColor: controlFill },
                            (pressed || loading || refreshing) && styles.refreshButtonPressed,
                        ]}
                    >
                        {refreshing ? (
                            <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                        ) : (
                            <Ionicons name="refresh-outline" size={14} color={theme.colors.text} />
                        )}
                        <Text style={styles.refreshButtonText}>
                            {refreshing ? t('accountQuota.refreshing') : t('accountQuota.refresh')}
                        </Text>
                    </Pressable>
                ) : null}
            </View>

            {showLoading ? (
                <View style={styles.loadingBox}>
                    <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                    <Text style={styles.loadingText}>{t('accountQuota.loading')}</Text>
                </View>
            ) : snapshot ? (
                <>
                    {renderError()}
                    {groupedWindows.map((section, sectionIdx) => (
                        <View key={section.group ?? `default-${sectionIdx}`} style={styles.groupBlock}>
                            {section.group ? (
                                <Text style={styles.groupTitle}>{section.group}</Text>
                            ) : null}
                            {section.windows.map(renderWindow)}
                        </View>
                    ))}
                    {renderBalance()}
                    {!hasContent ? (
                        <View style={styles.emptyBox}>
                            <Text style={styles.emptyText}>{t('accountQuota.noWindowsYet')}</Text>
                        </View>
                    ) : null}
                    {renderSessionContext()}
                    <View style={styles.footerRow}>
                        <Text style={styles.footerText}>
                            {t('accountQuota.updatedAt', { time: formatUpdatedClock(snapshot.updatedAt) })}
                        </Text>
                        {snapshot.cached ? (
                            <View style={[styles.cachedPill, { backgroundColor: controlFill }]}>
                                <Text style={styles.cachedPillText}>{t('accountQuota.cached')}</Text>
                            </View>
                        ) : null}
                    </View>
                </>
            ) : null}
        </View>
    );
};
