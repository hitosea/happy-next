import * as React from 'react';
import { View, ActivityIndicator, Text, Pressable, Platform } from 'react-native';
import { Image } from 'expo-image';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import TabView from './NativeBottomTabs';
import { useFriendRequests, useSocketStatus, useDootaskProfile, useProfile, useScheduledTasksDot } from '@/sync/storage';
import { sync } from '@/sync/sync';
import { getInboxTabBadge, getSessionsTabBadge, getWorkspaceTabBadge } from './nativeTabBadge';
import { useInboxHasContent } from '@/hooks/useInboxHasContent';
import { useIsTablet } from '@/utils/responsive';
import { useRouter, Stack } from 'expo-router';
import { EmptySessionsTablet } from './EmptySessionsTablet';
import { SessionsList } from './SessionsList';
import { TabBar, TabType } from './TabBar';
import { InboxView } from './InboxView';
import { SettingsViewWrapper } from './SettingsViewWrapper';
import { WorkspaceView } from './WorkspaceView';
import { SessionsListWrapper } from './SessionsListWrapper';
import { HeaderLogo } from './HeaderLogo';
import { softHeaderOptions } from './navigation/softHeader';
import { Ionicons } from '@expo/vector-icons';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { SettingsHeaderRight } from './SettingsHeaderRight';
import { InboxHeaderRight } from './InboxHeaderRight';
import { useUnifiedScanner } from '@/hooks/useUnifiedScanner';
import { DooTaskCreateSheet, useDooTaskCreateItems } from './dootask/DooTaskCreateSheet';
import { useAuth } from '@/auth/AuthContext';
import { prefetchGithubData } from '@/hooks/useGithubData';
import { shouldProvideMainHeaderRight } from './mainHeaderOptions';
import { headerMenuOptions } from './navigation/headerMenu';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import { ActionMenuModal } from './ActionMenuModal';
import { MachineSwitcherSheet } from './MachineSwitcherSheet';
import { useSessionListScope, type SessionListScope } from '@/hooks/useSessionListScope';
import { getSwitcherDot, type SessionScopeDot as Dot } from './sessionListScope';
import { SessionScopeDot } from './SessionScopeDot';
import { requestSessionListJump } from './sessionListJump';
import { useAddMachine } from '@/hooks/useAddMachine';
import { hapticsLight } from './haptics';
import { useSessionsCreateItems } from '@/hooks/useSessionsCreateItems';
import { useSelectedMachineCliUpdate } from '@/hooks/useSelectedMachineCliUpdate';
import { useCurrentScopeMarkRead } from '@/hooks/useMarkAllRead';
import { MARK_ALL_READ_MIN_COUNT } from '@/utils/markAllRead';
import { CliUpdateDot, CliUpdateIcon, cliUpdateLabel, useCliUpdateColor, webTitle } from './CliUpdateIndicator';
import { NativeMenu } from './NativeMenu';
import type { ActionMenuItem } from './ActionMenu';
import type { MachineUpdates } from '@/utils/cliUpdate';

interface MainViewProps {
    variant: 'phone' | 'sidebar';
}

const styles = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
    },
    phoneContainer: {
        flex: 1,
    },
    tabPage: {
        position: 'absolute' as const,
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
    },
    tabPageHidden: {
        opacity: 0,
        pointerEvents: 'none' as const,
    },
    sidebarContentContainer: {
        flex: 1,
        flexBasis: 0,
        flexGrow: 1,
    },
    loadingContainerWrapper: {
        flex: 1,
        flexBasis: 0,
        flexGrow: 1,
        backgroundColor: theme.colors.groupped.background,
    },
    loadingContainer: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingBottom: 32,
    },
    tabletLoadingContainer: {
        flex: 1,
        flexBasis: 0,
        flexGrow: 1,
        justifyContent: 'center',
        alignItems: 'center',
    },
    emptyStateContainer: {
        flex: 1,
        flexBasis: 0,
        flexGrow: 1,
        flexDirection: 'column',
        backgroundColor: theme.colors.groupped.background,
    },
    emptyStateContentContainer: {
        flex: 1,
        flexBasis: 0,
        flexGrow: 1,
        alignItems: 'center',
        justifyContent: 'center',
    },
    // On iOS the connection status is the system's subtitle, laid right under the title view, whose
    // 24 line (taller than the system's title label) sets it a little further down.
    titleContainer: {
        alignItems: 'center',
        justifyContent: 'center',
    },
    repoTitleRow: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    // As tall a line as createHeader's titles, without Android's font padding.
    titleText: {
        fontSize: 17,
        lineHeight: 24,
        includeFontPadding: false,
        color: theme.colors.header.tint,
        fontWeight: '600',
        ...Typography.default('semiBold'),
    },
    chevronContainer: {
        marginLeft: 4,
    },
    chevronDot: {
        position: 'absolute',
        top: -4,
        right: -8,
    },
    // The sessions tab's CLI update and "+", sized and spaced like the chat header's buttons
    headerButtons: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    capsuleButton: {
        width: 38,
        height: 38,
        alignItems: 'center',
        justifyContent: 'center',
    },
    capsuleLeadingButton: {
        marginRight: 4,
    },
    addDot: {
        position: 'absolute',
        top: Platform.OS === 'web' ? 0 : 1,
        right: Platform.OS === 'web' ? -2 : -1,
    },
    headerButton: {
        width: 32,
        height: 32,
        alignItems: 'center',
        justifyContent: 'center',
    },
    searchButton: {
        marginRight: 12,
    },
}));

// Tab header configuration
const TAB_TITLES = {
    sessions: 'tabs.sessions',
    inbox: 'tabs.inbox',
    workspace: 'tabs.workspace',
    settings: 'tabs.settings',
} as const;

const SESSIONS_TAB_DOUBLE_TAP_MS = 400;

// Active tabs
type ActiveTabType = 'sessions' | 'inbox' | 'workspace' | 'settings';

// Connection status rendered underneath the header title. On iOS the system draws it itself now,
// through the native subtitle (`headerSubtitle` → `UINavigationItem.subtitle`, iOS 26+): a custom
// title view (`headerTitle` as a component) makes UIKit drop the header's scroll-edge effect, so
// the subtitle may not live inside the title view anymore. Only the dot is lost — the text keeps
// the status color.
const useConnectionStatusSubtitle = () => {
    const { theme } = useUnistyles();
    const socketStatus = useSocketStatus();

    return React.useMemo(() => {
        const { status } = socketStatus;
        switch (status) {
            case 'connected':
                return {
                    color: theme.colors.status.connected,
                    isPulsing: false,
                    text: t('status.connected'),
                };
            case 'connecting':
                return {
                    color: theme.colors.status.connecting,
                    isPulsing: true,
                    text: t('status.connecting'),
                };
            case 'disconnected':
                return {
                    color: theme.colors.status.disconnected,
                    isPulsing: false,
                    text: t('status.disconnected'),
                };
            case 'error':
                return {
                    color: theme.colors.status.error,
                    isPulsing: false,
                    text: t('status.error'),
                };
            default:
                return {
                    color: theme.colors.status.default,
                    isPulsing: false,
                    text: '',
                };
        }
    }, [socketStatus, theme.colors.status]);
};

// Header title that opens a picker: the title with a chevron. It has to be a custom title view (a
// pressable with a chevron); the connection status under it stays the native `headerSubtitle`, as
// with a subtitle drawn in the title view the scroll edge effect under the header comes out thinner.
// An optional status dot sits on the chevron as a badge: something in the picker wants a look.
const HeaderPickerTitle = React.memo(({ title, dot = 'none', onPress }: {
    title: string;
    dot?: Dot;
    onPress?: () => void;
}) => {
    const { theme } = useUnistyles();

    return (
        <Pressable style={styles.titleContainer} onPress={onPress}>
            <View style={styles.repoTitleRow}>
                <Text style={[styles.titleText, { maxWidth: 200 }]} numberOfLines={1} ellipsizeMode="tail">
                    {title}
                </Text>
                <View style={styles.chevronContainer}>
                    <Ionicons name="chevron-down" size={13} color={theme.colors.textSecondary} />
                    <SessionScopeDot dot={dot} size={7} style={styles.chevronDot} />
                </View>
            </View>
        </Pressable>
    );
});

// Header title of the other tabs on iOS: a title view like the pickers' rather than the system's
// title label, so the subtitle under it stands as far down on every tab and doesn't jump when
// switching between them.
const HeaderPlainTitle = React.memo(({ title }: { title: string }) => (
    <View style={styles.titleContainer}>
        <Text style={[styles.titleText, { maxWidth: 200 }]} numberOfLines={1} ellipsizeMode="tail">
            {title}
        </Text>
    </View>
));

// Header title of the github tab — the repository picker.
const GitHubHeaderTitle = React.memo(({ githubRepo, onGithubRepoPress }: { githubRepo?: string | null; onGithubRepoPress?: () => void }) => {
    const repoName = githubRepo ? githubRepo.split('/').pop() || githubRepo : '';
    return <HeaderPickerTitle title={repoName || t('github.allRepos')} onPress={onGithubRepoPress} />;
});

// Header title of the sessions tab — the machine switcher.
// With one machine or none it reads "Sessions" but still opens the switcher, which is also where
// machines get added. The chevron carries the strongest dot in the switcher, so a permission
// request or finished task on another machine is not missed.
const SessionsHeaderTitle = React.memo(({ scope, onPress }: { scope: SessionListScope; onPress: () => void }) => {
    const { selection, switchable, groups, sharedDot, sharedByMeDot } = scope;
    const dot = React.useMemo(
        () => getSwitcherDot({ groups, sharedDot, sharedByMeDot }),
        [groups, sharedDot, sharedByMeDot],
    );
    let title = t('tabs.sessions');
    if (switchable) {
        if (selection === 'all') title = t('sessionScope.allMachines');
        else if (selection === 'shared') title = t('session.sharing.sharedWithMeSessions');
        else if (selection === 'sharedByMe') title = t('session.sharing.sharedByMeSessions');
        else title = scope.groups.find(group => group.id === selection)?.name ?? t('sessionScope.allMachines');
    }

    return (
        <HeaderPickerTitle
            title={title}
            dot={dot}
            onPress={onPress}
        />
    );
});

// Android and the phone-sized web show the picked machine's CLI update as a dot on the sessions
// tab's "+", whose menu then has a row for it; iOS puts its icon beside the "+", the two laid out
// like the chat header's buttons in one glass capsule.
const CLI_UPDATE_AS_DOT = Platform.OS !== 'ios';

// Android and the phone-sized web open the session search from a button beside the sessions tab's
// "+"; on iOS the phone list leads with a search field.
const SEARCH_IN_HEADER = Platform.OS !== 'ios';

// Header right button - varies by tab
// The sessions "+" starts a new session on a tap and opens its menu on a long press; a tap opens the
// menu too while a new session cannot start (`onSessionsNewSession` unset) or a CLI update dot is on it.
const HeaderRight = React.memo(({ activeTab, onDootaskCreate, onSessionsNewSession, onSessionsCreate, sessionsCreateItems, cliUpdate, onCliUpdatePress, onMarkSessionsRead, onScanPress, onManualEntryPress, isScannerLoading }: {
    activeTab: ActiveTabType;
    onDootaskCreate?: () => void;
    onSessionsNewSession?: () => void;
    onSessionsCreate?: () => void;
    sessionsCreateItems?: ActionMenuItem[];
    cliUpdate?: MachineUpdates;
    onCliUpdatePress?: () => void;
    onMarkSessionsRead?: () => void;
    onScanPress: () => void;
    onManualEntryPress: () => void;
    isScannerLoading: boolean;
}) => {
    const router = useRouter();
    const { theme } = useUnistyles();

    if (activeTab === 'sessions') {
        const addLabel = t('sessionScope.addMenu');
        const hasCliUpdate = !!cliUpdate && cliUpdate.state !== 'none';
        // Only show the mark-all-read icon when "+" is otherwise alone (iOS without a CLI update icon).
        const showMarkRead = !CLI_UPDATE_AS_DOT && !SEARCH_IN_HEADER && !hasCliUpdate && !!onMarkSessionsRead;
        if (CLI_UPDATE_AS_DOT || (!hasCliUpdate && !showMarkRead)) {
            // While the dot shows, a tap opens the menu, where its update row is
            const hasDot = hasCliUpdate;
            const addButton = (
                <Pressable
                    ref={webTitle(addLabel)}
                    onPress={hasDot ? onSessionsCreate : onSessionsNewSession ?? onSessionsCreate}
                    onLongPress={onSessionsCreate}
                    hitSlop={15}
                    style={styles.headerButton}
                    accessibilityLabel={addLabel}
                >
                    <Ionicons name="add-outline" size={28} color={theme.colors.header.tint} />
                    {cliUpdate && <CliUpdateDot update={cliUpdate} size={6} style={styles.addDot} />}
                </Pressable>
            );
            if (!SEARCH_IN_HEADER) return addButton;
            const searchLabel = t('sessionScope.search');
            return (
                <View style={styles.headerButtons}>
                    <Pressable
                        onPress={() => router.push('/search')}
                        hitSlop={15}
                        style={[styles.headerButton, styles.searchButton]}
                        accessibilityRole="search"
                        accessibilityLabel={searchLabel}
                    >
                        <Ionicons name="search-outline" size={22} color={theme.colors.header.tint} />
                    </Pressable>
                    {addButton}
                </View>
            );
        }
        const markReadLabel = t('sessionScope.markAllRead');
        return (
            <View style={styles.headerButtons}>
                {/* A long press anywhere on the capsule opens the "+" menu, out of the button pressed */}
                {hasCliUpdate && cliUpdate ? (
                    <NativeMenu
                        items={sessionsCreateItems ?? []}
                        activation="longPress"
                        onPress={onCliUpdatePress}
                        onFallbackOpen={onSessionsCreate ?? (() => {})}
                        style={styles.capsuleLeadingButton}
                    >
                        <View style={styles.capsuleButton} accessible accessibilityRole="button" accessibilityLabel={cliUpdateLabel(cliUpdate)}>
                            <CliUpdateIcon update={cliUpdate} size={24} />
                        </View>
                    </NativeMenu>
                ) : (
                    <NativeMenu
                        items={sessionsCreateItems ?? []}
                        activation="longPress"
                        onPress={onMarkSessionsRead}
                        onFallbackOpen={onSessionsCreate ?? (() => {})}
                        style={styles.capsuleLeadingButton}
                    >
                        <View style={styles.capsuleButton} accessible accessibilityRole="button" accessibilityLabel={markReadLabel}>
                            <Ionicons name="checkmark-done-outline" size={22} color={theme.colors.header.tint} />
                        </View>
                    </NativeMenu>
                )}
                {/* The native iOS menu of the header's own "+", here opened from a custom button */}
                <NativeMenu
                    items={sessionsCreateItems ?? []}
                    activation={onSessionsNewSession ? 'longPress' : 'press'}
                    onPress={onSessionsNewSession}
                    onFallbackOpen={onSessionsCreate ?? (() => {})}
                >
                    <View style={styles.capsuleButton} accessibilityLabel={addLabel}>
                        <Ionicons name="add" size={26} color={theme.colors.header.tint} />
                    </View>
                </NativeMenu>
            </View>
        );
    }

    if (activeTab === 'inbox') {
        return <InboxHeaderRight />;
    }

    if (activeTab === 'workspace') {
        return null;
    }

    if (activeTab === 'settings') {
        return (
            <SettingsHeaderRight
                onScanPress={onScanPress}
                onManualEntryPress={onManualEntryPress}
                isLoading={isScannerLoading}
            />
        );
    }

    return null;
});

export const MainView = React.memo(({ variant }: MainViewProps) => {
    const { theme } = useUnistyles();
    const sessionScope = useSessionListScope();
    const sessionListViewData = sessionScope.data;
    const isTablet = useIsTablet();
    const router = useRouter();
    const friendRequests = useFriendRequests();
    const scheduledTasksDot = useScheduledTasksDot();
    const connectionStatus = useConnectionStatusSubtitle();
    const dootaskProfile = useDootaskProfile();
    const inboxHasContent = useInboxHasContent();
    const showDootaskTab = !!dootaskProfile;
    const { launchScanner, enterUrlManually, isLoading: isScannerLoading } = useUnifiedScanner();
    const profile = useProfile();
    const showGithubTab = !!profile?.github;
    const { credentials } = useAuth();

    const [activeTab, setActiveTab] = React.useState<TabType>('sessions');

    // Keep scheduled tasks loaded in phone mode so the bottom Workspace tab dot reflects
    // running/finished tasks even before the user visits the Workspace tab.
    React.useEffect(() => {
        if (variant === 'phone' && !isTablet) {
            void sync.refreshScheduledTasks();
        }
    }, [variant, isTablet]);

    const handleNewSession = React.useCallback(() => {
        router.push('/new');
    }, [router]);

    // Two taps on the already selected sessions tab in quick succession jump the list to the next
    // session that wants a look (see sessionListJump).
    const lastSessionsTabTapRef = React.useRef(0);
    const handleTabReselect = React.useCallback((tab: TabType) => {
        if (tab !== 'sessions') return;
        const now = Date.now();
        if (now - lastSessionsTabTapRef.current < SESSIONS_TAB_DOUBLE_TAP_MS) {
            lastSessionsTabTapRef.current = 0;
            requestSessionListJump();
        } else {
            lastSessionsTabTapRef.current = now;
        }
    }, []);

    const handleTabPress = React.useCallback((tab: TabType) => {
        if (tab === activeTab) handleTabReselect(tab);
        setActiveTab(tab);
    }, [activeTab, handleTabReselect]);

    const [createMenuVisible, setCreateMenuVisible] = React.useState(false);

    const handleCreatePress = React.useCallback(() => {
        hapticsLight();
        setCreateMenuVisible(true);
    }, []);

    const handleCreateMenuClose = React.useCallback(() => {
        setCreateMenuVisible(false);
    }, []);

    const handleSelectTask = React.useCallback(() => {
        router.push('/dootask/add-task');
    }, [router]);

    const handleSelectProject = React.useCallback(() => {
        router.push('/dootask/add-project');
    }, [router]);

    const dootaskCreateItems = useDooTaskCreateItems(handleSelectTask, handleSelectProject);

    const machineSwitcherRef = React.useRef<BottomSheetModal>(null);
    const handleOpenMachineSwitcher = React.useCallback(() => {
        machineSwitcherRef.current?.present();
    }, []);
    const addMachine = useAddMachine();
    const [sessionsMenuVisible, setSessionsMenuVisible] = React.useState(false);
    const handleSessionsCreatePress = React.useCallback(() => {
        hapticsLight();
        setSessionsMenuVisible(true);
    }, []);
    const handleSessionsMenuClose = React.useCallback(() => setSessionsMenuVisible(false), []);
    const sessionsCreateItems = useSessionsCreateItems(sessionScope, addMachine);
    // A tap on the "+" starts a new session (the first create item) when it can start
    const newSessionItem = sessionsCreateItems[0];
    const handleSessionsNewSession = newSessionItem.disabled ? undefined : newSessionItem.onPress;
    const cliUpdate = useSelectedMachineCliUpdate(sessionScope.selection);
    const cliUpdateColor = useCliUpdateColor(cliUpdate.update);
    const { unreadCount: unreadSessionsCount, markCurrentScopeRead } = useCurrentScopeMarkRead(sessionScope);
    // While the machine's CLI has an update, the "+" menu has a row that opens it, whether the update
    // shows as a dot on the "+" or as its own icon beside it
    const sessionsMenuItems = React.useMemo(() => cliUpdate.update.state !== 'none'
        ? [...sessionsCreateItems, {
            label: cliUpdateLabel(cliUpdate.update),
            icon: cliUpdate.update.state === 'failed'
                ? { ionicon: 'alert-circle-outline', sfSymbol: 'exclamationmark.circle' }
                : { ionicon: 'arrow-up-circle-outline', sfSymbol: 'arrow.up.circle' },
            color: cliUpdateColor,
            onPress: cliUpdate.open,
            startsSection: true,
        } satisfies ActionMenuItem]
        : sessionsCreateItems, [sessionsCreateItems, cliUpdate.update, cliUpdate.open, cliUpdateColor]);
    // On iOS a CLI update or unread mark-all-read action takes the "+" out of the native header
    // items, into a custom 2-button capsule beside it
    const canMarkSessionsRead = unreadSessionsCount >= MARK_ALL_READ_MIN_COUNT;
    const sessionsHeaderMenu = cliUpdate.update.state === 'none' && !canMarkSessionsRead ? sessionsCreateItems : null;

    // Web fallback content swap
    const renderTabContent = React.useCallback(() => {
        switch (activeTab) {
            case 'inbox':
                return <InboxView />;
            case 'workspace':
                return <WorkspaceView />;
            case 'settings':
                return <SettingsViewWrapper />;
            case 'sessions':
            default:
                return <SessionsListWrapper />;
        }
    }, [activeTab]);

    // Native tab routes for react-native-bottom-tabs
    const sessionsDot = React.useMemo(
        () => getSwitcherDot({
            groups: sessionScope.groups,
            sharedDot: sessionScope.sharedDot,
            sharedByMeDot: sessionScope.sharedByMeDot,
        }),
        [sessionScope.groups, sessionScope.sharedDot, sessionScope.sharedByMeDot],
    );

    type NativeTabRoute = {
        key: TabType;
        title: string;
        focusedIcon: any;
        badge?: string;
        badgeBackgroundColor?: string;
        badgeTextColor?: string;
    };
    const inboxTabBadge = getInboxTabBadge(
        friendRequests.length,
        inboxHasContent,
        theme.colors.status.error,
    );
    const sessionsTabBadge = getSessionsTabBadge(sessionsDot);
    const workspaceTabBadge = getWorkspaceTabBadge(scheduledTasksDot);
    const nativeTabRoutes = React.useMemo<NativeTabRoute[]>(() => [
        {
            key: 'inbox',
            title: t('tabs.inbox'),
            focusedIcon: require('@/assets/images/navigation/inbox.png'),
            ...inboxTabBadge,
        },
        {
            key: 'sessions',
            title: t('tabs.sessions'),
            focusedIcon: require('@/assets/images/navigation/session.png'),
            ...sessionsTabBadge,
        },
        {
            key: 'workspace',
            title: t('tabs.workspace'),
            focusedIcon: require('@/assets/images/navigation/workspace.png'),
            ...workspaceTabBadge,
        },
        {
            key: 'settings',
            title: t('tabs.settings'),
            focusedIcon: require('@/assets/images/navigation/setting.png'),
        },
    ], [
        inboxTabBadge.badge,
        inboxTabBadge.badgeBackgroundColor,
        inboxTabBadge.badgeTextColor,
        sessionsTabBadge.badge,
        sessionsTabBadge.badgeBackgroundColor,
        sessionsTabBadge.badgeTextColor,
        workspaceTabBadge.badge,
        workspaceTabBadge.badgeBackgroundColor,
        workspaceTabBadge.badgeTextColor,
    ]);
    const nativeActiveIndex = Math.max(0, nativeTabRoutes.findIndex(r => r.key === activeTab));
    const nativeNavigationState = React.useMemo(
        () => ({ index: nativeActiveIndex, routes: nativeTabRoutes }),
        [nativeActiveIndex, nativeTabRoutes],
    );
    const nativeTabBarStyle = React.useMemo(
        () => ({ backgroundColor: theme.colors.surface }),
        [theme.colors.surface],
    );
    const nativeTabLabelStyle = React.useMemo(
        () => (Platform.OS === 'android' ? { fontSize: 11 } : undefined),
        [],
    );
    const nativeTabRoutesRef = React.useRef(nativeTabRoutes);
    nativeTabRoutesRef.current = nativeTabRoutes;
    const activeTabRef = React.useRef(activeTab);
    activeTabRef.current = activeTab;
    const handleNativeIndexChange = React.useCallback((idx: number) => {
        const next = nativeTabRoutesRef.current[idx];
        if (!next) return;
        // The native tab bar reports a tap on the selected tab as a change to the same index.
        if (next.key === activeTabRef.current) handleTabReselect(next.key);
        setActiveTab(next.key);
    }, [handleTabReselect]);
    const renderNativeScene = React.useCallback(({ route }: { route: NativeTabRoute }) => {
        switch (route.key) {
            case 'sessions': return <SessionsListWrapper />;
            case 'inbox': return <InboxView />;
            case 'workspace': return <WorkspaceView />;
            case 'settings': return <SettingsViewWrapper />;
            default: return null;
        }
    }, []);

    // Sidebar variant
    if (variant === 'sidebar') {
        // Loading state
        if (sessionListViewData === null) {
            return (
                <View style={styles.sidebarContentContainer}>
                    <View style={styles.tabletLoadingContainer}>
                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                    </View>
                </View>
            );
        }

        // Empty state — unless there are machines to switch between, which the list's rail shows
        if (sessionListViewData.length === 0 && sessionScope.disconnectedSessions.length === 0 && !sessionScope.switchable) {
            return (
                <View style={styles.sidebarContentContainer}>
                    <View style={styles.emptyStateContainer}>
                        <EmptySessionsTablet />
                    </View>
                </View>
            );
        }

        // Sessions list
        return (
            <View style={styles.sidebarContentContainer}>
                <SessionsList />
            </View>
        );
    }

    // Phone variant
    // Tablet in phone mode - special case (when showing index view on tablets, show empty view)
    if (isTablet) {
        // Just show an empty view on tablets for the index view
        // The sessions list is shown in the sidebar, so the main area should be blank.
        // Also explicitly clear any phone-mode header options that may have been set
        // before the window resized into tablet split view.
        return (
            <>
                <Stack.Screen options={{ headerShown: false }} />
                <View style={styles.emptyStateContentContainer}>
                    <Image
                        source={theme.dark
                            ? require('@/assets/images/logo-white.svg')
                            : require('@/assets/images/logo-black.svg')}
                        contentFit="contain"
                        style={{ width: 92, height: 92, opacity: 0.11 }}
                    />
                </View>
            </>
        );
    }

    // Regular phone mode with tabs
    const stackScreen = (
        <Stack.Screen
            options={{
                headerShown: true,
                ...softHeaderOptions,
                headerTitle: activeTab === 'sessions'
                    ? () => <SessionsHeaderTitle scope={sessionScope} onPress={handleOpenMachineSwitcher} />
                    : Platform.OS === 'ios'
                        ? () => <HeaderPlainTitle title={t(TAB_TITLES[activeTab as ActiveTabType])} />
                        : t(TAB_TITLES[activeTab as ActiveTabType]),
                headerSubtitle: connectionStatus.text || undefined,
                headerSubtitleColor: connectionStatus.color,
                headerLeft: () => <HeaderLogo />,
                headerRight: shouldProvideMainHeaderRight(activeTab)
                    ? () => (
                        <HeaderRight
                            activeTab={activeTab as ActiveTabType}
                            onSessionsNewSession={handleSessionsNewSession}
                            onSessionsCreate={handleSessionsCreatePress}
                            sessionsCreateItems={sessionsMenuItems}
                            cliUpdate={cliUpdate.update}
                            onCliUpdatePress={cliUpdate.open}
                            onMarkSessionsRead={canMarkSessionsRead ? markCurrentScopeRead : undefined}
                            onScanPress={launchScanner}
                            onManualEntryPress={enterUrlManually}
                            isScannerLoading={isScannerLoading}
                        />
                    )
                    : undefined,
                ...headerMenuOptions(
                    activeTab === 'sessions' ? sessionsHeaderMenu : null,
                    {
                        icon: 'plus',
                        label: t('sessionScope.addMenu'),
                        onPress: activeTab === 'sessions' ? handleSessionsNewSession : undefined,
                        haptic: true,
                    },
                ),
            }}
        />
    );

    const dootaskSheet = showDootaskTab && (
        <DooTaskCreateSheet
            visible={createMenuVisible}
            onClose={handleCreateMenuClose}
            onSelectTask={handleSelectTask}
            onSelectProject={handleSelectProject}
        />
    );

    const sessionsSheets = (
        <>
            <MachineSwitcherSheet ref={machineSwitcherRef} onAddMachine={addMachine} />
            <ActionMenuModal
                visible={sessionsMenuVisible}
                items={sessionsMenuItems}
                onClose={handleSessionsMenuClose}
                deferItemPress
            />
        </>
    );

    // Web: keep state-based content swap + custom TabBar (no native tab bar primitives on web)
    if (Platform.OS === 'web') {
        return (
            <>
                {stackScreen}
                <View style={styles.phoneContainer}>
                    {renderTabContent()}
                </View>
                <TabBar
                    activeTab={activeTab}
                    onTabPress={handleTabPress}
                    inboxBadgeCount={friendRequests.length}
                    sessionsDot={sessionsDot}
                    workspaceDot={scheduledTasksDot}
                />
                {dootaskSheet}
                {sessionsSheets}
            </>
        );
    }

    // Native (iOS / Android): use real UITabBar / Material BottomNavigationView
    return (
        <>
            {stackScreen}
            <View style={styles.phoneContainer}>
                <TabView
                    // Native selection can retain stale indices when an integration inserts a tab.
                    key={nativeTabRoutes.map((route) => route.key).join(':')}
                    navigationState={nativeNavigationState}
                    onIndexChange={handleNativeIndexChange}
                    renderScene={renderNativeScene}
                    tabBarActiveTintColor={theme.colors.text}
                    tabBarInactiveTintColor={theme.colors.textSecondary}
                    activeIndicatorColor={theme.colors.transparent}
                    tabBarStyle={nativeTabBarStyle}
                    translucent={false}
                    scrollEdgeAppearance="opaque"
                    labeled={Platform.OS === 'android' ? true : undefined}
                    tabLabelStyle={nativeTabLabelStyle}
                    hapticFeedbackEnabled
                />
            </View>
            {dootaskSheet}
            {sessionsSheets}
        </>
    );
});
