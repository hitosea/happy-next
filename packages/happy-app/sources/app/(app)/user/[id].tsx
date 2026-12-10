import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { View, ActivityIndicator, Pressable, Platform, ActionSheetIOS, RefreshControl } from 'react-native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { Text } from '@/components/StyledText';
import { useAuth } from '@/auth/AuthContext';
import { getUserProfile } from '@/sync/apiFriends';
import { UserProfile, getDisplayName, getUsernameLabel } from '@/sync/friendTypes';
import { Avatar } from '@/components/Avatar';
import { ItemList } from '@/components/ItemList';
import { ItemGroup } from '@/components/ItemGroup';
import { Item } from '@/components/Item';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { layout } from '@/components/layout';
import { Modal } from '@/modal';
import { t } from '@/text';
import { Ionicons } from '@expo/vector-icons';
import { useSharedSessions, storage } from '@/sync/storage';
import { fetchSessionsSharedByMe, SharedByMeSession } from '@/sync/apiSharing';
import { getSessionName, useSessionStatus, getSessionAvatarId } from '@/utils/sessionUtils';
import { SessionProjectLabelsContext, useSessionProjectLabel, useSessionProjectLabels } from '@/hooks/useSessionProjectLabel';
import { ProjectLabelText } from '@/components/ProjectLabelText';
import { StatusDot } from '@/components/StatusDot';
import { Typography } from '@/constants/Typography';
import { Session } from '@/sync/storageTypes';
import { ActionMenuModal } from '@/components/ActionMenuModal';
import { loadSharedByMeCache, saveSharedByMeCache } from '@/sync/persistence';
import { openExternalUrl } from '@/utils/tauri';
import { headerMenuOptions } from '@/components/navigation/headerMenu';
import { useFriendActions } from '@/hooks/useFriendActions';

function getAccessLevelLabel(accessLevel?: 'view' | 'edit' | 'admin') {
    switch (accessLevel) {
        case 'view': return t('session.sharing.viewOnly');
        case 'edit': return t('session.sharing.canEdit');
        case 'admin': return t('session.sharing.canManage');
        default: return t('session.sharing.viewOnly');
    }
}

export default function UserProfileScreen() {
    const { id } = useLocalSearchParams<{ id: string }>();
    const { credentials } = useAuth();
    const router = useRouter();
    const { theme } = useUnistyles();
    const sharedSessions = useSharedSessions();
    // Start from the profile the inbox or friends list already holds, so the page and its header
    // menu are there on the first frame; the fetch below refreshes it.
    const [userProfile, setUserProfile] = useState<UserProfile | null>(() => {
        if (!id) return null;
        const state = storage.getState();
        return state.friends[id] ?? state.users[id] ?? null;
    });
    const [isLoading, setIsLoading] = useState(() => userProfile === null);
    const [sharedByMeData, setSharedByMeData] = useState<SharedByMeSession[]>([]);
    const [menuVisible, setMenuVisible] = useState(false);
    const [isRefreshing, setIsRefreshing] = useState(false);

    const filteredSharedSessions = useMemo(() => {
        if (!userProfile) return [];
        return sharedSessions.filter(session => session.owner === userProfile.id);
    }, [sharedSessions, userProfile]);

    // Sessions I shared with this user, resolved from local storage
    const sharedByMeSessions = useMemo(() => {
        const sessions = storage.getState().sessions;
        const result: { session: Session; accessLevel: 'view' | 'edit' | 'admin' }[] = [];
        for (const item of sharedByMeData) {
            const session = sessions[item.sessionId];
            if (session) {
                result.push({ session, accessLevel: item.accessLevel });
            }
        }
        return result;
    }, [sharedByMeData]);
    const listedSessions = useMemo(
        () => [...filteredSharedSessions, ...sharedByMeSessions.map(({ session }) => session)],
        [filteredSharedSessions, sharedByMeSessions],
    );
    const projectLabel = useSessionProjectLabels(listedSessions);

    // Load cached "shared by me" data immediately, then refresh from API
    const sharedByMeLoadedFromApiRef = useRef(false);
    useEffect(() => {
        if (!id) return;
        let cancelled = false;
        sharedByMeLoadedFromApiRef.current = false;
        void loadSharedByMeCache(id).then((cached) => {
            if (cancelled || sharedByMeLoadedFromApiRef.current) return;
            if (cached.length > 0) {
                setSharedByMeData(cached);
            }
        });
        return () => {
            cancelled = true;
        };
    }, [id]);

    // Load profile and shared data
    const loadData = useCallback(async () => {
        if (!credentials || !id) return;
        try {
            const profile = await getUserProfile(credentials, id);
            setUserProfile(profile);
            fetchSessionsSharedByMe(credentials, id).then((data) => {
                sharedByMeLoadedFromApiRef.current = true;
                setSharedByMeData(data);
                saveSharedByMeCache(id, data);
            }).catch(() => {});
        } catch (error) {
            console.error('Failed to load user profile:', error);
            Modal.alert(t('errors.failedToLoadProfile'), '', [
                {
                    text: t('common.ok'),
                    onPress: () => router.back()
                }
            ]);
        }
    }, [credentials, id]);

    // Load user profile on mount
    useEffect(() => {
        if (!credentials || !id) return;
        loadData().finally(() => setIsLoading(false));
    }, [loadData]);

    // Pull-to-refresh handler
    const handleRefresh = useCallback(async () => {
        setIsRefreshing(true);
        await loadData();
        setIsRefreshing(false);
    }, [loadData]);

    // Accept / deny / withdraw / remove, shared with the inbox's rows
    const { accept: addFriend, accepting: addingFriend, remove: handleRemoveFriend, removing: removingFriend, menuItems } = useFriendActions(userProfile, setUserProfile);

    // The page's prominent buttons; the header menu carries the relationship's actions as well
    const primaryActions = useMemo(() => {
        switch (userProfile?.status) {
            case 'pending':
                return [
                    {
                        title: t('friends.acceptRequest'),
                        icon: <Ionicons name="checkmark-circle-outline" size={29} color="#34C759" />,
                        onPress: addFriend,
                        loading: addingFriend,
                    },
                    {
                        title: t('friends.denyRequest'),
                        icon: <Ionicons name="close-circle-outline" size={29} color="#FF3B30" />,
                        onPress: handleRemoveFriend,
                        loading: removingFriend,
                    },
                ];
            case 'friend':
            case 'requested':
                return [];
            default:
                return [{
                    title: t('friends.requestFriendship'),
                    icon: <Ionicons name="person-add-outline" size={29} color="#007AFF" />,
                    onPress: addFriend,
                    loading: addingFriend,
                }];
        }
    }, [userProfile?.status, handleRemoveFriend, addFriend, addingFriend, removingFriend]);

    // Show action menu (ActionSheetIOS on Catalyst, ActionMenuModal on Android/Web; iOS has it natively)
    const handleShowMenu = useCallback(() => {
        if (Platform.OS === 'ios') {
            const options = menuItems.map(item => item.label);
            options.push(t('common.cancel'));
            const destructiveIndex = menuItems.findIndex(item => item.destructive);
            ActionSheetIOS.showActionSheetWithOptions(
                {
                    options,
                    destructiveButtonIndex: destructiveIndex >= 0 ? destructiveIndex : undefined,
                    cancelButtonIndex: options.length - 1,
                },
                (buttonIndex) => {
                    if (buttonIndex < menuItems.length) {
                        menuItems[buttonIndex].onPress();
                    }
                }
            );
        } else {
            setMenuVisible(true);
        }
    }, [menuItems]);

    if (isLoading) {
        return (
            <View style={styles.loadingContainer}>
                <ActivityIndicator size="large" color="#007AFF" />
            </View>
        );
    }

    if (!userProfile) {
        return (
            <View style={styles.errorContainer}>
                <Text style={styles.errorText}>{t('errors.userNotFound')}</Text>
            </View>
        );
    }

    const displayName = getDisplayName(userProfile);
    const usernameLabel = getUsernameLabel(userProfile);
    const avatarUrl = userProfile.avatar?.url;

    return (
        <ItemList
            style={{ paddingTop: 0 }}
            refreshControl={
                <RefreshControl refreshing={isRefreshing} onRefresh={handleRefresh} />
            }
        >
            {menuItems.length > 0 && (
                <Stack.Screen
                    options={{
                        headerRight: () => (
                            <Pressable
                                onPress={handleShowMenu}
                                style={{ paddingHorizontal: 8, paddingVertical: 4 }}
                            >
                                <Ionicons name="ellipsis-horizontal" size={22} color={theme.colors.header.tint} />
                            </Pressable>
                        ),
                        ...headerMenuOptions(menuItems),
                    }}
                />
            )}

            {/* User Info Header */}
            <View style={styles.headerContainer}>
                <View style={styles.profileCard}>
                    {userProfile.username && (
                        <Pressable
                            style={styles.githubIconButton}
                            onPress={() => openExternalUrl(`https://github.com/${userProfile.username}`)}
                        >
                            <Ionicons name="logo-github" size={24} color={theme.colors.text} />
                        </Pressable>
                    )}

                    <View style={{ marginBottom: 16 }}>
                        <Avatar
                            id={userProfile.id}
                            size={90}
                            imageUrl={avatarUrl}
                            thumbhash={userProfile.avatar?.thumbhash}
                        />
                    </View>

                    <Text style={styles.displayName}>{displayName}</Text>

                    {usernameLabel && <Text style={styles.username}>{usernameLabel}</Text>}

                    {/* Bio */}
                    {userProfile.bio && (
                        <Text style={styles.bio}>{userProfile.bio}</Text>
                    )}

                    {/* Friend Status Badge */}
                    {userProfile.status === 'friend' && (
                        <View style={styles.statusBadge}>
                            <Ionicons name="checkmark-circle" size={16} color="#34C759" />
                            <Text style={styles.statusText}>{t('friends.alreadyFriends')}</Text>
                        </View>
                    )}
                </View>
            </View>

            {/* Primary Actions (add friend, accept request) - prominent position */}
            {primaryActions.length > 0 && (
                <ItemGroup>
                    {primaryActions.map((action, index) => (
                        <Item
                            key={index}
                            title={action.title}
                            icon={action.icon}
                            onPress={action.onPress}
                            loading={action.loading}
                            showChevron={false}
                        />
                    ))}
                </ItemGroup>
            )}

            <SessionProjectLabelsContext.Provider value={projectLabel}>
            {/* Sessions shared with me by this user */}
            {filteredSharedSessions.length > 0 && (
                <ItemGroup title={t('session.sharing.sharedWithMeSessions')}>
                    {filteredSharedSessions.map((session) => (
                        <SharedSessionItem
                            key={session.id}
                            session={session}
                        />
                    ))}
                </ItemGroup>
            )}

            {/* Sessions I shared with this user */}
            {sharedByMeSessions.length > 0 && (
                <ItemGroup title={t('session.sharing.sharedByMeSessions')}>
                    {sharedByMeSessions.map(({ session, accessLevel }) => (
                        <SharedSessionItem
                            key={session.id}
                            session={{ ...session, accessLevel }}
                        />
                    ))}
                </ItemGroup>
            )}
            </SessionProjectLabelsContext.Provider>

            {/* Profile Details */}
            {/* <ItemGroup>
                <Item
                    title={t('profile.firstName')}
                    detail={userProfile.firstName || '-'}
                    showChevron={false}
                />
                <Item
                    title={t('profile.lastName')}
                    detail={userProfile.lastName || '-'}
                    showChevron={false}
                />
                <Item
                    title={t('profile.username')}
                    detail={`@${userProfile.username}`}
                    showChevron={false}
                />
                <Item
                    title={t('profile.status')}
                    detail={t(`friends.status.${userProfile.status}`)}
                    showChevron={false}
                />
            </ItemGroup> */}

            {/* Action Menu for Android/Web */}
            <ActionMenuModal
                visible={menuVisible}
                items={menuItems}
                onClose={() => setMenuVisible(false)}
            />
        </ItemList>
    );
}

function SharedSessionItem({ session, showDivider }: {
    session: Session;
    showDivider?: boolean;
}) {
    const { theme } = useUnistyles();
    const sessionStatus = useSessionStatus(session);
    const sessionName = getSessionName(session);
    const sessionSubtitle = useSessionProjectLabel(session);
    const avatarId = getSessionAvatarId(session);
    const router = useRouter();
    const isIOS = Platform.OS === 'ios';
    const isWeb = Platform.OS === 'web';

    return (
        <Pressable
            onPress={() => router.push(`/session/${session.id}`)}
            style={({ pressed }) => ({
                backgroundColor: pressed && isIOS && !isWeb ? theme.colors.surfacePressedOverlay : 'transparent',
            })}
            android_ripple={!isIOS || isWeb ? {
                color: theme.colors.surfaceRipple,
                borderless: false,
                foreground: true,
            } : undefined}
        >
            <View style={styles.sharedSessionItemInner}>
                <View style={styles.sharedSessionAvatar}>
                    <Avatar
                        id={avatarId}
                        size={48}
                        monochrome={!sessionStatus.isConnected}
                        flavor={session.metadata?.flavor || 'claude'}
                        sessionIcon={session.metadata?.sessionIcon}
                    />
                </View>
                <View style={styles.sharedSessionContent}>
                    <View style={styles.sharedSessionTitleRow}>
                        <Text style={[
                            styles.sharedSessionName,
                            { color: sessionStatus.isConnected ? theme.colors.text : theme.colors.textSecondary }
                        ]} numberOfLines={1}>
                            {sessionName}
                        </Text>
                        <Text style={styles.sharedSessionAccessLevel}>
                            {getAccessLevelLabel(session.accessLevel)}
                        </Text>
                    </View>
                    <ProjectLabelText label={sessionSubtitle} style={styles.sharedSessionSubtitle} />
                    <View style={styles.sharedSessionStatusRow}>
                        <View style={styles.sharedSessionStatusDot}>
                            <StatusDot color={sessionStatus.statusDotColor} isPulsing={sessionStatus.isPulsing} />
                        </View>
                        <Text style={[styles.sharedSessionStatusText, { color: sessionStatus.statusColor }]}>
                            {sessionStatus.statusText}
                        </Text>
                    </View>
                </View>
            </View>
            {showDivider && (
                <View style={[styles.sharedSessionDivider, { marginLeft: 80 }]} />
            )}
        </Pressable>
    );
}

const styles = StyleSheet.create((theme) => ({
    loadingContainer: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        backgroundColor: theme.colors.groupped.background,
    },
    errorContainer: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        backgroundColor: theme.colors.groupped.background,
        padding: 32,
    },
    errorText: {
        fontSize: 16,
        color: theme.colors.textSecondary,
        textAlign: 'center',
    },
    headerContainer: {
        maxWidth: layout.maxWidth,
        alignSelf: 'center',
        width: '100%',
    },
    profileCard: {
        alignItems: 'center',
        paddingVertical: 32,
        backgroundColor: theme.colors.surface,
        marginTop: 16,
        borderRadius: 12,
        marginHorizontal: 16,
    },
    githubIconButton: {
        position: 'absolute',
        top: 12,
        right: 12,
        width: 36,
        height: 36,
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 18,
        zIndex: 1,
    },
    displayName: {
        fontSize: 24,
        fontWeight: '600',
        color: theme.colors.text,
        marginBottom: 4,
    },
    username: {
        fontSize: 16,
        color: theme.colors.textSecondary,
        marginBottom: 12,
    },
    bio: {
        fontSize: 14,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        paddingHorizontal: 32,
        marginBottom: 16,
    },
    statusBadge: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: 'rgba(52, 199, 89, 0.1)',
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 16,
        marginTop: 8,
    },
    statusText: {
        fontSize: 13,
        color: '#34C759',
        marginLeft: 4,
        fontWeight: '500',
    },
    sharedSessionItemInner: {
        height: 76,
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 16,
    },
    sharedSessionAvatar: {
        width: 48,
        height: 48,
    },
    sharedSessionContent: {
        flex: 1,
        marginLeft: 16,
        justifyContent: 'center',
    },
    sharedSessionTitleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        marginBottom: 2,
    },
    sharedSessionName: {
        fontSize: 15,
        fontWeight: '500',
        flex: 1,
        ...Typography.default('semiBold'),
    },
    sharedSessionAccessLevel: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        marginLeft: 8,
        ...Typography.default(),
    },
    sharedSessionSubtitle: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        marginBottom: 4,
        ...Typography.default(),
    },
    sharedSessionStatusRow: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    sharedSessionStatusDot: {
        alignItems: 'center',
        justifyContent: 'center',
        height: 16,
        marginTop: 2,
        marginRight: 4,
    },
    sharedSessionStatusText: {
        fontSize: 12,
        fontWeight: '500',
        lineHeight: 16,
        ...Typography.default(),
    },
    sharedSessionDivider: {
        height: Platform.select({ ios: StyleSheet.hairlineWidth, default: 0 }),
        backgroundColor: theme.colors.divider,
    },
}));
