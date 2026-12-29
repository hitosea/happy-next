import * as React from 'react';
import { ActivityIndicator, Platform, Pressable, RefreshControl, ScrollView, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Stack, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFeedHasMore, useFeedItems, useFeedLoaded, storage } from '@/sync/storage';
import { useAuth } from '@/auth/AuthContext';
import { deleteReadNotices, markAllNoticesRead } from '@/sync/apiFeed';
import { sync } from '@/sync/sync';
import { FeedItemCard } from '@/components/FeedItemCard';
import { Text } from '@/components/StyledText';
import type { ActionMenuItem } from '@/components/ActionMenu';
import { ActionMenuModal } from '@/components/ActionMenuModal';
import { HeaderActionButton } from '@/components/NativeMenu';
import { headerMenuOptions } from '@/components/navigation/headerMenu';
import { Modal } from '@/modal';
import { layout } from '@/components/layout';
import { Typography } from '@/constants/Typography';
import { FLAT_ROW_RADIUS } from '@/components/flatRow';
import { getNoticeFeedItems, isReadNotice, isUnreadNotice, type NoticeHistoryFilter } from '@/utils/inboxFeed';
import { t } from '@/text';

function resolveInitialFilter(value: string | string[] | undefined): NoticeHistoryFilter {
    const raw = Array.isArray(value) ? value[0] : value;
    if (raw === 'unread' || raw === 'read' || raw === 'all') {
        return raw;
    }
    return 'all';
}

export default React.memo(function NotificationHistoryPage() {
    const { filter: filterParam } = useLocalSearchParams<{ filter?: string }>();
    const { theme } = useUnistyles();
    const { credentials } = useAuth();
    const insets = useSafeAreaInsets();
    const feedItems = useFeedItems();
    const feedLoaded = useFeedLoaded();
    const feedHasMore = useFeedHasMore();

    const [filter, setFilter] = React.useState<NoticeHistoryFilter>(() => resolveInitialFilter(filterParam));
    const [refreshing, setRefreshing] = React.useState(false);
    const [loadingMore, setLoadingMore] = React.useState(false);
    const [menuVisible, setMenuVisible] = React.useState(false);

    React.useEffect(() => {
        if (filterParam !== undefined) {
            setFilter(resolveInitialFilter(filterParam));
        }
    }, [filterParam]);

    const unreadNoticeIds = React.useMemo(
        () => feedItems.filter(isUnreadNotice).map((item) => item.id),
        [feedItems],
    );
    const readNoticeIds = React.useMemo(
        () => feedItems.filter(isReadNotice).map((item) => item.id),
        [feedItems],
    );
    const filteredNotices = React.useMemo(
        () => getNoticeFeedItems(feedItems, filter),
        [feedItems, filter],
    );

    const handleRefresh = React.useCallback(async () => {
        setRefreshing(true);
        try {
            await sync.refreshInbox();
        } finally {
            setRefreshing(false);
        }
    }, []);

    const handleLoadMore = React.useCallback(async () => {
        if (loadingMore || !feedHasMore) return;
        setLoadingMore(true);
        try {
            await sync.loadMoreNotices();
        } catch (error) {
            console.error('Failed to load more notices:', error);
        } finally {
            setLoadingMore(false);
        }
    }, [loadingMore, feedHasMore]);

    const handleMarkAllRead = React.useCallback(() => {
        if (unreadNoticeIds.length === 0) return;
        storage.getState().markAllNoticesRead();
        if (credentials) {
            markAllNoticesRead(credentials, unreadNoticeIds).catch(console.error);
        }
    }, [unreadNoticeIds, credentials]);

    const handleClearRead = React.useCallback(async () => {
        if (readNoticeIds.length === 0) return;
        const confirmed = await Modal.confirm(
            t('inbox.clearReadNotifications'),
            t('inbox.clearReadNotificationsConfirm'),
            {
                confirmText: t('common.delete'),
                cancelText: t('common.cancel'),
                destructive: true,
            },
        );
        if (!confirmed) return;
        storage.getState().removeReadNotices();
        if (credentials) {
            deleteReadNotices(credentials, readNoticeIds).catch(console.error);
        }
    }, [readNoticeIds, credentials]);

    const menuItems = React.useMemo<ActionMenuItem[]>(() => {
        const items: ActionMenuItem[] = [];
        if (unreadNoticeIds.length > 0) {
            items.push({
                label: t('inbox.markAllRead'),
                icon: { ionicon: 'checkmark-done-outline', sfSymbol: 'checkmark.circle' },
                onPress: handleMarkAllRead,
            });
        }
        if (readNoticeIds.length > 0) {
            items.push({
                label: t('inbox.clearReadNotifications'),
                destructive: true,
                icon: { ionicon: 'trash-outline', sfSymbol: 'trash' },
                onPress: () => {
                    void handleClearRead();
                },
            });
        }
        return items;
    }, [unreadNoticeIds.length, readNoticeIds.length, handleMarkAllRead, handleClearRead]);

    const hasMenu = menuItems.length > 0;
    const headerRight = React.useMemo(() => {
        if (!hasMenu) return undefined;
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
    }, [hasMenu, theme.colors.header.tint]);

    const screenOptions = React.useMemo(() => ({
        headerRight,
        ...headerMenuOptions(hasMenu ? menuItems : null),
    }), [headerRight, hasMenu, menuItems]);

    const filterOptions: Array<{ key: NoticeHistoryFilter; label: string }> = React.useMemo(() => [
        { key: 'all', label: t('inbox.filterAll') },
        {
            key: 'unread',
            label: unreadNoticeIds.length > 0
                ? `${t('inbox.filterUnread')} (${unreadNoticeIds.length})`
                : t('inbox.filterUnread'),
        },
        { key: 'read', label: t('inbox.filterRead') },
    ], [unreadNoticeIds.length]);

    const emptyMessage = filter === 'unread'
        ? t('inbox.noUnreadNotifications')
        : filter === 'read'
            ? t('inbox.noReadNotifications')
            : t('inbox.noNotifications');

    return (
        <>
            <Stack.Screen options={screenOptions} />
            <View style={styles.container}>
                <ScrollView
                    contentInsetAdjustmentBehavior={Platform.OS === 'ios' ? 'automatic' : undefined}
                    contentContainerStyle={[
                        styles.scrollContent,
                        {
                            maxWidth: layout.maxWidth,
                            alignSelf: 'center',
                            width: '100%',
                            paddingBottom: Math.max(insets.bottom, 20),
                        },
                    ]}
                    refreshControl={(
                        <RefreshControl
                            refreshing={refreshing}
                            onRefresh={handleRefresh}
                            tintColor={theme.colors.textSecondary}
                        />
                    )}
                >
                    <View style={styles.filterBar}>
                        {filterOptions.map((option) => {
                            const active = filter === option.key;
                            return (
                                <Pressable
                                    key={option.key}
                                    onPress={() => setFilter(option.key)}
                                    style={[
                                        styles.filterPill,
                                        active ? styles.filterPillActive : styles.filterPillInactive,
                                    ]}
                                    accessibilityRole="tab"
                                    accessibilityState={{ selected: active }}
                                >
                                    <Text
                                        style={[
                                            styles.filterPillText,
                                            active ? styles.filterPillTextActive : styles.filterPillTextInactive,
                                        ]}
                                    >
                                        {option.label}
                                    </Text>
                                </Pressable>
                            );
                        })}
                    </View>

                    {!feedLoaded && filteredNotices.length === 0 ? (
                        <View style={styles.emptyContainer}>
                            <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                        </View>
                    ) : filteredNotices.length === 0 ? (
                        <View style={styles.emptyContainer}>
                            <Ionicons
                                name="notifications-off-outline"
                                size={42}
                                color={theme.colors.textSecondary}
                                style={styles.emptyIcon}
                            />
                            <Text style={styles.emptyText}>{emptyMessage}</Text>
                        </View>
                    ) : (
                        <View style={styles.list}>
                            {filteredNotices.map((item) => (
                                <View key={item.id} style={styles.row}>
                                    <FeedItemCard
                                        item={item}
                                        showDivider={false}
                                        flat={true}
                                    />
                                </View>
                            ))}
                        </View>
                    )}

                    {feedHasMore && (
                        <Pressable
                            onPress={() => {
                                void handleLoadMore();
                            }}
                            disabled={loadingMore}
                            style={styles.loadMoreButton}
                            accessibilityRole="button"
                        >
                            {loadingMore ? (
                                <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                            ) : (
                                <Text style={styles.loadMoreText}>{t('inbox.loadMore')}</Text>
                            )}
                        </Pressable>
                    )}
                </ScrollView>
            </View>
            <ActionMenuModal
                visible={menuVisible && hasMenu}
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
        backgroundColor: theme.colors.groupped.background,
    },
    scrollContent: {
        flexGrow: 1,
        paddingTop: 12,
    },
    filterBar: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingHorizontal: 16,
        marginBottom: 12,
    },
    filterPill: {
        paddingHorizontal: 14,
        paddingVertical: 6,
        borderRadius: 999,
    },
    filterPillActive: {
        backgroundColor: theme.colors.textLink,
    },
    filterPillInactive: {
        backgroundColor: theme.colors.surfaceHigh,
    },
    filterPillText: {
        fontSize: 13,
        lineHeight: 18,
        ...Typography.default('medium'),
    },
    filterPillTextActive: {
        color: '#FFFFFF',
    },
    filterPillTextInactive: {
        color: theme.colors.textSecondary,
    },
    list: {
        marginBottom: 8,
    },
    row: {
        marginHorizontal: 8,
        marginBottom: 4,
        borderRadius: FLAT_ROW_RADIUS,
        overflow: 'hidden',
    },
    emptyContainer: {
        flex: 1,
        minHeight: 240,
        alignItems: 'center',
        justifyContent: 'center',
        padding: 32,
    },
    emptyIcon: {
        marginBottom: 12,
        opacity: 0.65,
    },
    emptyText: {
        fontSize: 15,
        lineHeight: 22,
        ...Typography.default('regular'),
        color: theme.colors.textSecondary,
        textAlign: 'center',
    },
    loadMoreButton: {
        alignSelf: 'center',
        marginTop: 8,
        marginBottom: 12,
        paddingHorizontal: 20,
        paddingVertical: 10,
        borderRadius: 999,
        backgroundColor: theme.colors.surfaceHigh,
        minWidth: 120,
        alignItems: 'center',
        justifyContent: 'center',
    },
    loadMoreText: {
        fontSize: 14,
        ...Typography.default('medium'),
        color: theme.colors.textLink,
    },
    headerActionButton: {
        width: 38,
        height: 38,
        alignItems: 'center',
        justifyContent: 'center',
    },
}));
