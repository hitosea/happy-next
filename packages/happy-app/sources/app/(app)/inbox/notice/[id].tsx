import * as React from 'react';
import { memo } from 'react';
import { ActivityIndicator, ScrollView, View, Pressable } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useFeedItems, useFeedLoaded, useSession, storage } from '@/sync/storage';
import { useAuth } from '@/auth/AuthContext';
import { markFeedItemRead } from '@/sync/apiFeed';
import { sync } from '@/sync/sync';
import { getSessionName } from '@/utils/sessionUtils';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { layout } from '@/components/layout';
import { t } from '@/text';

export default memo(function NoticeDetailPage() {
    const { id } = useLocalSearchParams<{ id: string }>();
    const { theme } = useUnistyles();
    const { credentials } = useAuth();
    const router = useRouter();
    const feedItems = useFeedItems();
    const feedLoaded = useFeedLoaded();
    const item = feedItems.find(i => i.id === id);
    const metaSessionId = typeof item?.meta?.sessionId === 'string' && item.meta.sessionId.trim()
        ? item.meta.sessionId.trim()
        : null;
    const liveSession = useSession(metaSessionId ?? '');
    const [refreshingMissing, setRefreshingMissing] = React.useState(false);
    const refreshedIdRef = React.useRef<string | null>(null);

    // Cold-start push taps can land on this route before the newly posted notice is in the local feed cache.
    React.useEffect(() => {
        if (!id || item || refreshedIdRef.current === id) return;
        refreshedIdRef.current = id;
        let active = true;
        setRefreshingMissing(true);
        sync.refreshInbox()
            .catch(console.error)
            .finally(() => {
                if (active) setRefreshingMissing(false);
            });
        return () => {
            active = false;
        };
    }, [id, item]);

    // Mark as read on mount
    React.useEffect(() => {
        if (!item || !item.badge || !credentials) return;
        // Optimistic update
        storage.getState().markFeedItemRead(item.id);
        // Server call
        markFeedItemRead(credentials, item.id).catch(console.error);
    }, [item?.id, item?.badge, credentials]);

    // Parse meta.links as generic navigation links, enriching session links with the live session name when available.
    const links = React.useMemo(() => {
        if (!item) return [];
        const raw = item.meta?.links;
        const parsed = Array.isArray(raw)
            ? raw.filter(
                (l): l is { label: string; url: string } =>
                    !!l && typeof l === 'object' && typeof (l as any).label === 'string' && typeof (l as any).url === 'string'
            )
            : [];

        if (!metaSessionId) {
            return parsed;
        }

        const sessionUrl = `/session/${encodeURIComponent(metaSessionId)}`;
        const liveSessionName = liveSession
            ? getSessionName(liveSession)
            : (typeof item.meta?.sessionName === 'string' ? item.meta.sessionName.trim() : '');
        const sessionLabel = liveSessionName
            ? `${t('feed.openSession')}: ${liveSessionName}`
            : t('feed.openSession');

        const otherLinks = parsed.filter((l) => l.url !== sessionUrl && l.url !== `/session/${metaSessionId}`);
        return [{ label: sessionLabel, url: sessionUrl }, ...otherLinks];
    }, [item, metaSessionId, liveSession]);

    if (!item && (!feedLoaded || refreshingMissing)) {
        return (
            <View style={styles.container}>
                <View style={styles.emptyContainer}>
                    <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                </View>
            </View>
        );
    }

    if (!item || item.body.kind !== 'notice') {
        return (
            <View style={styles.container}>
                <View style={styles.emptyContainer}>
                    <Text style={[styles.emptyText, { color: theme.colors.textSecondary }]}>
                        {t('feed.noticeNotFound')}
                    </Text>
                </View>
            </View>
        );
    }

    const formatDate = (timestamp: number) => {
        const date = new Date(timestamp);
        return date.toLocaleString();
    };

    const isUrgent = item.meta?.urgency === 'urgent';

    return (
        <ScrollView style={styles.container} contentInsetAdjustmentBehavior="automatic" contentContainerStyle={[styles.content, { maxWidth: layout.maxWidth, alignSelf: 'center', width: '100%' }]}>
            <View style={styles.header}>
                <View style={[styles.heroIconCircle, isUrgent ? styles.heroIconCircleUrgent : styles.heroIconCircleInfo]}>
                    <Ionicons
                        name="notifications"
                        size={30}
                        color={isUrgent ? theme.colors.status.error : theme.colors.textLink}
                    />
                </View>
                <Text style={styles.title}>{item.body.title}</Text>
                <Text style={styles.date}>{formatDate(item.createdAt)}</Text>
            </View>
            <View style={styles.body}>
                <Text style={styles.bodyText}>{item.body.text}</Text>
            </View>
            {links.map((link, i) => (
                <Pressable key={i} onPress={() => router.push(link.url as any)} style={styles.linkAction}>
                    <Ionicons name="open-outline" size={18} color={theme.colors.textLink} />
                    <Text style={styles.linkLabel}>{link.label}</Text>
                    <Ionicons name="chevron-forward" size={16} color={theme.colors.textSecondary} />
                </Pressable>
            ))}
        </ScrollView>
    );
});

const styles = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
        backgroundColor: theme.colors.surface,
    },
    content: {
        padding: 16,
    },
    header: {
        alignItems: 'center',
        paddingVertical: 24,
        gap: 12,
    },
    heroIconCircle: {
        width: 60,
        height: 60,
        borderRadius: 30,
        alignItems: 'center',
        justifyContent: 'center',
    },
    heroIconCircleInfo: {
        backgroundColor: 'rgba(0, 122, 255, 0.16)',
    },
    heroIconCircleUrgent: {
        backgroundColor: 'rgba(255, 59, 48, 0.16)',
    },
    title: {
        ...Typography.default('semiBold'),
        fontSize: 20,
        lineHeight: 28,
        color: theme.colors.text,
        textAlign: 'center',
    },
    date: {
        ...Typography.default('regular'),
        fontSize: 14,
        lineHeight: 20,
        color: theme.colors.textSecondary,
    },
    body: {
        backgroundColor: theme.colors.surfaceHigh,
        borderRadius: 12,
        padding: 16,
    },
    bodyText: {
        ...Typography.default('regular'),
        fontSize: 16,
        lineHeight: 24,
        color: theme.colors.text,
    },
    emptyContainer: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        padding: 32,
    },
    emptyText: {
        ...Typography.default('regular'),
        fontSize: 16,
    },
    linkAction: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: theme.colors.surfaceHigh,
        borderRadius: 12,
        padding: 16,
        marginTop: 12,
        gap: 12,
    },
    linkLabel: {
        ...Typography.default('semiBold'),
        flex: 1,
        fontSize: 14,
        color: theme.colors.text,
    },
}));
