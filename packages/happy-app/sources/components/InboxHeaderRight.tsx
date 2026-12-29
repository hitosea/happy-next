import * as React from 'react';
import { Platform, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { HeaderActionButton } from '@/components/NativeMenu';
import { Typography } from '@/constants/Typography';
import { useUnreadNoticeCount } from '@/sync/storage';
import { formatNotificationBadgeCount } from '@/utils/inboxFeed';
import { trackFriendsSearch } from '@/track';
import { t } from '@/text';

export const InboxHeaderRight = React.memo(() => {
    const router = useRouter();
    const { theme } = useUnistyles();
    const unreadNoticeCount = useUnreadNoticeCount();
    const badgeLabel = formatNotificationBadgeCount(unreadNoticeCount);

    return (
        <View style={styles.buttons}>
            <HeaderActionButton
                onPress={() => router.push('/inbox/notifications')}
                hitSlop={15}
                accessibilityLabel={t('inbox.notificationHistory')}
                style={[styles.button, styles.leadingButton]}
            >
                <View style={styles.iconContainer}>
                    <Ionicons name="notifications-outline" size={23} color={theme.colors.header.tint} />
                    {badgeLabel !== null && (
                        <View style={styles.badge} pointerEvents="none">
                            <Text style={styles.badgeText} numberOfLines={1}>
                                {badgeLabel}
                            </Text>
                        </View>
                    )}
                </View>
            </HeaderActionButton>
            <HeaderActionButton
                onPress={() => {
                    trackFriendsSearch();
                    router.push('/friends/search');
                }}
                hitSlop={15}
                accessibilityLabel={t('friends.addFriend')}
                style={styles.button}
            >
                <Ionicons name="person-add-outline" size={23} color={theme.colors.header.tint} />
            </HeaderActionButton>
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    buttons: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    button: {
        width: 38,
        height: 38,
        alignItems: 'center',
        justifyContent: 'center',
    },
    leadingButton: {
        marginRight: Platform.OS === 'web' ? 8 : 4,
    },
    iconContainer: {
        width: 38,
        height: 38,
        alignItems: 'center',
        justifyContent: 'center',
    },
    badge: {
        position: 'absolute',
        top: 2,
        right: 0,
        minWidth: 16,
        height: 16,
        borderRadius: 8,
        paddingHorizontal: 4,
        backgroundColor: theme.colors.status.error,
        alignItems: 'center',
        justifyContent: 'center',
    },
    badgeText: {
        fontSize: 10,
        lineHeight: 12,
        color: '#FFFFFF',
        includeFontPadding: false,
        ...Typography.default('semiBold'),
    },
}));
