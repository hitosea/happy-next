import * as React from 'react';
import { View } from 'react-native';
import { Image } from 'expo-image';
import { useRouter } from 'expo-router';
import { Ionicons, FontAwesome6 } from '@expo/vector-icons';
import { useUnistyles } from 'react-native-unistyles';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { useMainTabBottomPadding } from '@/hooks/useMainTabBottomPadding';
import { useOpenTerminal } from '@/hooks/useOpenTerminal';
import { useDooTaskConnection, useGitHubConnection } from '@/hooks/useConnectedIntegrations';
import {
    useEnabledScheduledTaskCount,
    useHasRunningScheduledTask,
    useSetting,
} from '@/sync/storage';
import { sync } from '@/sync/sync';
import { t } from '@/text';

export const WorkspaceView = React.memo(function WorkspaceView() {
    const { theme } = useUnistyles();
    const router = useRouter();
    const { openTerminals } = useOpenTerminal();
    const tabBottomPadding = useMainTabBottomPadding();
    const experiments = useSetting('experiments');
    const enabledCount = useEnabledScheduledTaskCount();
    const hasRunning = useHasRunningScheduledTask();

    const {
        isDootaskConnected,
        connectingDootask,
        connectDootask,
    } = useDooTaskConnection();
    const {
        isGitHubConnected,
        connectingGitHub,
        connectGitHub,
    } = useGitHubConnection();

    React.useEffect(() => {
        void sync.refreshScheduledTasks();
    }, []);

    const scheduledSubtitle = enabledCount > 0
        ? t('scheduledTasks.enabledCountSubtitle', { count: enabledCount })
        : t('scheduledTasks.subtitle');

    return (
        <ItemList style={{ paddingTop: 0 }} containerStyle={{ paddingBottom: tabBottomPadding }}>
            {/* Actionable Tools */}
            <ItemGroup title={t('workspace.tools')}>
                <Item
                    title={t('scheduledTasks.title')}
                    subtitle={scheduledSubtitle}
                    icon={<Ionicons name="alarm-outline" size={28} color="#007AFF" />}
                    rightElement={hasRunning ? (
                        <View
                            style={{
                                width: 8,
                                height: 8,
                                borderRadius: 4,
                                backgroundColor: theme.colors.textLink,
                                marginRight: 6,
                            }}
                        />
                    ) : undefined}
                    onPress={() => router.push('/scheduled-tasks')}
                />
                <Item
                    title={t('settings.terminal')}
                    subtitle={t('settings.terminalSubtitle')}
                    icon={<FontAwesome6 name="terminal" size={22} color="#5856D6" />}
                    onPress={openTerminals}
                />
            </ItemGroup>

            {/* Records & Stats */}
            <ItemGroup title={t('workspace.recordsAndStats')}>
                <Item
                    title={t('sessionHistory.title')}
                    subtitle={t('settings.sessionHistorySubtitle')}
                    icon={<Ionicons name="time-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/session/recent')}
                />
                <Item
                    title={t('agentHistory.title')}
                    subtitle={t('settings.agentHistorySubtitle')}
                    icon={<Ionicons name="albums-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/session/history')}
                />
                <Item
                    title={t('settings.orchestratorRuns')}
                    subtitle={t('settings.orchestratorRunsSubtitle')}
                    icon={<Ionicons name="layers-outline" size={28} color="#34C759" />}
                    onPress={() => router.push('/orchestrator')}
                />
                {experiments && (
                    <Item
                        title={t('settings.usage')}
                        subtitle={t('settings.usageSubtitle')}
                        icon={<Ionicons name="analytics-outline" size={28} color="#007AFF" />}
                        onPress={() => router.push('/settings/usage')}
                    />
                )}
            </ItemGroup>

            {/* Integrations */}
            <ItemGroup title={t('workspace.integrations')}>
                <Item
                    title={t('dootask.title')}
                    subtitle={isDootaskConnected
                        ? t('workspace.dootaskSubtitle')
                        : t('settings.connectDootask')}
                    icon={
                        <Image
                            source={require('@/assets/images/icon-dootask-outline.png')}
                            style={{ width: 28, height: 28 }}
                            contentFit="contain"
                        />
                    }
                    loading={connectingDootask}
                    onPress={isDootaskConnected ? () => router.push('/dootask') : connectDootask}
                />
                <Item
                    title={t('tabs.github')}
                    subtitle={isGitHubConnected
                        ? t('workspace.githubSubtitle')
                        : t('settings.connectGithubAccount')}
                    icon={
                        <Ionicons
                            name="logo-github"
                            size={28}
                            color={isGitHubConnected ? theme.colors.text : theme.colors.textSecondary}
                        />
                    }
                    loading={connectingGitHub}
                    onPress={isGitHubConnected ? () => router.push('/github') : connectGitHub}
                />
            </ItemGroup>
        </ItemList>
    );
});
