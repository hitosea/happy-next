import * as React from 'react';
import {
    ActivityIndicator,
    Platform,
    RefreshControl,
    Text,
    View,
} from 'react-native';
import { useNavigation } from '@react-navigation/native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import {
    normalizeProjectPath,
    type ProjectAgent,
} from 'happy-wire';
import { HeaderActionButton } from '@/components/NativeMenu';
import { EditSquareIcon } from '@/components/EditSquareIcon';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { hapticsLight } from '@/components/haptics';
import { HeaderBackButton } from '@/components/navigation/Header';
import { softHeaderOptions } from '@/components/navigation/softHeader';
import { showCopiedToast } from '@/components/Toast';
import { Typography } from '@/constants/Typography';
import { useProjectConfig } from '@/sync/projectConfigCache';
import { useAllSessions, useMachine, useSetting } from '@/sync/storage';
import { useProjectDisplayName, useRenameProject } from '@/hooks/useProjectDisplayName';
import { isAgentChoice } from '@/utils/agentChoice';
import { isMachineOnline } from '@/utils/machineUtils';
import {
    buildProjectSettingsModuleHref,
    getInstalledMachineAgents,
    getProjectManagedSettings,
} from '@/utils/projectSettings';
import { filterQuickCommands } from '@/utils/quickCommands';
import { formatPathRelativeToHome } from '@/utils/sessionUtils';
import { NativeConfigBanner } from '@/components/projectSettings/NativeConfigBanner';
import {
    PROJECT_SETTINGS_MANAGED_MODULES,
    buildProjectSettingsModuleSummary,
    getVisibleNativeModules,
    resolveInitialProjectSettingsModule,
    resolveNativeStatus,
    type ProjectSettingsModuleId,
} from '@/components/projectSettings/modules';
import { t } from '@/text';

function firstParam(value: string | string[] | undefined): string {
    if (Array.isArray(value)) return value[0] ?? '';
    return value ?? '';
}

export default React.memo(function ProjectSettingsScreen() {
    const { theme } = useUnistyles();
    const router = useRouter();
    const navigation = useNavigation();

    const params = useLocalSearchParams<{
        machineId?: string | string[];
        path?: string | string[];
        tab?: string | string[];
    }>();

    const machineId = firstParam(params.machineId).trim();
    const rawPath = firstParam(params.path);
    const rawTab = firstParam(params.tab);
    const normalizedPath = React.useMemo(() => normalizeProjectPath(rawPath), [rawPath]);

    const initialModule = React.useMemo(() => resolveInitialProjectSettingsModule(rawTab), [rawTab]);
    const [pullRefreshing, setPullRefreshing] = React.useState(false);

    // If opened with an explicit module `tab=...`, push into the dedicated module page once
    const handledDeepLinkRef = React.useRef<string | null>(null);
    React.useEffect(() => {
        if (!initialModule || !machineId || !normalizedPath) return;
        const deepLinkKey = `${machineId}:${normalizedPath}:${initialModule}`;
        if (handledDeepLinkRef.current === deepLinkKey) return;
        handledDeepLinkRef.current = deepLinkKey;
        router.push(buildProjectSettingsModuleHref(initialModule, machineId, normalizedPath) as any);
    }, [initialModule, machineId, normalizedPath, router]);

    const machine = useMachine(machineId);
    const machineOnline = machine ? isMachineOnline(machine) : false;
    const installedAgents = React.useMemo(
        () => getInstalledMachineAgents(machine?.daemonState?.agentClis),
        [machine?.daemonState?.agentClis],
    );
    const allSessions = useAllSessions();
    const quickCommands = useSetting('quickCommands');
    const lastUsedAgent = useSetting('lastUsedAgent');
    const projectSettingsMap = useSetting('projectSettings');

    const fallbackAgent: ProjectAgent = isAgentChoice(lastUsedAgent) ? lastUsedAgent : 'claude';

    const managedSettings = React.useMemo(
        () => getProjectManagedSettings(projectSettingsMap, machineId, normalizedPath),
        [projectSettingsMap, machineId, normalizedPath],
    );

    const projectName = useProjectDisplayName(machineId, normalizedPath, {
        fallback: t('projectSettings.title'),
    });
    const handleRenameProject = useRenameProject(machineId, normalizedPath);

    const machineName = machine?.metadata?.displayName
        || machine?.metadata?.host
        || machineId
        || t('projectSettings.unknownMachine');

    const displayPath = React.useMemo(
        () => (normalizedPath ? formatPathRelativeToHome(normalizedPath, machine?.metadata?.homeDir) : ''),
        [normalizedPath, machine?.metadata?.homeDir],
    );

    const {
        snapshot,
        loading: inspectLoading,
        error: inspectError,
        refresh,
    } = useProjectConfig(machineId, normalizedPath, machineOnline);

    const visibleNativeModules = React.useMemo(
        () => getVisibleNativeModules(installedAgents, snapshot),
        [installedAgents, snapshot],
    );

    const handleOpenModule = React.useCallback((id: ProjectSettingsModuleId) => {
        if (!machineId || !normalizedPath) return;
        router.push(buildProjectSettingsModuleHref(id, machineId, normalizedPath) as any);
    }, [machineId, normalizedPath, router]);

    const handleCopyPath = React.useCallback(async () => {
        if (!normalizedPath) return;
        try {
            await Clipboard.setStringAsync(normalizedPath);
            hapticsLight();
            showCopiedToast();
        } catch {
            // Ignore clipboard errors
        }
    }, [normalizedPath]);

    const handlePullRefresh = React.useCallback(async () => {
        setPullRefreshing(true);
        try {
            await refresh();
        } finally {
            setPullRefreshing(false);
        }
    }, [refresh]);

    // Derive repo keys for Quick Commands filtering (path, repoRoot, and session githubRepo)
    const projectRepoKeys = React.useMemo(() => {
        const keys = new Set<string>();
        if (normalizedPath) keys.add(normalizedPath);
        if (snapshot?.repoRoot) {
            const normRoot = normalizeProjectPath(snapshot.repoRoot);
            if (normRoot) keys.add(normRoot);
        }
        for (const session of allSessions) {
            const meta = session.metadata;
            if (!meta || meta.machineId !== machineId) continue;
            const sessionPath = normalizeProjectPath(meta.worktreeBasePath || meta.path || '');
            if (sessionPath && sessionPath === normalizedPath && meta.githubRepo) {
                keys.add(meta.githubRepo);
            }
        }
        return Array.from(keys);
    }, [normalizedPath, snapshot?.repoRoot, allSessions, machineId]);

    const boundQuickCommandsCount = React.useMemo(() => {
        if (projectRepoKeys.length === 0) return 0;
        return filterQuickCommands(quickCommands, {
            repoKeys: projectRepoKeys,
        }).filter((cmd) => cmd.scope === 'repo').length;
    }, [quickCommands, projectRepoKeys]);

    const nativeStatus = resolveNativeStatus(machineOnline, snapshot, inspectLoading, inspectError);
    const nativeBannerStatus: 'loading' | 'offline' | 'cliTooOld' | 'error' | null =
        nativeStatus === 'ready' ? null : nativeStatus;

    const summaryCtx = React.useMemo(
        () => ({
            snapshot,
            nativeStatus,
            managedSettings,
            boundQuickCommandsCount,
            fallbackAgent,
            installedAgents,
        }),
        [snapshot, nativeStatus, managedSettings, boundQuickCommandsCount, fallbackAgent, installedAgents],
    );

    const handleBackPress = React.useCallback(() => {
        if (navigation.canGoBack()) {
            router.back();
        } else {
            router.replace('/');
        }
    }, [navigation, router]);

    const headerTintColor = theme.colors.header.tint;

    const headerRight = React.useCallback(() => (
        <HeaderActionButton
            onPress={() => void refresh()}
            disabled={inspectLoading}
            hitSlop={10}
            accessibilityLabel={t('projectSettings.refresh')}
            style={styles.headerActionButton}
        >
            {inspectLoading ? (
                <ActivityIndicator size="small" color={headerTintColor} />
            ) : (
                <Ionicons name="refresh-outline" size={22} color={headerTintColor} />
            )}
        </HeaderActionButton>
    ), [refresh, inspectLoading, headerTintColor]);

    const screenOptions = React.useMemo(
        () => ({
            ...softHeaderOptions,
            headerShown: true,
            headerTitle: projectName,
            headerSubtitle: machineName,
            headerSubtitleColor: machineOnline
                ? theme.colors.status.connected
                : theme.colors.status.disconnected,
            headerLeft: Platform.OS === 'web' ? () => (
                <HeaderBackButton
                    tintColor={headerTintColor}
                    onPress={handleBackPress}
                />
            ) : undefined,
            headerRight,
        }),
        [
            projectName,
            machineName,
            machineOnline,
            theme.colors.status.connected,
            theme.colors.status.disconnected,
            headerTintColor,
            handleBackPress,
            headerRight,
        ],
    );

    if (!machineId || !normalizedPath) {
        return (
            <>
                <Stack.Screen
                    options={{
                        headerShown: true,
                        headerTitle: t('projectSettings.title'),
                        headerLeft: Platform.OS === 'web' ? () => (
                            <HeaderBackButton
                                tintColor={headerTintColor}
                                onPress={handleBackPress}
                            />
                        ) : undefined,
                    }}
                />
                <View style={styles.invalidState}>
                    <Ionicons name="folder-open-outline" size={40} color={theme.colors.textSecondary} />
                    <Text style={styles.invalidTitle}>{t('projectSettings.invalidParamsTitle')}</Text>
                    <Text style={styles.invalidDesc}>{t('projectSettings.invalidParamsDesc')}</Text>
                </View>
            </>
        );
    }

    // Unified Grouped Overview Hub -> Push to `/project/[module]`
    return (
        <>
            <Stack.Screen options={screenOptions} />
            <ItemList
                keyboardShouldPersistTaps="handled"
                refreshControl={
                    <RefreshControl
                        refreshing={pullRefreshing}
                        onRefresh={() => void handlePullRefresh()}
                    />
                }
            >
                {/* Native Project Info Group (consistent with session/[id]/info.tsx) */}
                <ItemGroup title={t('projectSettings.sectionInfoTitle')}>
                    <Item
                        title={t('projectSettings.projectName')}
                        detail={projectName}
                        icon={<EditSquareIcon size={24} color="#007AFF" />}
                        onPress={handleRenameProject}
                    />
                    <Item
                        title={t('sessionInfo.path')}
                        detail={displayPath}
                        detailEllipsizeMode="middle"
                        icon={<Ionicons name="folder-outline" size={24} color="#5856D6" />}
                        showChevron={false}
                        onPress={handleCopyPath}
                    />
                </ItemGroup>

                {/* Group 1: Agent Native Configuration */}
                <ItemGroup title={t('projectSettings.sectionNativeTitle')}>
                    {visibleNativeModules.map((spec) => (
                        <Item
                            key={spec.id}
                            title={spec.getTitle()}
                            subtitle={buildProjectSettingsModuleSummary(spec.id, summaryCtx)}
                            subtitleLines={1}
                            icon={<Ionicons name={spec.icon} size={22} color={spec.iconColor} />}
                            onPress={() => handleOpenModule(spec.id)}
                        />
                    ))}
                </ItemGroup>

                {nativeBannerStatus && nativeBannerStatus !== 'loading' ? (
                    <NativeConfigBanner
                        status={nativeBannerStatus}
                        errorKind={inspectError?.kind}
                        errorMessage={inspectError?.message}
                        onRetry={() => void refresh()}
                        compact
                    />
                ) : null}

                {/* Group 2: Session Default Settings */}
                <ItemGroup title={t('projectSettings.sectionManagedTitle')}>
                    {PROJECT_SETTINGS_MANAGED_MODULES.map((spec) => (
                        <Item
                            key={spec.id}
                            title={spec.getTitle()}
                            subtitle={buildProjectSettingsModuleSummary(spec.id, summaryCtx)}
                            subtitleLines={1}
                            icon={<Ionicons name={spec.icon} size={22} color={spec.iconColor} />}
                            onPress={() => handleOpenModule(spec.id)}
                        />
                    ))}
                </ItemGroup>
            </ItemList>
        </>
    );
});

const styles = StyleSheet.create((theme) => ({
    headerActionButton: {
        width: 36,
        height: 36,
        alignItems: 'center',
        justifyContent: 'center',
    },
    invalidState: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 32,
        backgroundColor: theme.colors.groupped.background,
        gap: 10,
    },
    invalidTitle: {
        fontSize: 16.5,
        color: theme.colors.text,
        textAlign: 'center',
        ...Typography.default('semiBold'),
    },
    invalidDesc: {
        fontSize: 13.5,
        lineHeight: 20,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        maxWidth: 320,
        ...Typography.default(),
    },
}));
