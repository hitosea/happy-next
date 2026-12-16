import * as React from 'react';
import {
    ActivityIndicator,
    Platform,
    Pressable,
    RefreshControl,
    ScrollView,
    Text,
    View,
    useWindowDimensions,
} from 'react-native';
import { useNavigation } from '@react-navigation/native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import {
    normalizeProjectPath,
    type ProjectAgent,
    type ProjectConfigMutateAction,
    type ProjectEnvVar,
    type ProjectManagedSettings,
    type ProjectMcpOverride,
} from 'happy-wire';
import { HeaderActionButton } from '@/components/NativeMenu';
import { EditSquareIcon } from '@/components/EditSquareIcon';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { layout } from '@/components/layout';
import { hapticsLight } from '@/components/haptics';
import { HeaderBackButton } from '@/components/navigation/Header';
import { softHeaderOptions, useSoftHeaderInset } from '@/components/navigation/softHeader';
import { showCopiedToast, showToast } from '@/components/Toast';
import { Typography } from '@/constants/Typography';
import { useProjectConfig } from '@/sync/projectConfigCache';
import { useAllSessions, useMachine, useSetting, useSettingMutable } from '@/sync/storage';
import { useProjectDisplayName, useRenameProject } from '@/hooks/useProjectDisplayName';
import { isAgentChoice } from '@/utils/agentChoice';
import { isMachineOnline } from '@/utils/machineUtils';
import {
    buildProjectSettingsModuleHref,
    getInstalledMachineAgents,
    getProjectManagedSettings,
    mergeProjectManagedSettings,
    setProjectMcpOverride,
} from '@/utils/projectSettings';
import { filterQuickCommands } from '@/utils/quickCommands';
import { formatPathRelativeToHome } from '@/utils/sessionUtils';
import { ProjectSettingsHeaderCard } from '@/components/projectSettings/ProjectSettingsHeaderCard';
import { NativeConfigBanner } from '@/components/projectSettings/NativeConfigBanner';
import {
    PROJECT_SETTINGS_MANAGED_MODULES,
    buildProjectSettingsModuleSummary,
    getProjectSettingsModuleSpec,
    getVisibleNativeModules,
    resolveInitialProjectSettingsModule,
    resolveNativeStatus,
    resolveWideFallbackModule,
    type ProjectSettingsModuleId,
    type ProjectSettingsModuleSpec,
} from '@/components/projectSettings/modules';
import {
    ProjectSettingsModuleContent,
    canShowAddActionForModule,
} from '@/components/projectSettings/ProjectSettingsModuleContent';
import { t } from '@/text';

const WIDE_BREAKPOINT = 900;

function firstParam(value: string | string[] | undefined): string {
    if (Array.isArray(value)) return value[0] ?? '';
    return value ?? '';
}

export default React.memo(function ProjectSettingsScreen() {
    const { theme } = useUnistyles();
    const router = useRouter();
    const navigation = useNavigation();
    const { width } = useWindowDimensions();
    const isWide = width >= WIDE_BREAKPOINT;
    const softHeaderInset = useSoftHeaderInset();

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
    const wideFallbackModule = React.useMemo(() => resolveWideFallbackModule(rawTab), [rawTab]);

    // Selected module state for desktop wide dual-pane mode
    const [wideModule, setWideModule] = React.useState<ProjectSettingsModuleId>(wideFallbackModule);
    const [addFormOpen, setAddFormOpen] = React.useState(false);
    const [pullRefreshing, setPullRefreshing] = React.useState(false);

    React.useEffect(() => {
        setWideModule(wideFallbackModule);
        setAddFormOpen(false);
    }, [wideFallbackModule]);

    // If opened on mobile/narrow screen with an explicit module `tab=...`, push into the real module page once
    const handledDeepLinkRef = React.useRef<string | null>(null);
    React.useEffect(() => {
        if (isWide || !initialModule || !machineId || !normalizedPath) return;
        const deepLinkKey = `${machineId}:${normalizedPath}:${initialModule}`;
        if (handledDeepLinkRef.current === deepLinkKey) return;
        handledDeepLinkRef.current = deepLinkKey;
        router.push(buildProjectSettingsModuleHref(initialModule, machineId, normalizedPath) as any);
    }, [isWide, initialModule, machineId, normalizedPath, router]);

    const machine = useMachine(machineId);
    const machineOnline = machine ? isMachineOnline(machine) : false;
    const installedAgents = React.useMemo(
        () => getInstalledMachineAgents(machine?.daemonState?.agentClis),
        [machine?.daemonState?.agentClis],
    );
    const allSessions = useAllSessions();
    const quickCommands = useSetting('quickCommands');
    const lastUsedAgent = useSetting('lastUsedAgent');
    const [projectSettingsMap, setProjectSettingsMap] = useSettingMutable('projectSettings');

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
        mutating,
        refresh,
        mutate,
    } = useProjectConfig(machineId, normalizedPath, machineOnline);

    const visibleNativeModules = React.useMemo(
        () => getVisibleNativeModules(installedAgents, snapshot),
        [installedAgents, snapshot],
    );

    // Ensure wide mode never stays stuck on a hidden module (e.g. Claude Memory when Claude is uninstalled)
    const effectiveWideModule: ProjectSettingsModuleId = React.useMemo(() => {
        if (
            wideModule === 'memory'
            && !visibleNativeModules.some((mod) => mod.id === 'memory')
        ) {
            return visibleNativeModules[0]?.id ?? 'instructions';
        }
        return wideModule;
    }, [wideModule, visibleNativeModules]);

    const handleSelectWideModule = React.useCallback((id: ProjectSettingsModuleId) => {
        setWideModule(id);
        setAddFormOpen(false);
    }, []);

    const handleOpenMobileModule = React.useCallback((id: ProjectSettingsModuleId) => {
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

    const handleMutate = React.useCallback(async (action: ProjectConfigMutateAction): Promise<boolean> => {
        const result = await mutate(action);
        if (result.ok) {
            return true;
        }
        showToast(result.errorMessage || t('projectSettings.saveFailed'));
        return false;
    }, [mutate]);

    const handleUpdateManaged = React.useCallback((patch: Partial<ProjectManagedSettings>) => {
        if (!machineId || !normalizedPath) return;
        const nextMap = mergeProjectManagedSettings(projectSettingsMap, machineId, normalizedPath, patch);
        setProjectSettingsMap(nextMap);
    }, [machineId, normalizedPath, projectSettingsMap, setProjectSettingsMap]);

    const handleSetMcpOverride = React.useCallback((serverKey: string, override: ProjectMcpOverride) => {
        if (!machineId || !normalizedPath) return;
        const nextMap = setProjectMcpOverride(projectSettingsMap, machineId, normalizedPath, serverKey, override);
        setProjectSettingsMap(nextMap);
    }, [machineId, normalizedPath, projectSettingsMap, setProjectSettingsMap]);

    const handleUpdateEnvVars = React.useCallback((envVars: ProjectEnvVar[] | undefined) => {
        handleUpdateManaged({ envVars });
    }, [handleUpdateManaged]);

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
            ...(isWide
                ? {
                    headerFullWidth: true,
                    headerTitleAlign: 'left' as const,
                }
                : {}),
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
            isWide,
        ],
    );

    const renderSidebarNavItem = (spec: ProjectSettingsModuleSpec) => {
        const active = effectiveWideModule === spec.id;
        const summary = buildProjectSettingsModuleSummary(spec.id, summaryCtx);
        return (
            <Pressable
                key={spec.id}
                onPress={() => handleSelectWideModule(spec.id)}
                style={({ pressed, hovered }: any) => [
                    styles.navRow,
                    active && styles.navRowActive,
                    !active && (hovered || pressed) && styles.navRowHover,
                ]}
            >
                <View style={styles.navIconWrap}>
                    <Ionicons
                        name={spec.icon}
                        size={18}
                        color={active ? spec.iconColor : theme.colors.textSecondary}
                    />
                </View>
                <View style={styles.navTextWrap}>
                    <Text
                        style={[styles.navTitle, active && styles.navTitleActive]}
                        numberOfLines={1}
                    >
                        {spec.getTitle()}
                    </Text>
                    <Text style={styles.navSummary} numberOfLines={1}>
                        {summary}
                    </Text>
                </View>
            </Pressable>
        );
    };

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

    // Desktop / Wide Screen (>= 900px): Dual-Pane Master-Detail
    if (isWide) {
        const activeModuleSpec = getProjectSettingsModuleSpec(effectiveWideModule);
        const showWideAddBtn = canShowAddActionForModule(effectiveWideModule, snapshot, installedAgents);

        return (
            <>
                <Stack.Screen options={screenOptions} />
                <View style={[styles.dualPaneRoot, softHeaderInset > 0 && { paddingTop: softHeaderInset }]}>
                    {/* Left Navigation Rail */}
                    <View style={styles.sidebar}>
                        <ProjectSettingsHeaderCard
                            projectName={projectName}
                            displayPath={displayPath}
                            rawPath={normalizedPath}
                            onRename={handleRenameProject}
                        />

                        <ScrollView
                            style={styles.sidebarScroll}
                            contentContainerStyle={styles.sidebarScrollContent}
                            showsVerticalScrollIndicator={false}
                        >
                            <Text style={styles.navGroupTitle}>
                                {t('projectSettings.sectionNativeTitle')}
                            </Text>
                            <View style={styles.navGroupList}>
                                {visibleNativeModules.map(renderSidebarNavItem)}
                            </View>

                            <Text style={[styles.navGroupTitle, styles.navGroupTitleSpaced]}>
                                {t('projectSettings.sectionManagedTitle')}
                            </Text>
                            <View style={styles.navGroupList}>
                                {PROJECT_SETTINGS_MANAGED_MODULES.map(renderSidebarNavItem)}
                            </View>
                        </ScrollView>
                    </View>

                    {/* Right Single-Module Detail Pane */}
                    <View style={styles.detailPane}>
                        <ItemList
                            keyboardShouldPersistTaps="handled"
                            containerStyle={styles.detailContentContainer}
                        >
                            <View style={styles.detailColumn}>
                                <View style={styles.wideHeaderRow}>
                                    <Text style={styles.wideModuleTitle} numberOfLines={1}>
                                        {activeModuleSpec.getTitle()}
                                    </Text>
                                    {showWideAddBtn ? (
                                        <Pressable
                                            onPress={() => setAddFormOpen((prev) => !prev)}
                                            hitSlop={10}
                                            accessibilityRole="button"
                                            accessibilityLabel={t('common.create')}
                                            style={({ pressed }) => [
                                                styles.wideAddBtn,
                                                pressed && styles.pressed,
                                            ]}
                                        >
                                            <Ionicons
                                                name={addFormOpen ? 'close' : 'add'}
                                                size={22}
                                                color={theme.colors.text}
                                            />
                                        </Pressable>
                                    ) : null}
                                </View>

                                <ProjectSettingsModuleContent
                                    moduleId={effectiveWideModule}
                                    machineId={machineId}
                                    projectName={projectName}
                                    snapshot={snapshot}
                                    nativeBannerStatus={nativeBannerStatus}
                                    inspectError={inspectError}
                                    mutating={mutating}
                                    installedAgents={installedAgents}
                                    managedSettings={managedSettings}
                                    projectRepoKeys={projectRepoKeys}
                                    addFormOpen={addFormOpen}
                                    onAddFormOpenChange={setAddFormOpen}
                                    onRetry={() => void refresh()}
                                    onMutate={handleMutate}
                                    onUpdateManaged={handleUpdateManaged}
                                    onSetMcpOverride={handleSetMcpOverride}
                                    onUpdateEnvVars={handleUpdateEnvVars}
                                />
                            </View>
                        </ItemList>
                    </View>
                </View>
            </>
        );
    }

    // Mobile / Narrow Screen (< 900px): Native Grouped Overview Hub -> Push to `/project/[module]`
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
                <ItemGroup
                    title={t('projectSettings.sectionInfoTitle')}
                    headerStyle={styles.firstGroupHeader}
                >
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
                            onPress={() => handleOpenMobileModule(spec.id)}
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
                            onPress={() => handleOpenMobileModule(spec.id)}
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
    firstGroupHeader: {
        paddingTop: Platform.select({ ios: 12, default: 12 }),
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
    // Desktop dual-pane layout
    dualPaneRoot: {
        flex: 1,
        flexDirection: 'row',
        backgroundColor: theme.colors.groupped.background,
    },
    sidebar: {
        width: 272,
        backgroundColor: theme.colors.surface,
        borderRightWidth: StyleSheet.hairlineWidth,
        borderRightColor: theme.colors.divider,
    },
    sidebarScroll: {
        flex: 1,
    },
    sidebarScrollContent: {
        paddingHorizontal: 10,
        paddingVertical: 14,
    },
    navGroupTitle: {
        fontSize: 11.5,
        color: theme.colors.groupped.sectionTitle,
        textTransform: 'uppercase',
        letterSpacing: 0.3,
        paddingHorizontal: 10,
        paddingBottom: 6,
        ...Typography.default('semiBold'),
    },
    navGroupTitleSpaced: {
        marginTop: 18,
    },
    navGroupList: {
        gap: 2,
    },
    navRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        paddingHorizontal: 10,
        paddingVertical: 9,
        borderRadius: 10,
    },
    navRowActive: {
        backgroundColor: theme.colors.surfacePressed,
    },
    navRowHover: {
        backgroundColor: theme.colors.sessionList.rowHover,
    },
    navIconWrap: {
        width: 24,
        height: 24,
        alignItems: 'center',
        justifyContent: 'center',
    },
    navTextWrap: {
        flex: 1,
        minWidth: 0,
    },
    navTitle: {
        fontSize: 14,
        color: theme.colors.text,
        ...Typography.default(),
    },
    navTitleActive: {
        ...Typography.default('semiBold'),
    },
    navSummary: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        marginTop: 1,
        ...Typography.default(),
    },
    detailPane: {
        flex: 1,
        minWidth: 0,
    },
    detailContentContainer: {
        width: '100%',
        alignItems: 'center',
        paddingTop: 18,
        paddingBottom: 36,
    },
    detailColumn: {
        width: '100%',
        maxWidth: layout.maxWidth,
    },
    wideHeaderRow: {
        marginHorizontal: 16,
        paddingBottom: 12,
        marginBottom: 4,
        minHeight: 46,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
    },
    wideModuleTitle: {
        flex: 1,
        fontSize: 19,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    wideAddBtn: {
        width: 34,
        height: 34,
        borderRadius: 9,
        backgroundColor: theme.colors.surface,
        alignItems: 'center',
        justifyContent: 'center',
    },
    pressed: {
        opacity: 0.65,
    },
}));
