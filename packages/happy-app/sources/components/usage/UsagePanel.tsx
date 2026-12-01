import React, { useState, useEffect, useCallback, useRef } from 'react';
import { View, ActivityIndicator, ScrollView, Pressable } from 'react-native';
import type { UsageProvider } from 'happy-wire';
import { Text } from '@/components/StyledText';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useAuth } from '@/auth/AuthContext';
import { ItemGroup } from '@/components/ItemGroup';
import { UsageChart } from './UsageChart';
import { UsageBar } from './UsageBar';
import { getUsageForPeriod, calculateTotals, UsageDataPoint } from '@/sync/apiUsage';
import { machineSyncUsageNow } from '@/sync/ops';
import { storage } from '@/sync/storage';
import { isMachineOnline } from '@/utils/machineUtils';
import { Ionicons } from '@expo/vector-icons';
import { HappyError } from '@/utils/errors';
import { t } from '@/text';

type TimePeriod = 'today' | '7days' | '30days';

type ProviderFilter = 'all' | UsageProvider;

const PROVIDER_FILTERS: readonly ProviderFilter[] = [
    'all',
    'claude',
    'codex',
    'gemini',
    'antigravity',
    'deepseek',
    'qoder',
];

const styles = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
    },
    periodSelector: {
        flexDirection: 'row',
        paddingHorizontal: 16,
        paddingTop: 16,
        gap: 8,
    },
    periodButton: {
        flex: 1,
        paddingVertical: 8,
        paddingHorizontal: 12,
        borderRadius: 8,
        backgroundColor: theme.colors.surface,
        alignItems: 'center',
    },
    periodButtonActive: {
        backgroundColor: '#007AFF',
    },
    periodText: {
        fontSize: 14,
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
    const [provider, setProvider] = useState<ProviderFilter>('all');
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [usageData, setUsageData] = useState<UsageDataPoint[]>([]);
    const [totals, setTotals] = useState({
        totalTokens: 0,
        tokensByType: {} as Record<string, number>,
    });

    const requestSeqRef = useRef(0);
    const lastRefreshNonceRef = useRef(refreshNonce);

    const fetchUsage = useCallback(async (opts: { silent?: boolean } = {}) => {
        if (!auth.credentials) {
            setError('Not authenticated');
            return;
        }

        const seq = ++requestSeqRef.current;
        if (!opts.silent) {
            setLoading(true);
        }
        setError(null);

        try {
            const providers: UsageProvider[] | undefined = provider === 'all' ? undefined : [provider];
            const response = await getUsageForPeriod(auth.credentials, period, sessionId, providers);
            if (seq !== requestSeqRef.current) return;
            const points = response.usage || [];
            setUsageData(points);
            setTotals(calculateTotals(points));
        } catch (err) {
            if (seq !== requestSeqRef.current) return;
            console.error('Failed to load usage data:', err);
            if (err instanceof HappyError) {
                setError(err.message);
            } else {
                setError('Failed to load usage data');
            }
        } finally {
            if (seq === requestSeqRef.current && !opts.silent) {
                setLoading(false);
            }
        }
    }, [auth.credentials, period, provider, sessionId]);

    // Fetch whenever period, provider, or sessionId changes
    useEffect(() => {
        void fetchUsage();
    }, [fetchUsage]);

    // On initial mount (account-wide view), trigger a background sync on online machines;
    // if any machine uploads fresh buckets, silently refresh the displayed stats.
    useEffect(() => {
        if (sessionId || !auth.credentials) return;
        let cancelled = false;
        void triggerOnlineMachinesUsageSync(3000).then((hasNewData) => {
            if (!cancelled && hasNewData) {
                void fetchUsage({ silent: true });
            }
        });
        return () => {
            cancelled = true;
        };
        // Intentionally run once per mount/auth change
        // eslint-disable-next-line react-hooks/exhaustive-deps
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
                    await fetchUsage({ silent: true });
                }
            } finally {
                if (!cancelled) {
                    onRefreshComplete?.();
                }
            }
        })();

        return () => {
            cancelled = true;
        };
    }, [refreshNonce, sessionId, fetchUsage, onRefreshComplete]);

    const formatTokens = (tokens: number): string => {
        if (tokens >= 1000000) {
            return `${(tokens / 1000000).toFixed(2)}M`;
        } else if (tokens >= 1000) {
            return `${(tokens / 1000).toFixed(1)}K`;
        }
        return tokens.toLocaleString();
    };

    const periodLabels: Record<TimePeriod, string> = {
        'today': t('usage.today'),
        '7days': t('usage.last7Days'),
        '30days': t('usage.last30Days')
    };

    const TOKEN_TYPE_LABELS: Record<string, string> = {
        input: t('usage.tokenInput'),
        output: t('usage.tokenOutput'),
        cache_read: t('usage.tokenCacheRead'),
        cache_creation: t('usage.tokenCacheCreation'),
        reasoning: t('usage.tokenReasoning'),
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

    const isEmpty = !loading && !error && totals.totalTokens === 0 && usageData.length === 0;

    return (
        <View style={styles.container}>
            {/* Period Selector - always visible */}
            <View style={styles.periodSelector}>
                {(['today', '7days', '30days'] as TimePeriod[]).map((p) => (
                    <Pressable
                        key={p}
                        style={[styles.periodButton, period === p && styles.periodButtonActive]}
                        onPress={() => setPeriod(p)}
                    >
                        <Text style={[styles.periodText, period === p && styles.periodTextActive]}>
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

            {loading ? (
                <View style={styles.loadingContainer}>
                    <ActivityIndicator size="large" color="#007AFF" />
                </View>
            ) : error ? (
                <View style={styles.errorContainer}>
                    <Ionicons name="alert-circle-outline" size={48} color={theme.colors.status.error} />
                    <Text style={styles.errorText}>{error}</Text>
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
                        groupBy={period === 'today' ? 'hour' : 'day'}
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
