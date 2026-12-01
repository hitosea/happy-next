import * as React from 'react';
import { Platform, Pressable, Text, View } from 'react-native';
import { Stack, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useUnistyles } from 'react-native-unistyles';
import { GitHubListView } from '@/components/GitHubListView';
import { Typography } from '@/constants/Typography';
import { isRunningOnMac } from '@/utils/platform';
import { softHeaderOptions } from '@/components/navigation/softHeader';
import { useGitHubConnection } from '@/hooks/useConnectedIntegrations';
import { t } from '@/text';

export default function GitHubPage() {
    const { theme } = useUnistyles();
    const router = useRouter();
    const [repo, setRepo] = React.useState<string | null>(null);
    const repoPickerTriggerRef = React.useRef<(() => void) | null>(null);
    const title = repo ? repo.split('/').pop() || repo : t('github.allRepos');
    const useNativeSoftHeader = Platform.OS === 'ios' && !isRunningOnMac();

    const { disconnectingGitHub, handleDisconnectGitHub } = useGitHubConnection({
        onDisconnected: () => {
            if (router.canGoBack()) {
                router.back();
            } else {
                router.replace('/');
            }
        },
    });

    const renderPickerTitle = React.useCallback(() => (
        <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('github.switchRepo')}
            onPress={() => repoPickerTriggerRef.current?.()}
            hitSlop={12}
            style={{ alignItems: 'center', justifyContent: 'center' }}
        >
            <View style={{ flexDirection: 'row', alignItems: 'center', maxWidth: '100%' }}>
                <Text
                    numberOfLines={1}
                    ellipsizeMode="tail"
                    style={{
                        maxWidth: 200,
                        flexShrink: 1,
                        fontSize: 17,
                        lineHeight: 24,
                        color: theme.colors.header.tint,
                        ...Typography.default('semiBold'),
                    }}
                >
                    {title}
                </Text>
                <Ionicons name="chevron-down" size={13} color={theme.colors.textSecondary} style={{ marginLeft: 4 }} />
            </View>
        </Pressable>
    ), [title, theme.colors.header.tint, theme.colors.textSecondary]);

    const renderSettingsRight = React.useCallback(() => (
        <Pressable
            onPress={handleDisconnectGitHub}
            disabled={disconnectingGitHub}
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel={t('tabs.settings')}
            style={{ width: 38, height: 38, alignItems: 'center', justifyContent: 'center' }}
        >
            <Ionicons name="settings-outline" size={24} color={theme.colors.header.tint} />
        </Pressable>
    ), [handleDisconnectGitHub, disconnectingGitHub, theme.colors.header.tint]);

    return (
        <View style={{ flex: 1 }}>
            <Stack.Screen
                options={useNativeSoftHeader ? {
                    ...softHeaderOptions,
                    headerTitle: renderPickerTitle,
                    headerSubtitle: repo || t('tabs.github'),
                    headerSubtitleColor: theme.colors.textSecondary,
                    headerRight: renderSettingsRight,
                } : {
                    headerTitle: renderPickerTitle,
                    headerRight: renderSettingsRight,
                }}
            />
            <GitHubListView onRepoChange={setRepo} repoPickerTriggerRef={repoPickerTriggerRef} />
        </View>
    );
}
