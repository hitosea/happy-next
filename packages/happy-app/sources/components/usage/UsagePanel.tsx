import React, { useState, useEffect, useCallback, useRef } from 'react';
import { View, ActivityIndicator, ScrollView, Pressable } from 'react-native';
import type { UsageProvider } from 'happy-wire';
import { Text } from '@/components/StyledText';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useAuth } from '@/auth/AuthContext';
import { ItemGroup } from '@/components/ItemGroup';
import { UsageChart } from './UsageChart';
import { UsageBar } from './UsageBar';
import { UsagePeriodNavigator } from './UsagePeriodNavigator';
import {
    clampUsageDay,
    clampUsageMonth,
    parseUsageDayTimestamp,
    parseUsageMonthTimestamp,
    startOfLocalDay,
    startOfLocalMonth,
    startOfLocalYear,
    type UsageTimePeriod,
} from './usageDateUtils';
import {
    buildUsageCacheKey,
    getCachedUsage,
    setCachedUsage,
    type UsageTotals,
} from './usageQueryCache';
import { getUsageForPeriod, calculateTotals, UsageDataPoint } from '@/sync/apiUsage';
import { machineSyncUsageNow } from '@/sync/ops';
import { storage } from '@/sync/storage';
import { isMachineOnline } from '@/utils/machineUtils';
import { Ionicons } from '@expo/vector-icons';
import { HappyError } from '@/utils/errors';
import { t } from '@/text';

type TimePeriod = UsageTimePeriod;

type ProviderFilter = 'all' | UsageProvider;

const PROVIDER_FILTERS: readonly ProviderFilter[] = [
    'all',
    'claude',
    'codex',
    'antigravity',
    'deepseek',
    'qoder',
    'gemini',
];

const styles = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
    },
    periodSelector: {
        flexDirection: 'row',
        paddingHorizontal: 16,
        paddingTop: 16,
        gap: 6,
    },
    periodButton: {
        flex: 1,
        paddingVertical: 8,
        paddingHorizontal: 6,
        borderRadius: 8,
        backgroundColor: theme.colors.surface,
        alignItems: 'center',
        justifyContent: 'center',
    },
    periodButtonActive: {
        backgroundColor: '#007AFF',
    },
    periodText: {
        fontSize: 13,
        color: theme.colors.text,
        fontWeight: '500',
    },
    periodTextActive: {
        color: '#FFFFFF',
    },
    providerSelectorScroll: {
        flexGrow: 0,
        flexShrink: 0,
        marginTop: 16,
    },
    providerSelector: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 16,
        gap: 8,
    },
    providerButton: {
        paddingVertical: 4,
        paddingHorizontal: 10,
        borderRadius: 12,
        backgroundColor: 'transparent',
        borderWidth: 1,
        borderColor: theme.colors.divider,
    },
    providerButtonActive: {
        backgroundColor: theme.colors.text,
        borderColor: theme.colors.text,
    },
    providerText: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        fontWeight: '500',
    },
    providerTextActive: {
        color: theme.colors.groupped.background,
    },
    statsContainer: {
        padding: 16,
        backgroundColor: theme.colors.surface,
        margin: 16,
        borderRadius: 12,
        gap: 10,
    },
    statRow: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
    },
    statLabel: {
        fontSize: 16,
        color: theme.colors.text,
    },
    statValue: {
        fontSize: 20,
        fontWeight: '700',
        color: theme.colors.text,
    },
    statSubLabel: {
        fontSize: 13,
        color: theme.colors.textSecondary,
    },
    statSubValue: {
        fontSize: 14,
        fontWeight: '600',
        color: theme.colors.textSecondary,
    },
    statDivider: {
        height: 1,
        backgroundColor: theme.colors.divider,
        opacity: 0.6,
    },
    chartSection: {
        marginTop: 16,
    },
    sectionTitle: {
        fontSize: 18,
        fontWeight: '600',
        color: theme.colors.text,
        marginHorizontal: 16,
        marginBottom: 8,
    },
    loadingContainer: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        padding: 32,
    },
    errorContainer: {
        padding: 32,
        alignItems: 'center',
    },
    errorText: {
        fontSize: 14,
        color: theme.colors.status.error,
        textAlign: 'center',
    },
}));

async function triggerOnlineMachinesUsageSync(timeoutMs = 3000): Promise<boolean> {
    const machines = Object.values(storage.getState().machines);
    const onlineIds = machines.filter((m) => isMachineOnline(m)).map((m) => m.id);
    if (onlineIds.length === 0) return false;

    const results = await Promise.all(
        onlineIds.map((machineId) => machineSyncUsageNow(machineId, timeoutMs)),
    );
    return results.some((res) => res !== null && res.uploadedBuckets > 0);
}

export interface UsagePanelProps {
    sessionId?: string;
    /** Increment to trigger a full machine sync + data reload (e.g. from pull-to-refresh). */
    refreshNonce?: number;
    onRefreshComplete?: () => void;
}

export const UsagePanel: React.FC<UsagePanelProps> = ({
    sessionId,
    refreshNonce = 0,
    onRefreshComplete,
}) => {
    const { theme } = useUnistyles();
    const auth = useAuth();
    const [period, setPeriod] = useState<TimePeriod>('7days');
    const [selectedDate, setSelectedDate] = useState<Date>(() => startOfLocalDay(new Date()));
    const [selectedMonth, setSelectedMonth] = useState<Date>(() => startOfLocalMonth(new Date()));
    const [selectedYear, setSelectedYear] = useState<Date>(() => startOfLocalYear(new Date()));
    const [provider, setProvider] = useState<ProviderFilter>('all');
    const [errorState, setErrorState] = useState<{ key: string; message: string } | null>(null);

    const activePeriodTimestamp =
        period === 'today'
            ? selectedDate.getTime()
            : period === 'month'
              ? selectedMonth.getTime()
              : period === 'year'
                ? selectedYear.getTime()
                : 0;
    const ownerToken = auth.credentials?.token;
    const cacheKey = buildUsageCacheKey({
        sessionId,
        provider,
        period,
        activePeriodTimestamp,
    });

    const [loadedResult, setLoadedResult] = useState<{
        key: string;
        points: UsageDataPoint[];
        totals: UsageTotals;
    } | null>(null);

    const requestSeqRef = useRef(0);
    const lastRefreshNonceRef = useRef(refreshNonce);

    const fetchUsage = useCallback(async (opts: { silent?: boolean } = {}) => {
        if (!auth.credentials) {
            setErrorState({ key: cacheKey, message: 'Not authenticated' });
            return;
        }

        const token = auth.credentials.token;
        const hasCachedData = getCachedUsage(token, cacheKey) !== null;
        const isSilent = Boolean(opts.silent || hasCachedData);

        const seq = ++requestSeqRef.current;
        setErrorState((prev) => (prev && prev.key === cacheKey ? null : prev));

        try {
            const providers: UsageProvider[] | undefined = provider === 'all' ? undefined : [provider];
            const queryDate =
                period === 'today' || period === 'month' || period === 'year'
                    ? new Date(activePeriodTimestamp)
                    : undefined;
            const response = await getUsageForPeriod(auth.credentials, period, sessionId, providers, queryDate);
            const points = response.usage || [];
            const computedTotals = calculateTotals(points);
            setCachedUsage(token, cacheKey, { points, totals: computedTotals });
            if (seq !== requestSeqRef.current) return;
            setLoadedResult({
                key: cacheKey,
                points,
                totals: computedTotals,
            });
        } catch (err) {
            if (seq !== requestSeqRef.current) return;
            console.error('Failed to load usage data:', err);
            if (!isSilent) {
                const message = err instanceof HappyError ? err.message : 'Failed to load usage data';
                setErrorState({ key: cacheKey, message });
            }
        }
    }, [auth.credentials, cacheKey, period, activePeriodTimestamp, provider, sessionId]);

    const fetchUsageRef = useRef(fetchUsage);
    fetchUsageRef.current = fetchUsage;

    const onRefreshCompleteRef = useRef(onRefreshComplete);
    onRefreshCompleteRef.current = onRefreshComplete;

    // Invalidate any in-flight fetch callbacks on unmount
    useEffect(() => {
        return () => {
            requestSeqRef.current += 1;
        };
    }, []);

    // Fetch whenever period, provider, or sessionId changes
    useEffect(() => {
        void fetchUsage();
    }, [fetchUsage]);

    // On initial mount (account-wide view), trigger a background sync on online machines;
    // if any machine uploads fresh buckets, silently refresh the currently selected view.
    useEffect(() => {
        if (sessionId || !auth.credentials) return;
        let cancelled = false;
        void triggerOnlineMachinesUsageSync(3000).then((hasNewData) => {
            if (!cancelled && hasNewData) {
                void fetchUsageRef.current({ silent: true });
            }
        });
        return () => {
            cancelled = true;
        };
    }, [sessionId, auth.credentials]);

    // Handle explicit pull-to-refresh from parent ScrollView
    useEffect(() => {
        if (refreshNonce === lastRefreshNonceRef.current) return;
        lastRefreshNonceRef.current = refreshNonce;

        let cancelled = false;
        (async () => {
            try {
                if (!sessionId) {
                    await triggerOnlineMachinesUsageSync(4000);
                }
                if (!cancelled) {
                    await fetchUsageRef.current({ silent: true });
                }
            } finally {
                if (!cancelled) {
                    onRefreshCompleteRef.current?.();
                }
            }
        })();

        return () => {
            cancelled = true;
        };
    }, [refreshNonce, sessionId]);

    const formatTokens = (tokens: number): string => {
        if (tokens >= 1000000) {
            return `${(tokens / 1000000).toFixed(2)}M`;
        } else if (tokens >= 1000) {
            return `${(tokens / 1000).toFixed(1)}K`;
        }
        return tokens.toLocaleString();
    };

    const periodLabels: Record<TimePeriod, string> = {
        today: t('usage.today'),
        '7days': t('usage.short7Days'),
        '30days': t('usage.short30Days'),
        month: t('usage.byMonth'),
        year: t('usage.byYear'),
    };

    const TOKEN_TYPE_LABELS: Record<string, string> = {
        input: t('usage.tokenInput'),
        output: t('usage.tokenOutput'),
        cache_read: t('usage.tokenCacheRead'),
        cache_creation: t('usage.tokenCacheCreation'),
        reasoning: t('usage.tokenReasoning'),
    };

    const cachedForKey = getCachedUsage(ownerToken, cacheKey);
    const activeResult =
        loadedResult && loadedResult.key === cacheKey
            ? loadedResult
            : cachedForKey
              ? { key: cacheKey, ...cachedForKey }
              : null;

    const usageData = activeResult?.points ?? [];
    const totals = activeResult?.totals ?? {
        totalTokens: 0,
        tokensByType: {} as Record<string, number>,
    };

    // Get top token types by usage (filter out zero rows so empty categories don't clutter)
    const topTypes = Object.entries(totals.tokensByType)
        .filter(([, count]) => count > 0)
        .sort(([, a], [, b]) => b - a)
        .slice(0, 5);

    const maxTypeTokens = Math.max(...topTypes.map(([, v]) => v), 1);

    const cacheRead = totals.tokensByType.cache_read || 0;
    const cacheCreation = totals.tokensByType.cache_creation || 0;
    const uncachedInput = totals.tokensByType.input || 0;
    const nonCacheTokens = Math.max(0, totals.totalTokens - cacheRead);
    const totalInputSide = uncachedInput + cacheCreation + cacheRead;
    const cacheHitPercent = totalInputSide > 0 ? Math.round((cacheRead / totalInputSide) * 100) : null;

    const handleSelectPeriod = useCallback(
        (nextPeriod: TimePeriod) => {
            if (nextPeriod === 'today') {
                setSelectedDate(startOfLocalDay(new Date()));
            } else if (nextPeriod === 'month' && period === 'month') {
                setSelectedMonth(startOfLocalMonth(new Date()));
            } else if (nextPeriod === 'year' && period === 'year') {
                setSelectedYear(startOfLocalYear(new Date()));
            }
            setPeriod(nextPeriod);
        },
        [period],
    );

    const handleDayBarPress = useCallback((point: UsageDataPoint) => {
        setSelectedDate(clampUsageDay(parseUsageDayTimestamp(point.timestamp)));
        setPeriod('today');
    }, []);

    const handleMonthBarPress = useCallback((point: UsageDataPoint) => {
        setSelectedMonth(clampUsageMonth(parseUsageMonthTimestamp(point.timestamp)));
        setPeriod('month');
    }, []);

    const activeError = errorState && errorState.key === cacheKey ? errorState.message : null;
    const showLoading = activeResult === null && !activeError && Boolean(auth.credentials);
    const isEmpty = !showLoading && !activeError && activeResult !== null && totals.totalTokens === 0 && usageData.length === 0;

    return (
        <View style={styles.container}>
            {/* Period Selector - always visible */}
            <View style={styles.periodSelector}>
                {(['today', '7days', '30days', 'month', 'year'] as TimePeriod[]).map((p) => (
                    <Pressable
                        key={p}
                        style={[styles.periodButton, period === p && styles.periodButtonActive]}
                        onPress={() => handleSelectPeriod(p)}
                    >
                        <Text
                            style={[styles.periodText, period === p && styles.periodTextActive]}
                            numberOfLines={1}
                        >
                            {periodLabels[p]}
                        </Text>
                    </Pressable>
                ))}
            </View>

            {/* Provider Selector */}
            <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                nestedScrollEnabled
                style={styles.providerSelectorScroll}
                contentContainerStyle={styles.providerSelector}
            >
                {PROVIDER_FILTERS.map((p) => (
                    <Pressable
                        key={p}
                        style={[styles.providerButton, provider === p && styles.providerButtonActive]}
                        onPress={() => setProvider(p)}
                    >
                        <Text style={[styles.providerText, provider === p && styles.providerTextActive]}>
                            {t(`usage.${p === 'all' ? 'allProviders' : p === 'claude' ? 'claudeCode' : p}`)}
                        </Text>
                    </Pressable>
                ))}
            </ScrollView>

            {/* Period Navigator - always visible in day/month/year views so empty periods stay navigable */}
            {period === 'today' && (
                <UsagePeriodNavigator
                    mode="day"
                    date={selectedDate}
                    onChange={setSelectedDate}
                />
            )}
            {period === 'month' && (
                <UsagePeriodNavigator
                    mode="month"
                    date={selectedMonth}
                    onChange={setSelectedMonth}
                />
            )}
            {period === 'year' && (
                <UsagePeriodNavigator
                    mode="year"
                    date={selectedYear}
                    onChange={setSelectedYear}
                />
            )}

            {showLoading ? (
                <View style={styles.loadingContainer}>
                    <ActivityIndicator size="large" color="#007AFF" />
                </View>
            ) : activeError ? (
                <View style={styles.errorContainer}>
                    <Ionicons name="alert-circle-outline" size={48} color={theme.colors.status.error} />
                    <Text style={styles.errorText}>{activeError}</Text>
                </View>
            ) : isEmpty ? (
                <View style={styles.loadingContainer}>
                    <Ionicons name="analytics-outline" size={48} color={theme.colors.textSecondary} />
                    <Text style={[styles.errorText, { color: theme.colors.textSecondary, marginTop: 12 }]}>
                        {t('usage.noData')}
                    </Text>
                </View>
            ) : (<>

            {/* Summary Stats */}
            <View style={styles.statsContainer}>
                <View style={styles.statRow}>
                    <Text style={styles.statLabel}>{t('usage.totalTokens')}</Text>
                    <Text style={styles.statValue}>{formatTokens(totals.totalTokens)}</Text>
                </View>
                {cacheRead > 0 && (
                    <>
                        <View style={styles.statDivider} />
                        <View style={styles.statRow}>
                            <Text style={styles.statSubLabel}>{t('usage.nonCacheTokens')}</Text>
                            <Text style={styles.statSubValue}>{formatTokens(nonCacheTokens)}</Text>
                        </View>
                        {cacheHitPercent !== null && (
                            <View style={styles.statRow}>
                                <Text style={styles.statSubLabel}>{t('usage.cacheHitRate')}</Text>
                                <Text style={styles.statSubValue}>{cacheHitPercent}%</Text>
                            </View>
                        )}
                    </>
                )}
            </View>

            {/* Usage Chart */}
            {usageData.length > 0 && (
                <View style={styles.chartSection}>
                    <Text style={styles.sectionTitle}>{t('usage.usageOverTime')}</Text>

                    <UsageChart
                        data={usageData}
                        height={180}
                        groupBy={period === 'today' ? 'hour' : period === 'year' ? 'month' : 'day'}
                        onBarPress={
                            period === 'today'
                                ? undefined
                                : period === 'year'
                                  ? handleMonthBarPress
                                  : handleDayBarPress
                        }
                    />
                </View>
            )}

            {/* Token Breakdown */}
            {topTypes.length > 0 && (
                <ItemGroup title={t('usage.tokenBreakdown')}>
                    <View style={{ padding: 16 }}>
                        {topTypes.map(([type, tokens]) => (
                            <UsageBar
                                key={type}
                                label={TOKEN_TYPE_LABELS[type] || type}
                                value={tokens}
                                maxValue={maxTypeTokens}
                                color="#007AFF"
                            />
                        ))}
                    </View>
                </ItemGroup>
            )}
            </>)}
        </View>
    );
};
