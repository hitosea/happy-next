import * as React from 'react';
import { memo } from 'react';
import { ActivityIndicator, ScrollView, View, Pressable } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useFeedItems, useFeedLoaded, useSession, storage } from '@/sync/storage';
import { useAuth } from '@/auth/AuthContext';
import { deleteFeedItem, markFeedItemRead, markFeedItemUnread } from '@/sync/apiFeed';
import { extractNoticeMessageJumpTarget, requestSessionMessageJump } from '@/sync/sessionMessageJump';
import { sync } from '@/sync/sync';
import { getSessionName } from '@/utils/sessionUtils';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { Text } from '@/components/StyledText';
import type { ActionMenuItem } from '@/components/ActionMenu';
import { ActionMenuModal } from '@/components/ActionMenuModal';
import { HeaderActionButton } from '@/components/NativeMenu';
import { headerMenuOptions } from '@/components/navigation/headerMenu';
import { Modal } from '@/modal';
import { Typography } from '@/constants/Typography';
import { layout } from '@/components/layout';
import { t } from '@/text';

export default memo(function NoticeDetailPage() {
    const { id } = useLocalSearchParams<{ id: string }>();
    const { theme } = useUnistyles();
    const { credentials } = useAuth();
    const router = useRouter();
    const navigateToSession = useNavigateToSession();
    const feedItems = useFeedItems();
    const feedLoaded = useFeedLoaded();
    const item = feedItems.find(i => i.id === id);
    const metaSessionId = typeof item?.meta?.sessionId === 'string' && item.meta.sessionId.trim()
        ? item.meta.sessionId.trim()
        : null;
    const liveSession = useSession(metaSessionId ?? '');
    const [refreshingMissing, setRefreshingMissing] = React.useState(false);
    const [menuVisible, setMenuVisible] = React.useState(false);
    const refreshedIdRef = React.useRef<string | null>(null);
    const autoMarkedReadIdRef = React.useRef<string | null>(null);
    const skipAutoReadIdRef = React.useRef<string | null>(null);
    const markReadPromiseRef = React.useRef<{ id: string; promise: Promise<void> } | null>(null);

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

    // Mark as read on initial open (never re-mark if another device later marks it unread)
    React.useEffect(() => {
        if (!item || !credentials) return;
        if (skipAutoReadIdRef.current === item.id || autoMarkedReadIdRef.current === item.id) return;
        autoMarkedReadIdRef.current = item.id;
        if (!item.badge) return;
        // Optimistic update
        storage.getState().markFeedItemRead(item.id);
        // Server call
        const request = markFeedItemRead(credentials, item.id).catch(console.error);
        markReadPromiseRef.current = { id: item.id, promise: request };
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
            return parsed.map((l) => ({ ...l, isSessionLink: false }));
        }

        const sessionUrl = `/session/${encodeURIComponent(metaSessionId)}`;
        const liveSessionName = liveSession
            ? getSessionName(liveSession)
            : (typeof item.meta?.sessionName === 'string' ? item.meta.sessionName.trim() : '');
        const sessionLabel = liveSessionName
            ? `${t('feed.openSession')}: ${liveSessionName}`
            : t('feed.openSession');

        const otherLinks = parsed.filter((l) => l.url !== sessionUrl && l.url !== `/session/${metaSessionId}`);
        return [{ label: sessionLabel, url: sessionUrl, isSessionLink: true }, ...otherLinks.map((l) => ({ ...l, isSessionLink: false }))];
    }, [item, metaSessionId, liveSession]);

    const messageJumpTarget = React.useMemo(
        () => extractNoticeMessageJumpTarget(item?.meta),
        [item?.meta],
    );

    const handleOpenLink = React.useCallback((link: { url: string; isSessionLink: boolean }) => {
        if (link.isSessionLink && metaSessionId) {
            if (messageJumpTarget) {
                requestSessionMessageJump(metaSessionId, messageJumpTarget);
            }
            navigateToSession(metaSessionId);
            return;
        }
        router.push(link.url as any);
    }, [metaSessionId, messageJumpTarget, navigateToSession, router]);

    const isValidNotice = Boolean(item && item.body.kind === 'notice');

    const navigateBackToInbox = React.useCallback(() => {
        if (router.canGoBack()) {
            router.back();
        } else {
            router.replace('/inbox');
        }
    }, [router]);

    const handleMarkUnread = React.useCallback(() => {
        if (!item || item.body.kind !== 'notice') return;
        skipAutoReadIdRef.current = item.id;
        storage.getState().markFeedItemUnread(item.id);
        if (credentials) {
            const pendingRead = markReadPromiseRef.current?.id === item.id
                ? markReadPromiseRef.current.promise
                : null;
            const runUnread = () => {
                markFeedItemUnread(credentials, item.id).catch(console.error);
            };
            if (pendingRead) {
                void pendingRead.finally(runUnread);
            } else {
                runUnread();
            }
        }
        navigateBackToInbox();
    }, [item, credentials, navigateBackToInbox]);

    const handleDelete = React.useCallback(async () => {
        if (!item || item.body.kind !== 'notice') return;
        const confirmed = await Modal.confirm(
            t('inbox.deleteNotification'),
            t('inbox.deleteNotificationConfirm'),
            {
                confirmText: t('common.delete'),
                cancelText: t('common.cancel'),
                destructive: true,
            },
        );
        if (!confirmed) return;
        storage.getState().removeFeedItem(item.id);
        if (credentials) {
            deleteFeedItem(credentials, item.id).catch(console.error);
        }
        navigateBackToInbox();
    }, [item, credentials, navigateBackToInbox]);

    const menuItems = React.useMemo<ActionMenuItem[]>(() => {
        if (!isValidNotice) return [];
        return [
            {
                label: t('sessionInfo.markAsUnread'),
                icon: { ionicon: 'mail-unread-outline', sfSymbol: 'envelope.badge' },
                onPress: handleMarkUnread,
            },
            {
                label: t('inbox.deleteNotification'),
                destructive: true,
                icon: { ionicon: 'trash-outline', sfSymbol: 'trash' },
                onPress: () => {
                    void handleDelete();
                },
            },
        ];
    }, [isValidNotice, handleMarkUnread, handleDelete]);

    const headerRight = React.useMemo(() => {
        if (!isValidNotice) return undefined;
        return () => (
            <HeaderActionButton
                onPress={() => setMenuVisible(true)}
                hitSlop={10}
                accessibilityLabel={t('common.more')}
                style={styles.headerActionButton}
            >
                <Ionicons name="ellipsis-horizontal" size={22} color={theme.colors.header.tint} />
            </HeaderActionButton>
        );
    }, [isValidNotice, theme.colors.header.tint]);

    const screenOptions = React.useMemo(() => ({
        headerRight,
        ...headerMenuOptions(isValidNotice ? menuItems : null),
    }), [headerRight, isValidNotice, menuItems]);

    if (!item && (!feedLoaded || refreshingMissing)) {
        return (
            <>
                <Stack.Screen options={screenOptions} />
                <View style={styles.container}>
                    <View style={styles.emptyContainer}>
                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                    </View>
                </View>
            </>
        );
    }

    if (!item || item.body.kind !== 'notice') {
        return (
            <>
                <Stack.Screen options={screenOptions} />
                <View style={styles.container}>
                    <View style={styles.emptyContainer}>
                        <Text style={[styles.emptyText, { color: theme.colors.textSecondary }]}>
                            {t('feed.noticeNotFound')}
                        </Text>
                    </View>
                </View>
            </>
        );
    }

    const formatDate = (timestamp: number) => {
        const date = new Date(timestamp);
        return date.toLocaleString();
    };

    const isUrgent = item.meta?.urgency === 'urgent';

    return (
        <>
            <Stack.Screen options={screenOptions} />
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
                    <Pressable key={i} onPress={() => handleOpenLink(link)} style={styles.linkAction}>
                        <Ionicons name="open-outline" size={18} color={theme.colors.textLink} />
                        <Text style={styles.linkLabel}>{link.label}</Text>
                        <Ionicons name="chevron-forward" size={16} color={theme.colors.textSecondary} />
                    </Pressable>
                ))}
            </ScrollView>
            <ActionMenuModal
                visible={menuVisible && isValidNotice}
                items={menuItems}
                onClose={() => setMenuVisible(false)}
                deferItemPress
            />
        </>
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
    headerActionButton: {
        width: 38,
        height: 38,
        alignItems: 'center',
        justifyContent: 'center',
    },
}));
