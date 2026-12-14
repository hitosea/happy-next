import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import type { AccountQuotaSnapshot, UsageProvider } from 'happy-wire';
import { Text } from '@/components/StyledText';
import { storage } from '@/sync/storage';
import { sync } from '@/sync/sync';
import { sessionGetUsage } from '@/sync/ops';
import {
    resolveSessionUsageProvider,
    selectActiveQuotaSessions,
    type ActiveUsageSessionCandidate,
} from '@/utils/usageCommandGate';
import { AccountQuotaCard } from './AccountQuotaCard';
import { t } from '@/text';

export type { ActiveUsageSessionCandidate };
export { selectActiveQuotaSessions };

const stylesheet = StyleSheet.create((theme) => ({
    section: {
        paddingHorizontal: 16,
        paddingTop: 16,
        gap: 10,
    },
    sectionTitle: {
        fontSize: 18,
        fontWeight: '600',
        color: theme.colors.text,
    },
    cardsColumn: {
        gap: 10,
    },
}));

export interface SettingsAccountQuotaSectionProps {
    refreshNonce?: number;
}

/**
 * Reuses `AccountQuotaCard` at the top of `/settings/usage` for any currently online
 * sessions whose providers support native account quota queries. Renders nothing when
 * no supported online sessions exist so historical usage stats remain undisturbed.
 */
export const SettingsAccountQuotaSection: React.FC<SettingsAccountQuotaSectionProps> = ({
    refreshNonce = 0,
}) => {
    const styles = stylesheet;
    const sessions = storage((state) => state.sessions);
    const sessionCapabilities = storage((state) => state.sessionCapabilities);

    const candidates = useMemo(
        () => selectActiveQuotaSessions(sessions, sessionCapabilities),
        [sessions, sessionCapabilities],
    );

    const [snapshots, setSnapshots] = useState<Record<string, AccountQuotaSnapshot>>({});
    const [loadingBySession, setLoadingBySession] = useState<Record<string, boolean>>({});
    const [refreshingBySession, setRefreshingBySession] = useState<Record<string, boolean>>({});
    const lastRefreshNonceRef = useRef(refreshNonce);
    const reqSeqBySessionRef = useRef<Record<string, number>>({});
    const mountedRef = useRef(true);
    const fetchedDeepSeekCapsRef = useRef<Set<string>>(new Set());

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    // DeepSeek only supports native `/usage` in API-key mode, which is reported via sessionCapabilities.
    // Lazily fetch capabilities once for any online DeepSeek session that has not loaded them yet.
    useEffect(() => {
        for (const session of Object.values(sessions)) {
            if (session.presence !== 'online') continue;
            if (resolveSessionUsageProvider(session.metadata) !== 'deepseek') continue;
            if (sessionCapabilities[session.id] || fetchedDeepSeekCapsRef.current.has(session.id)) continue;
            fetchedDeepSeekCapsRef.current.add(session.id);
            void sync.fetchSessionCapabilities(session.id).catch(() => {});
        }
    }, [sessions, sessionCapabilities]);

    const fetchCandidate = useCallback(async (candidate: ActiveUsageSessionCandidate, forceRefresh: boolean) => {
        const seq = (reqSeqBySessionRef.current[candidate.sessionId] ?? 0) + 1;
        reqSeqBySessionRef.current[candidate.sessionId] = seq;
        if (forceRefresh) {
            setRefreshingBySession((prev) => ({ ...prev, [candidate.sessionId]: true }));
        } else {
            setLoadingBySession((prev) => ({ ...prev, [candidate.sessionId]: true }));
        }
        try {
            const snap = await sessionGetUsage(candidate.sessionId, { forceRefresh }, candidate.provider);
            if (!mountedRef.current || reqSeqBySessionRef.current[candidate.sessionId] !== seq) return;
            setSnapshots((prev) => ({ ...prev, [candidate.sessionId]: snap }));
        } finally {
            if (mountedRef.current && reqSeqBySessionRef.current[candidate.sessionId] === seq) {
                setLoadingBySession((prev) => ({ ...prev, [candidate.sessionId]: false }));
                setRefreshingBySession((prev) => ({ ...prev, [candidate.sessionId]: false }));
            }
        }
    }, []);

    const candidateKey = candidates.map((c) => `${c.provider}:${c.sessionId}`).join('|');

    useEffect(() => {
        if (candidates.length === 0) return;
        for (const candidate of candidates) {
            void fetchCandidate(candidate, false);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [candidateKey]);

    useEffect(() => {
        if (refreshNonce === lastRefreshNonceRef.current) return;
        lastRefreshNonceRef.current = refreshNonce;
        for (const candidate of candidates) {
            void fetchCandidate(candidate, true);
        }
    }, [refreshNonce, candidates, fetchCandidate]);

    if (candidates.length === 0) {
        return null;
    }

    return (
        <View style={styles.section}>
            <Text style={styles.sectionTitle}>{t('accountQuota.liveQuotasSection')}</Text>
            <View style={styles.cardsColumn}>
                {candidates.map((candidate) => (
                    <AccountQuotaCard
                        key={`${candidate.provider}-${candidate.sessionId}`}
                        provider={candidate.provider}
                        snapshot={snapshots[candidate.sessionId] ?? null}
                        loading={loadingBySession[candidate.sessionId] ?? !snapshots[candidate.sessionId]}
                        refreshing={refreshingBySession[candidate.sessionId] ?? false}
                        subtitle={candidate.label}
                        compact
                        onRefresh={() => { void fetchCandidate(candidate, true); }}
                    />
                ))}
            </View>
        </View>
    );
};
