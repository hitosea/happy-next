import * as React from 'react';
import { View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { FeedItem } from '@/sync/feedTypes';
import { Ionicons } from '@expo/vector-icons';
import { t } from '@/text';
import { useRouter } from 'expo-router';
import { useUser, storage } from '@/sync/storage';
import { useAuth } from '@/auth/AuthContext';
import { Avatar } from './Avatar';
import { Item } from './Item';
import { deleteFeedItem, markFeedItemRead, markFeedItemUnread } from '@/sync/apiFeed';
import { getDisplayName } from '@/sync/friendTypes';
import { ActionMenuItem } from './ActionMenu';
import { RowContextMenu, type RowLongPressProps } from './RowContextMenu';
import { FLAT_ROW_AVATAR_SIZE, flatRowIconContainerStyle, flatRowItemStyle, flatRowSubtitleStyle, useFlatRowTitleStyle } from './flatRow';

interface FeedItemCardProps {
    item: FeedItem;
    showDivider?: boolean;
    // Laid flat on the background, as the inbox lists it.
    flat?: boolean;
}

export const FeedItemCard = React.memo(({ item, showDivider, flat }: FeedItemCardProps) => {
    const { theme } = useUnistyles();
    const flatRowTitleStyle = useFlatRowTitleStyle();
    const router = useRouter();
    const { credentials } = useAuth();

    // Get user profile from global users cache for friend-related items
    // User MUST exist for friend-related items or they would have been filtered out
    const user = useUser(
        (item.body.kind === 'friend_request' || item.body.kind === 'friend_accepted')
            ? item.body.uid
            : undefined
    );

    const getTimeAgo = (timestamp: number) => {
        const now = Date.now();
        const diff = now - timestamp;
        const minutes = Math.floor(diff / 60000);
        const hours = Math.floor(diff / 3600000);
        const days = Math.floor(diff / 86400000);

        if (minutes < 1) return t('time.justNow');
        if (minutes < 60) return t('time.minutesAgo', { count: minutes });
        if (hours < 24) return t('time.hoursAgo', { count: hours });
        return t('sessionHistory.daysAgo', { count: days });
    };

    const handleToggleRead = React.useCallback(() => {
        if (item.badge) {
            storage.getState().markFeedItemRead(item.id);
            if (credentials) {
                markFeedItemRead(credentials, item.id).catch(console.error);
            }
        } else {
            storage.getState().markFeedItemUnread(item.id);
            if (credentials) {
                markFeedItemUnread(credentials, item.id).catch(console.error);
            }
        }
    }, [item.id, item.badge, credentials]);

    const handleDelete = React.useCallback(() => {
        // Optimistic removal
        storage.getState().removeFeedItem(item.id);
        // Fire and forget server deletion
        if (credentials) {
            deleteFeedItem(credentials, item.id).catch(console.error);
        }
    }, [item.id, credentials]);

    const menuItems = React.useMemo<ActionMenuItem[]>(() => {
        const items: ActionMenuItem[] = [];
        if (item.body.kind === 'notice') {
            items.push({
                label: item.badge ? t('sessionInfo.markAsRead') : t('sessionInfo.markAsUnread'),
                icon: item.badge
                    ? { ionicon: 'mail-open-outline', sfSymbol: 'envelope.open' }
                    : { ionicon: 'mail-unread-outline', sfSymbol: 'envelope.badge' },
                onPress: handleToggleRead,
            });
        }
        items.push({
            label: t('inbox.deleteNotification'),
            destructive: true,
            icon: { ionicon: 'trash-outline', sfSymbol: 'trash' },
            onPress: handleDelete,
        });
        return items;
    }, [item.body.kind, item.badge, handleToggleRead, handleDelete]);
    const renderContent = (longPressProps: RowLongPressProps) => {
        switch (item.body.kind) {
            case 'friend_request': {
                const avatarElement = (
                    <Avatar
                        id={user!.id}
                        imageUrl={user!.avatar?.url || user!.avatar?.path}
                        thumbhash={user!.avatar?.thumbhash}
                        size={flat ? FLAT_ROW_AVATAR_SIZE : 40}
                    />
                );

                return (
                    <Item
                        title={t('feed.friendRequestFrom', { name: getDisplayName(user!) })}
                        subtitle={getTimeAgo(item.createdAt)}
                        leftElement={avatarElement}
                        style={flat ? flatRowItemStyle : undefined}
                        titleStyle={flat ? flatRowTitleStyle : undefined}
                        subtitleStyle={flat ? flatRowSubtitleStyle : undefined}
                        iconContainerStyle={flat ? flatRowIconContainerStyle : { marginRight: 20 }}
                        onPress={() => router.push(`/user/${user!.id}`)}
                        showChevron={true}
                        showDivider={showDivider}
                        {...longPressProps}
                    />
                );
            }

            case 'friend_accepted': {
                const avatarElement = (
                    <Avatar
                        id={user!.id}
                        imageUrl={user!.avatar?.url || user!.avatar?.path}
                        thumbhash={user!.avatar?.thumbhash}
                        size={flat ? FLAT_ROW_AVATAR_SIZE : 40}
                    />
                );

                return (
                    <Item
                        title={t('feed.friendAccepted', { name: getDisplayName(user!) })}
                        subtitle={getTimeAgo(item.createdAt)}
                        leftElement={avatarElement}
                        style={flat ? flatRowItemStyle : undefined}
                        titleStyle={flat ? flatRowTitleStyle : undefined}
                        subtitleStyle={flat ? flatRowSubtitleStyle : undefined}
                        iconContainerStyle={flat ? flatRowIconContainerStyle : { marginRight: 20 }}
                        onPress={() => router.push(`/user/${user!.id}`)}
                        showChevron={true}
                        showDivider={showDivider}
                        {...longPressProps}
                    />
                );
            }

            case 'text':
                return (
                    <Item
                        title={item.body.text}
                        subtitle={getTimeAgo(item.createdAt)}
                        leftElement={
                            <View style={[styles.iconCircle, styles.iconCircleNeutral]}>
                                <Ionicons name="information-circle" size={20} color={theme.colors.textSecondary} />
                            </View>
                        }
                        style={flat ? flatRowItemStyle : undefined}
                        titleStyle={flat ? flatRowTitleStyle : undefined}
                        subtitleStyle={flat ? flatRowSubtitleStyle : undefined}
                        iconContainerStyle={flat ? flatRowIconContainerStyle : { marginRight: 20 }}
                        showChevron={false}
                        showDivider={showDivider}
                        {...longPressProps}
                    />
                );

            case 'notice': {
                const isUrgent = item.meta?.urgency === 'urgent';
                const isRead = !item.badge;
                return (
                    <Item
                        title={item.body.title}
                        subtitle={getTimeAgo(item.createdAt)}
                        leftElement={
                            <View style={styles.iconCircleWrapper}>
                                <View style={[
                                    styles.iconCircle,
                                    isRead
                                        ? styles.iconCircleNeutral
                                        : isUrgent
                                            ? styles.iconCircleUrgent
                                            : styles.iconCircleInfo,
                                ]}>
                                    <Ionicons
                                        name={isRead ? 'notifications-outline' : 'notifications'}
                                        size={20}
                                        color={isRead
                                            ? theme.colors.textSecondary
                                            : isUrgent
                                                ? theme.colors.status.error
                                                : theme.colors.textLink}
                                    />
                                </View>
                                {item.badge && <View style={styles.badgeDot} />}
                            </View>
                        }
                        style={flat ? flatRowItemStyle : undefined}
                        titleStyle={flat ? flatRowTitleStyle : undefined}
                        subtitleStyle={flat ? flatRowSubtitleStyle : undefined}
                        iconContainerStyle={flat ? flatRowIconContainerStyle : { marginRight: 20 }}
                        onPress={() => router.push({ pathname: '/inbox/notice/[id]', params: { id: item.id } })}
                        showChevron={true}
                        showDivider={showDivider}
                        {...longPressProps}
                    />
                );
            }

            default:
                return null;
        }
    };

    return (
        <RowContextMenu items={menuItems} flat={flat}>
            {renderContent}
        </RowContextMenu>
    );
});

const styles = StyleSheet.create((theme) => ({
    iconCircleWrapper: {
        width: FLAT_ROW_AVATAR_SIZE,
        height: FLAT_ROW_AVATAR_SIZE,
    },
    iconCircle: {
        width: FLAT_ROW_AVATAR_SIZE,
        height: FLAT_ROW_AVATAR_SIZE,
        borderRadius: FLAT_ROW_AVATAR_SIZE / 2,
        alignItems: 'center',
        justifyContent: 'center',
    },
    iconCircleInfo: {
        backgroundColor: 'rgba(0, 122, 255, 0.16)',
    },
    iconCircleUrgent: {
        backgroundColor: 'rgba(255, 59, 48, 0.16)',
    },
    iconCircleNeutral: {
        backgroundColor: theme.colors.surfaceHigh,
    },
    badgeDot: {
        position: 'absolute',
        top: 0,
        right: 0,
        width: 10,
        height: 10,
        borderRadius: 5,
        backgroundColor: theme.colors.status.error,
        borderWidth: 2,
        borderColor: theme.colors.groupped.background,
    },
}));
