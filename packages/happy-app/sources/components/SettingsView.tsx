import { View, Pressable, Platform } from 'react-native';
import { Image } from 'expo-image';
import * as React from 'react';
import { Text } from '@/components/StyledText';
import { useRouter } from 'expo-router';
import { Ionicons, Octicons } from '@expo/vector-icons';
import { MachineIcon } from './MachineAvatar';
import Constants from 'expo-constants';
import { isTauriDesktop } from '@/utils/tauri';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { useAllMachines, useAllSessions, useLocalSettingMutable, useProfile, useSetting, useSettingMutable } from '@/sync/storage';
import { trackWhatsNewClicked } from '@/track';
import { Modal } from '@/modal';
import { useMultiClick } from '@/hooks/useMultiClick';
import { isMachineOnline } from '@/utils/machineUtils';
import type { Machine } from '@/sync/storageTypes';
import { mergeMachineOrder } from '@/utils/machineOrder';
import { SortableList } from '@/components/SortableList';
import { useUnistyles } from 'react-native-unistyles';
import { layout } from '@/components/layout';
import { getDisplayName, getAvatarUrl, getBio } from '@/sync/profile';
import { Avatar } from '@/components/Avatar';
import { t } from '@/text';
import { useMainTabBottomPadding } from '@/hooks/useMainTabBottomPadding';
import { openExternalUrl } from '@/utils/tauri';
import { useIsTablet } from '@/utils/responsive';
import { getMachineUpdates } from '@/utils/cliUpdate';
import { CliUpdateIcon } from '@/components/CliUpdateIndicator';
import { useDooTaskConnection, useGitHubConnection } from '@/hooks/useConnectedIntegrations';
import { buildProjectSettingsHref, collectKnownProjects, hasProjectSessionOverrides } from '@/utils/projectSettings';
import { formatPathRelativeToHome } from '@/utils/sessionUtils';
import { formatAgentLabel } from '@/components/projectSettings/shared';

const INITIAL_VISIBLE_PROJECTS = 6;

const machineKey = (machine: Machine) => machine.id;
// A machine's CLI update icon stands where Item's chevron would be, centered on it
const chevronSize = Platform.OS === 'ios' ? 17 : 24;
const cliUpdateIconSize = Platform.OS === 'ios' ? 22 : 24;
const cliUpdateIconOverhang = (cliUpdateIconSize - chevronSize) / 2;

export const SettingsView = React.memo(function SettingsView() {
    const { theme } = useUnistyles();
    const router = useRouter();
    const isTablet = useIsTablet();
    const appVersion = Constants.expoConfig?.version || '1.0.0';
    const [devModeEnabled, setDevModeEnabled] = useLocalSettingMutable('devModeEnabled');
    const experiments = useSetting('experiments');
    // Already in the shared machine order; reordered with the action beside the title.
    const machines = useAllMachines();
    const sessions = useAllSessions();
    const recentMachinePaths = useSetting('recentMachinePaths');
    const favoriteDirectories = useSetting('favoriteDirectories');
    const projectSettings = useSetting('projectSettings');
    const [showAllProjects, setShowAllProjects] = React.useState(false);
    const machinesById = React.useMemo(() => {
        const map = new Map<string, Machine>();
        for (const machine of machines) {
            map.set(machine.id, machine);
        }
        return map;
    }, [machines]);
    const defaultProjectMachineId = recentMachinePaths[0]?.machineId ?? machines[0]?.id ?? null;
    const knownProjects = React.useMemo(
        () => collectKnownProjects({
            sessions,
            recentMachinePaths,
            favoriteDirectories,
            projectSettings,
            machines,
            defaultMachineId: defaultProjectMachineId,
        }),
        [sessions, recentMachinePaths, favoriteDirectories, projectSettings, machines, defaultProjectMachineId],
    );
    const visibleProjects = React.useMemo(
        () => (showAllProjects ? knownProjects : knownProjects.slice(0, INITIAL_VISIBLE_PROJECTS)),
        [knownProjects, showAllProjects],
    );
    const hasMoreProjects = knownProjects.length > INITIAL_VISIBLE_PROJECTS;
    const [machineOrder, setMachineOrder] = useSettingMutable('machineOrder');
    const saveMachineOrder = React.useCallback(
        (ids: string[]) => setMachineOrder(mergeMachineOrder(machineOrder, ids)),
        [machineOrder, setMachineOrder],
    );
    // One machine row; while reordering it carries the drag handle instead of opening the machine.
    const renderMachineItem = (machine: (typeof machines)[number], reorderHandle?: React.ReactNode, isLast?: boolean) => {
        const isOnline = isMachineOnline(machine);
        const host = machine.metadata?.host || 'Unknown';
        const displayName = machine.metadata?.displayName;
        const platform = machine.metadata?.platform || '';

        // Use displayName if available, otherwise use host
        const title = displayName || host;

        // Build subtitle: show hostname if different from title, plus platform and status
        let subtitle = '';
        if (displayName && displayName !== host) {
            subtitle = host;
        }
        if (platform) {
            subtitle = subtitle ? `${subtitle} • ${platform}` : platform;
        }
        subtitle = subtitle ? `${subtitle} • ${isOnline ? t('status.online') : t('status.offline')}` : (isOnline ? t('status.online') : t('status.offline'));
        const cliUpdate = getMachineUpdates(machine);

        return (
            <Item
                key={machine.id}
                title={title}
                subtitle={subtitle}
                icon={
                    <MachineIcon
                        machineId={machine.id}
                        size={29}
                        statusColor={isOnline ? theme.colors.status.connected : theme.colors.status.disconnected}
                        fallback={
                            <Ionicons
                                name="desktop-outline"
                                size={29}
                                color={isOnline ? theme.colors.status.connected : theme.colors.status.disconnected}
                            />
                        }
                    />
                }
                onPress={reorderHandle ? undefined : () => router.push(`/machine/${machine.id}`)}
                showChevron={!reorderHandle}
                // Reordering rows sit in a list of their own, outside ItemGroup's dividers.
                showDivider={reorderHandle ? !isLast : undefined}
                // A CLI or agent CLI update, as in the machine switcher, stands where the chevron would be; tapping
                // it opens the machine scrolled to its CLI version, as the session list's banner does.
                rightElement={reorderHandle ?? (cliUpdate.state !== 'none' ? (
                    <Pressable
                        onPress={() => router.push(`/machine/${machine.id}?focus=cli`)}
                        hitSlop={10}
                        // Centered on the chevron's box (Item's chevron size, 4 to its left), so it lines up with
                        // the other rows' chevrons; the wider icon spills evenly past both sides of that box.
                        style={{ marginLeft: 4 - cliUpdateIconOverhang, marginRight: -cliUpdateIconOverhang }}
                    >
                        <CliUpdateIcon update={cliUpdate} size={cliUpdateIconSize} />
                    </Pressable>
                ) : undefined)}
            />
        );
    };

    const [reorderingMachines, setReorderingMachines] = React.useState(false);
    const canReorderMachines = machines.length >= 2;
    React.useEffect(() => {
        if (!canReorderMachines) setReorderingMachines(false);
    }, [canReorderMachines]);
    const profile = useProfile();
    const displayName = getDisplayName(profile);
    const avatarUrl = getAvatarUrl(profile);
    const bio = getBio(profile);
    const tabBottomPadding = useMainTabBottomPadding();

    const handleGitHub = async () => {
        await openExternalUrl('https://github.com/hitosea/happy-next');
    };

    const handleReportIssue = async () => {
        await openExternalUrl('https://github.com/hitosea/happy-next/issues');
    };

    // Use the multi-click hook for version clicks
    const handleVersionClick = useMultiClick(() => {
        // Toggle dev mode
        const newDevMode = !devModeEnabled;
        setDevModeEnabled(newDevMode);
        Modal.alert(
            t('modals.developerMode'),
            newDevMode ? t('modals.developerModeEnabled') : t('modals.developerModeDisabled')
        );
    }, {
        requiredClicks: 10,
        resetTimeout: 2000
    });

    const {
        isGitHubConnected,
        connectingGitHub,
        disconnectingGitHub,
        connectGitHub,
        handleDisconnectGitHub,
    } = useGitHubConnection();

    const {
        isDootaskConnected,
        dootaskProfile,
        connectingDootask,
        disconnectingDootask,
        connectDootask,
        handleDisconnectDootask,
    } = useDooTaskConnection();

    return (
        <ItemList style={{ paddingTop: 0 }} containerStyle={{ paddingBottom: tabBottomPadding }}>
            {/* App Info Header */}
            <View style={{ maxWidth: layout.maxWidth, alignSelf: 'center', width: '100%' }}>
                <View style={{ alignItems: 'center', paddingVertical: 24, marginTop: 16 }}>
                    {profile.firstName ? (
                        // Profile view: Avatar + name + version
                        <>
                            <View style={{ marginBottom: 12 }}>
                                <Avatar
                                    id={profile.id}
                                    size={90}
                                    imageUrl={avatarUrl}
                                    thumbhash={profile.avatar?.thumbhash}
                                />
                            </View>
                            <Text style={{ fontSize: 20, fontWeight: '600', color: theme.colors.text, marginBottom: bio ? 4 : 8 }}>
                                {displayName}
                            </Text>
                            {bio && (
                                <Text style={{ fontSize: 14, color: theme.colors.textSecondary, textAlign: 'center', marginBottom: 8, paddingHorizontal: 16 }}>
                                    {bio}
                                </Text>
                            )}
                        </>
                    ) : (
                        // Logo view: Original logo + version
                        <>
                            <Image
                                source={theme.dark ? require('@/assets/images/logotype-light.svg') : require('@/assets/images/logotype-dark.svg')}
                                contentFit="contain"
                                style={{ width: 300, height: 90, marginBottom: 12 }}
                            />
                        </>
                    )}
                </View>
            </View>

            {/* Connected Accounts (on phone these live in the Workspace tab; kept here on tablet/desktop where there is no Workspace tab) */}
            {isTablet && (
                <ItemGroup title={t('settings.connectedAccounts')}>
                    <Item
                        title={t('settings.github')}
                        subtitle={isGitHubConnected
                            ? t('settings.githubConnected', { login: profile.github?.login! })
                            : t('settings.connectGithubAccount')
                        }
                        icon={
                            <Ionicons
                                name="logo-github"
                                size={29}
                                color={isGitHubConnected ? theme.colors.status.connected : theme.colors.textSecondary}
                            />
                        }
                        onPress={isGitHubConnected ? handleDisconnectGitHub : connectGitHub}
                        loading={connectingGitHub || disconnectingGitHub}
                        showChevron={false}
                    />
                    <Item
                        title={t('dootask.title')}
                        subtitle={isDootaskConnected
                            ? t('settings.dootaskConnected', { username: dootaskProfile!.username })
                            : t('settings.connectDootask')
                        }
                        icon={
                            <Image
                                source={require('@/assets/images/icon-dootask-outline.png')}
                                style={{ width: 29, height: 29 }}
                                contentFit="contain"
                            />
                        }
                        onPress={isDootaskConnected ? handleDisconnectDootask : connectDootask}
                        loading={connectingDootask || disconnectingDootask}
                        showChevron={false}
                    />
                </ItemGroup>
            )}

            {/* Social */}
            {/* <ItemGroup title={t('settings.social')}>
                <Item
                    title={t('navigation.friends')}
                    subtitle={t('friends.manageFriends')}
                    icon={<Ionicons name="people-outline" size={29} color="#007AFF" />}
                    onPress={() => router.push('/friends')}
                />
            </ItemGroup> */}

            {/* Machines, in the user's order (the action beside the title reorders them) */}
            {machines.length > 0 && (
                <ItemGroup
                    title={t('settings.machines')}
                    headerAction={canReorderMachines ? {
                        label: reorderingMachines ? t('settings.reorderMachinesDone') : t('settings.reorderMachines'),
                        highlighted: reorderingMachines,
                        onPress: () => setReorderingMachines(value => !value),
                    } : undefined}
                >
                    {reorderingMachines ? (
                        <SortableList
                            items={machines}
                            keyOf={machineKey}
                            onReorder={saveMachineOrder}
                            renderHandle={(dragging) => (
                                <View style={{ padding: 6 }}>
                                    <Ionicons
                                        name="reorder-three-outline"
                                        size={24}
                                        color={dragging ? theme.colors.textLink : theme.colors.textSecondary}
                                    />
                                </View>
                            )}
                            renderItem={(machine, handle, _dragging, isLast) => renderMachineItem(machine, handle, isLast)}
                        />
                    ) : machines.map(machine => renderMachineItem(machine))}
                </ItemGroup>
            )}

            {/* Projects aggregated from sessions, recent paths, favorites and managed settings */}
            {knownProjects.length > 0 && (
                <ItemGroup title={t('projectSettings.projectsGroupTitle')}>
                    {visibleProjects.map((project) => {
                        const machine = machinesById.get(project.machineId);
                        const machineName = machine?.metadata?.displayName
                            || machine?.metadata?.host
                            || project.machineId
                            || t('projectSettings.unknownMachine');
                        const formattedPath = formatPathRelativeToHome(project.path, machine?.metadata?.homeDir);
                        const subtitle = `${machineName} · ${formattedPath}`;
                        // A custom name alone is not a configuration: it shows as the title already.
                        const hasOverrides = hasProjectSessionOverrides(project.managedSettings);
                        const detail = hasOverrides
                            ? (project.managedSettings?.defaultAgent
                                ? formatAgentLabel(project.managedSettings.defaultAgent)
                                : t('projectSettings.configuredBadge'))
                            : undefined;

                        return (
                            <Item
                                key={project.key}
                                title={project.name || formattedPath}
                                subtitle={subtitle}
                                subtitleEllipsizeMode="middle"
                                detail={detail}
                                icon={
                                    <Ionicons
                                        name="folder-outline"
                                        size={29}
                                        color={hasOverrides || project.activeSessionCount > 0 ? '#007AFF' : theme.colors.textSecondary}
                                    />
                                }
                                onPress={() => router.push(buildProjectSettingsHref(project.machineId, project.path) as any)}
                            />
                        );
                    })}
                    {hasMoreProjects && (
                        <Item
                            title={showAllProjects
                                ? t('projectSettings.showLessProjects')
                                : t('projectSettings.showAllProjects', { count: knownProjects.length })}
                            icon={
                                <Ionicons
                                    name={showAllProjects ? 'chevron-up-outline' : 'chevron-down-outline'}
                                    size={22}
                                    color={theme.colors.textLink}
                                />
                            }
                            titleStyle={{ color: theme.colors.textLink }}
                            showChevron={false}
                            onPress={() => setShowAllProjects((prev) => !prev)}
                        />
                    )}
                </ItemGroup>
            )}

            {/* History (on phone these live in the Workspace tab; kept here on tablet/desktop where there is no Workspace tab) */}
            {isTablet && (
                <ItemGroup title={t('settings.history')}>
                    <Item
                        title={t('sessionHistory.title')}
                        subtitle={t('settings.sessionHistorySubtitle')}
                        icon={<Ionicons name="time-outline" size={29} color="#007AFF" />}
                        onPress={() => router.push('/session/recent')}
                    />
                    <Item
                        title={t('agentHistory.title')}
                        subtitle={t('settings.agentHistorySubtitle')}
                        icon={<Ionicons name="albums-outline" size={29} color="#007AFF" />}
                        onPress={() => router.push('/session/history')}
                    />
                </ItemGroup>
            )}

            {/* Features */}
            <ItemGroup title={t('settings.features')}>
                <Item
                    title={t('settings.account')}
                    subtitle={t('settings.accountSubtitle')}
                    icon={<Ionicons name="person-circle-outline" size={29} color="#007AFF" />}
                    onPress={() => router.push('/settings/account')}
                />
                <Item
                    title={t('settings.appearance')}
                    subtitle={t('settings.appearanceSubtitle')}
                    icon={<Ionicons name="color-palette-outline" size={29} color="#5856D6" />}
                    onPress={() => router.push('/settings/appearance')}
                />
                <Item
                    title={t('settings.voiceAssistant')}
                    subtitle={t('settings.voiceAssistantSubtitle')}
                    icon={<Ionicons name="mic-outline" size={29} color="#34C759" />}
                    onPress={() => router.push('/settings/voice')}
                />
                {isTauriDesktop() && (
                    <Item
                        title={t('desktopUpdate.title')}
                        subtitle={t('desktopUpdate.settingsSubtitle')}
                        icon={<Ionicons name="cloud-download-outline" size={29} color="#007AFF" />}
                        onPress={() => router.push('/settings/software-update')}
                    />
                )}
                {isTauriDesktop() && (
                    <Item
                        title={t('settingsDesktop.diagnosticsTitle')}
                        subtitle={t('settingsDesktop.diagnosticsSubtitle')}
                        icon={<Ionicons name="pulse-outline" size={29} color="#34C759" />}
                        onPress={() => router.push('/settings/desktop-diagnostics')}
                    />
                )}
                {(Platform.OS !== 'web' || isTauriDesktop()) && (
                    <Item
                        title={t('settings.notifications')}
                        subtitle={t('settings.notificationsSubtitle')}
                        icon={<Ionicons name="notifications-outline" size={29} color="#FF2D55" />}
                        onPress={() => router.push('/settings/notifications')}
                    />
                )}
                {isTablet && (
                    <Item
                        title={t('quickCommands.title')}
                        subtitle={t('quickCommands.subtitle')}
                        icon={<Octicons name="zap" size={26} color="#FF9500" />}
                        onPress={() => router.push('/quick-commands')}
                    />
                )}
                <Item
                    title={t('settings.featuresTitle')}
                    subtitle={t('settings.featuresSubtitle')}
                    icon={<Ionicons name="flask-outline" size={29} color="#FF9500" />}
                    onPress={() => router.push('/settings/features')}
                />
                {isTablet && experiments && (
                    <Item
                        title={t('settings.usage')}
                        subtitle={t('settings.usageSubtitle')}
                        icon={<Ionicons name="analytics-outline" size={29} color="#007AFF" />}
                        onPress={() => router.push('/settings/usage')}
                    />
                )}
            </ItemGroup>

            {/* Developer */}
            {(__DEV__ || devModeEnabled) && (
                <ItemGroup title={t('settings.developer')}>
                    <Item
                        title={t('settings.developerTools')}
                        icon={<Ionicons name="construct-outline" size={29} color="#5856D6" />}
                        onPress={() => router.push('/dev')}
                    />
                </ItemGroup>
            )}

            {/* About */}
            <ItemGroup title={t('settings.about')} footer={t('settings.aboutFooter')}>
                <Item
                    title={t('settings.whatsNew')}
                    subtitle={t('settings.whatsNewSubtitle')}
                    icon={<Ionicons name="sparkles-outline" size={29} color="#FF9500" />}
                    onPress={() => {
                        trackWhatsNewClicked();
                        router.push('/changelog');
                    }}
                />
                <Item
                    title={t('settings.github')}
                    icon={<Ionicons name="logo-github" size={29} color={theme.colors.text} />}
                    detail="hitosea/happy-next"
                    onPress={handleGitHub}
                />
                <Item
                    title={t('settings.reportIssue')}
                    icon={<Ionicons name="bug-outline" size={29} color="#FF3B30" />}
                    onPress={handleReportIssue}
                />
                <Item
                    title={t('settings.privacyPolicy')}
                    icon={<Ionicons name="shield-checkmark-outline" size={29} color="#007AFF" />}
                    onPress={() => openExternalUrl('https://github.com/hitosea/happy-next/blob/main/packages/happy-app/PRIVACY.md')}
                />
                <Item
                    title={t('settings.termsOfService')}
                    icon={<Ionicons name="document-text-outline" size={29} color="#007AFF" />}
                    onPress={() => openExternalUrl('https://github.com/hitosea/happy-next/blob/main/packages/happy-app/TERMS.md')}
                />
                {Platform.OS === 'ios' && (
                    <Item
                        title={t('settings.eula')}
                        icon={<Ionicons name="document-text-outline" size={29} color="#007AFF" />}
                        onPress={() => openExternalUrl('https://www.apple.com/legal/internet-services/itunes/dev/stdeula/')}
                    />
                )}
                <Item
                    title={t('common.version')}
                    detail={appVersion}
                    icon={<Ionicons name="information-circle-outline" size={29} color={theme.colors.textSecondary} />}
                    onPress={handleVersionClick}
                    showChevron={false}
                />
            </ItemGroup>

        </ItemList>
    );
});
