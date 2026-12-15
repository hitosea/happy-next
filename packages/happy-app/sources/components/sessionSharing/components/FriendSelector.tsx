import * as React from 'react';
import { View, Pressable } from 'react-native';
import { BottomSheetModal, BottomSheetFlatList } from '@gorhom/bottom-sheet';
import { AppBottomSheet } from '@/components/AppBottomSheet';
import { SHEET_ITEM_GROUP_STYLE, sheetFill, sheetFillStrong, sheetSafeAreaBottom } from '@/components/glassSheet';
import { SearchField } from '@/components/SearchField';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { UserProfile, getDisplayName, getUsernameLabel } from '@/sync/friendTypes';
import { ShareAccessLevel } from '@/sync/sharingTypes';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { Avatar } from '@/components/Avatar';
import { Text } from '@/components/StyledText';
import { t } from '@/text';
import { Typography } from '@/constants/Typography';
import { layout } from '@/components/layout';

export interface FriendSelectorProps {
    friends: UserProfile[];
    excludedUserIds: string[];
    onSelect: (userId: string, accessLevel: ShareAccessLevel) => void;
}

interface FriendSelectorBodyProps extends FriendSelectorProps {
    resetNonce: number;
    onDismissSheet: () => void;
}

// Keep search and selection state inside AppBottomSheet so controlled SearchField updates stay
// inside @gorhom/portal's PortalHost subtree and never cross BottomSheetModal's passive useEffect.
const FriendSelectorBody = React.memo(({
    resetNonce,
    friends,
    excludedUserIds,
    onSelect,
    onDismissSheet,
}: FriendSelectorBodyProps) => {
    const { theme } = useUnistyles();
    const insets = useSafeAreaInsets();
    const [searchQuery, setSearchQuery] = React.useState('');
    const [selectedUserId, setSelectedUserId] = React.useState<string | null>(null);
    const [selectedAccessLevel, setSelectedAccessLevel] = React.useState<ShareAccessLevel>('view');

    const lastResetNonceRef = React.useRef(resetNonce);
    React.useEffect(() => {
        if (lastResetNonceRef.current === resetNonce) return;
        lastResetNonceRef.current = resetNonce;
        setSearchQuery('');
        setSelectedUserId(null);
        setSelectedAccessLevel('view');
    }, [resetNonce]);

    const filteredFriends = React.useMemo(() => {
        const excluded = new Set(excludedUserIds);
        return friends.filter(friend => {
            if (excluded.has(friend.id)) return false;
            if (!searchQuery) return true;
            const displayName = getDisplayName(friend).toLowerCase();
            const username = friend.username?.toLowerCase() ?? '';
            const query = searchQuery.toLowerCase();
            return displayName.includes(query) || username.includes(query);
        });
    }, [friends, excludedUserIds, searchQuery]);

    const handleSelect = React.useCallback(() => {
        if (selectedUserId) {
            onSelect(selectedUserId, selectedAccessLevel);
            onDismissSheet();
        }
    }, [selectedUserId, selectedAccessLevel, onSelect, onDismissSheet]);


    const renderItem = React.useCallback(({ item, index }: { item: UserProfile, index: number }) => {
        const hasKeys = !!item.contentPublicKey && !!item.contentPublicKeySig;
        const avatarUrl = item.avatar?.url || item.avatar?.path;
        const isSelected = selectedUserId === item.id;
        const usernameLabel = getUsernameLabel(item);
        return (
            <View style={styles.alignedWrapper}>
                <View style={[styles.friendRowContainer, { backgroundColor: isSelected ? sheetFillStrong(theme.colors.surfaceHigh) : sheetFill(theme.colors.surface) }]}>
                    <Item
                        title={getDisplayName(item)}
                        subtitle={hasKeys ? usernameLabel : t('session.sharing.recipientMissingKeys')}
                        subtitleLines={1}
                        leftElement={
                            <Avatar
                                id={item.id}
                                size={40}
                                imageUrl={avatarUrl}
                                thumbhash={item.avatar?.thumbhash}
                            />
                        }
                        iconContainerStyle={{ marginRight: 16 }}
                        onPress={hasKeys ? () => setSelectedUserId(item.id) : undefined}
                        disabled={!hasKeys}
                        showChevron={false}
                        showDivider={false}
                    />
                </View>
            </View>
        );
    }, [selectedUserId, theme]);

    const keyExtractor = React.useCallback((item: UserProfile) => item.id, []);

    const ListHeaderComponent = React.useMemo(() => (
        <View style={styles.alignedWrapper}>
            <SearchField
                inSheet
                value={searchQuery}
                onChangeText={setSearchQuery}
                placeholder={t('friends.searchPlaceholder')}
                style={styles.searchField}
            />
        </View>
    ), [searchQuery]);

    const ListFooterComponent = React.useMemo(() => {
        if (!selectedUserId) return null;
        return (
            <View style={{ marginTop: 8 }}>
                <ItemGroup containerStyle={SHEET_ITEM_GROUP_STYLE} title={t('session.sharing.accessLevel')}>
                    <Item
                        title={t('session.sharing.viewOnly')}
                        subtitle={t('session.sharing.viewOnlyDescription')}
                        onPress={() => setSelectedAccessLevel('view')}
                        rightElement={
                            selectedAccessLevel === 'view' ? (
                                <View style={styles.radioSelected}>
                                    <View style={styles.radioDot} />
                                </View>
                            ) : (
                                <View style={styles.radioUnselected} />
                            )
                        }
                    />
                    <Item
                        title={t('session.sharing.canEdit')}
                        subtitle={t('session.sharing.canEditDescription')}
                        onPress={() => setSelectedAccessLevel('edit')}
                        rightElement={
                            selectedAccessLevel === 'edit' ? (
                                <View style={styles.radioSelected}>
                                    <View style={styles.radioDot} />
                                </View>
                            ) : (
                                <View style={styles.radioUnselected} />
                            )
                        }
                    />
                    <Item
                        title={t('session.sharing.canManage')}
                        subtitle={t('session.sharing.canManageDescription')}
                        onPress={() => setSelectedAccessLevel('admin')}
                        rightElement={
                            selectedAccessLevel === 'admin' ? (
                                <View style={styles.radioSelected}>
                                    <View style={styles.radioDot} />
                                </View>
                            ) : (
                                <View style={styles.radioUnselected} />
                            )
                        }
                    />
                </ItemGroup>
                <View style={styles.primaryButtonWrapper}>
                    <Pressable
                        onPress={handleSelect}
                        style={({ pressed }) => [styles.primaryButton, { opacity: pressed ? 0.85 : 1 }]}
                    >
                        <Text style={styles.primaryButtonText}>{t('session.sharing.addShare')}</Text>
                    </Pressable>
                </View>
            </View>
        );
    }, [selectedUserId, selectedAccessLevel, handleSelect]);

    const ListEmptyComponent = React.useMemo(() => (
        <View style={styles.emptyState}>
            <Text style={[styles.emptyText, { color: theme.colors.textSecondary }]}>
                {searchQuery ? t('common.notFound') : t('friends.noFriendsYet')}
            </Text>
        </View>
    ), [searchQuery, theme]);

    return (
        <View style={{ flex: 1 }}>
            <Text style={[styles.title, { color: theme.colors.text }]}>
                {t('session.sharing.shareWith')}
            </Text>
            <BottomSheetFlatList
                data={filteredFriends}
                keyExtractor={keyExtractor}
                renderItem={renderItem}
                ListHeaderComponent={ListHeaderComponent}
                ListFooterComponent={ListFooterComponent}
                ListEmptyComponent={ListEmptyComponent}
                contentContainerStyle={{ paddingBottom: sheetSafeAreaBottom(insets.bottom) + 16 }}
                keyboardShouldPersistTaps="handled"
            />
        </View>
    );
});

export const FriendSelector = React.memo(React.forwardRef<BottomSheetModal, FriendSelectorProps>((props, ref) => {
    const [resetNonce, setResetNonce] = React.useState(0);

    const handleAnimate = React.useCallback((_from: number, to: number) => {
        if (to === -1) {
            setResetNonce(n => n + 1);
        }
    }, []);

    const dismiss = React.useCallback(() => {
        if (ref && typeof ref !== 'function' && ref.current) {
            ref.current.dismiss();
        }
    }, [ref]);

    return (
        <AppBottomSheet
            ref={ref}
            snapPoints={['75%']}
            enableDynamicSizing={false}
            onAnimate={handleAnimate}
        >
            <FriendSelectorBody
                {...props}
                resetNonce={resetNonce}
                onDismissSheet={dismiss}
            />
        </AppBottomSheet>
    );
}));

const styles = StyleSheet.create((theme) => ({
    title: {
        ...Typography.default('semiBold'),
        fontSize: 17,
        textAlign: 'center',
        paddingVertical: 8,
    },
    alignedWrapper: {
        width: '100%',
        maxWidth: layout.maxWidth,
        paddingHorizontal: 16,
        alignSelf: 'center',
    },
    searchField: {
        marginVertical: 8,
    },
    friendRowContainer: {
        borderRadius: 16,
        marginVertical: 4,
        overflow: 'hidden',
    },
    emptyState: {
        padding: 32,
        alignItems: 'center',
    },
    emptyText: {
        ...Typography.default(),
        fontSize: 16,
        textAlign: 'center',
    },
    primaryButtonWrapper: {
        width: '100%',
        maxWidth: layout.maxWidth,
        paddingHorizontal: 16,
        marginTop: 20,
        alignSelf: 'center',
    },
    primaryButton: {
        minHeight: 52,
        borderRadius: 16,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.colors.button.primary.background,
    },
    primaryButtonText: {
        ...Typography.default('semiBold'),
        color: theme.colors.button.primary.tint,
        fontSize: 17,
        lineHeight: 22,
    },
    radioSelected: {
        width: 20,
        height: 20,
        borderRadius: 10,
        backgroundColor: 'transparent',
        borderWidth: 2,
        borderColor: theme.colors.radio.active,
        alignItems: 'center',
        justifyContent: 'center',
    },
    radioDot: {
        width: 10,
        height: 10,
        borderRadius: 5,
        backgroundColor: theme.colors.radio.dot,
    },
    radioUnselected: {
        width: 20,
        height: 20,
        borderRadius: 10,
        borderWidth: 2,
        borderColor: theme.colors.radio.inactive,
    },
}));
