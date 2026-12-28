import * as React from 'react';
import { Platform, RefreshControl, Text, View } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { AppKeyboardAvoidingView } from '@/components/AppKeyboardAvoidingView';
import {
    normalizeProjectPath,
    type ProjectConfigMutateAction,
    type ProjectEnvVar,
    type ProjectManagedSettings,
    type ProjectMcpOverride,
} from 'happy-wire';
import { HeaderActionButton } from '@/components/NativeMenu';
import { ItemList } from '@/components/ItemList';
import { HeaderBackButton } from '@/components/navigation/Header';
import { softHeaderOptions } from '@/components/navigation/softHeader';
import { showToast } from '@/components/Toast';
import { Typography } from '@/constants/Typography';
import { useProjectConfig } from '@/sync/projectConfigCache';
import { useAllSessions, useMachine, useSettingMutable } from '@/sync/storage';
import { useProjectDisplayName } from '@/hooks/useProjectDisplayName';
import { isMachineOnline } from '@/utils/machineUtils';
import { isRunningOnMac } from '@/utils/platform';
import {
    buildProjectSettingsHref,
    getInstalledMachineAgents,
    getProjectManagedSettings,
    isProjectSettingsModuleId,
    mergeProjectManagedSettings,
    setProjectMcpOverride,
} from '@/utils/projectSettings';
import {
    getProjectSettingsModuleSpec,
    isNativeProjectSettingsModule,
    resolveNativeStatus,
} from '@/components/projectSettings/modules';
import {
    ProjectSettingsModuleContent,
    canShowAddActionForModule,
} from '@/components/projectSettings/ProjectSettingsModuleContent';
import { t } from '@/text';

function firstParam(value: string | string[] | undefined): string {
    if (Array.isArray(value)) return value[0] ?? '';
    return value ?? '';
}

export default React.memo(function ProjectSettingsModuleScreen() {
    const { theme } = useUnistyles();
    const router = useRouter();
    const navigation = useNavigation();
    const params = useLocalSearchParams<{
        module?: string | string[];
        machineId?: string | string[];
        path?: string | string[];
    }>();

    const rawModule = firstParam(params.module).trim();
    const moduleId = isProjectSettingsModuleId(rawModule) ? rawModule : null;
    const machineId = firstParam(params.machineId).trim();
    const normalizedPath = React.useMemo(() => normalizeProjectPath(firstParam(params.path)), [params.path]);

    const machine = useMachine(machineId);
    const machineOnline = machine ? isMachineOnline(machine) : false;
    const installedAgents = React.useMemo(
        () => getInstalledMachineAgents(machine?.daemonState?.agentClis),
        [machine?.daemonState?.agentClis],
    );
    const allSessions = useAllSessions();
    const [projectSettingsMap, setProjectSettingsMap] = useSettingMutable('projectSettings');

    const {
        snapshot,
        loading: inspectLoading,
        error: inspectError,
        mutating,
        refresh,
        mutate,
    } = useProjectConfig(machineId, normalizedPath, machineOnline);

    const [addFormOpen, setAddFormOpen] = React.useState(false);
    const [pullRefreshing, setPullRefreshing] = React.useState(false);

    React.useEffect(() => {
        setAddFormOpen(false);
    }, [moduleId, machineId, normalizedPath]);

    const managedSettings = React.useMemo(
        () => getProjectManagedSettings(projectSettingsMap, machineId, normalizedPath),
        [projectSettingsMap, machineId, normalizedPath],
    );

    const projectName = useProjectDisplayName(machineId, normalizedPath, {
        fallback: t('projectSettings.title'),
    });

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

    const handlePullRefresh = React.useCallback(async () => {
        setPullRefreshing(true);
        try {
            await refresh();
        } finally {
            setPullRefreshing(false);
        }
    }, [refresh]);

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

    const nativeStatus = resolveNativeStatus(machineOnline, snapshot, inspectLoading, inspectError);
    const nativeBannerStatus: 'loading' | 'offline' | 'cliTooOld' | 'error' | null =
        nativeStatus === 'ready' ? null : nativeStatus;

    const showAddButton = moduleId ? canShowAddActionForModule(moduleId, snapshot, installedAgents) : false;
    const headerTitle = moduleId
        ? getProjectSettingsModuleSpec(moduleId).getTitle()
        : t('projectSettings.title');

    const handleToggleAdd = React.useCallback(() => {
        setAddFormOpen((prev) => !prev);
    }, []);

    const handleBackPress = React.useCallback(() => {
        if (navigation.canGoBack()) {
            router.back();
        } else if (machineId && normalizedPath) {
            router.replace(buildProjectSettingsHref(machineId, normalizedPath) as any);
        } else {
            router.replace('/');
        }
    }, [navigation, router, machineId, normalizedPath]);

    const headerTintColor = theme.colors.header.tint;

    const headerRight = React.useMemo(() => {
        if (!showAddButton) return undefined;
        return () => (
            <HeaderActionButton
                onPress={handleToggleAdd}
                hitSlop={12}
                accessibilityLabel={t('common.create')}
                style={styles.headerActionButton}
            >
                <Ionicons
                    name={addFormOpen ? 'close' : 'add'}
                    size={26}
                    color={headerTintColor}
                />
            </HeaderActionButton>
        );
    }, [showAddButton, handleToggleAdd, addFormOpen, headerTintColor]);

    const useSoftHeader = Platform.OS === 'ios' && !isRunningOnMac();

    const screenOptions = React.useMemo(
        () => ({
            ...softHeaderOptions,
            headerShown: true,
            headerTitle,
            headerLeft: Platform.OS === 'web' ? () => (
                <HeaderBackButton
                    tintColor={headerTintColor}
                    onPress={handleBackPress}
                />
            ) : undefined,
            headerRight,
        }),
        [headerTitle, headerTintColor, handleBackPress, headerRight],
    );

    if (!moduleId || !machineId || !normalizedPath) {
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

    const supportsPullRefresh = isNativeProjectSettingsModule(moduleId) || moduleId === 'mcp';

    const listContent = (
        <ItemList
            keyboardShouldPersistTaps="handled"
            refreshControl={
                supportsPullRefresh ? (
                    <RefreshControl
                        refreshing={pullRefreshing}
                        onRefresh={() => void handlePullRefresh()}
                    />
                ) : undefined
            }
        >
            <ProjectSettingsModuleContent
                moduleId={moduleId}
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
        </ItemList>
    );

    return (
        <>
            <Stack.Screen options={screenOptions} />
            <AppKeyboardAvoidingView
                enabled={useSoftHeader}
                style={{ flex: 1, backgroundColor: theme.colors.groupped.background }}
                behavior="padding"
            >
                {listContent}
            </AppKeyboardAvoidingView>
        </>
    );
});

const styles = StyleSheet.create((theme) => ({
    headerActionButton: {
        width: 34,
        height: 34,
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
