import * as React from 'react';
import { View, Pressable, Platform } from 'react-native';
import { DooTaskListView } from '@/components/DooTaskListView';
import { DooTaskCreateSheet, useDooTaskCreateItems } from '@/components/dootask/DooTaskCreateSheet';
import { NativeMenu } from '@/components/NativeMenu';
import { useUnistyles } from 'react-native-unistyles';
import { useRouter, Stack } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useDooTaskConnection } from '@/hooks/useConnectedIntegrations';
import { hapticsLight } from '@/components/haptics';
import { t } from '@/text';

const HEADER_LEADING_ACTION_MARGIN = Platform.OS === 'web' ? 8 : 4;

export default function DooTaskPage() {
    const { theme } = useUnistyles();
    const router = useRouter();

    const [createMenuVisible, setCreateMenuVisible] = React.useState(false);

    const { disconnectingDootask, handleDisconnectDootask } = useDooTaskConnection({
        onDisconnected: () => {
            if (router.canGoBack()) {
                router.back();
            } else {
                router.replace('/');
            }
        },
    });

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

    const createItems = useDooTaskCreateItems(handleSelectTask, handleSelectProject);

    return (
        <View style={{ flex: 1 }}>
            <Stack.Screen
                options={{
                    headerRight: () => (
                        <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                            <NativeMenu
                                items={createItems}
                                activation="press"
                                onFallbackOpen={handleCreatePress}
                                style={{
                                    width: 38,
                                    height: 38,
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    marginRight: HEADER_LEADING_ACTION_MARGIN,
                                }}
                            >
                                <Ionicons
                                    name="add"
                                    size={26}
                                    color={theme.colors.header.tint}
                                />
                            </NativeMenu>
                            <Pressable
                                onPress={handleDisconnectDootask}
                                disabled={disconnectingDootask}
                                hitSlop={10}
                                accessibilityRole="button"
                                accessibilityLabel={t('tabs.settings')}
                                style={{
                                    width: 38,
                                    height: 38,
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                }}
                            >
                                <Ionicons
                                    name="settings-outline"
                                    size={24}
                                    color={theme.colors.header.tint}
                                />
                            </Pressable>
                        </View>
                    ),
                }}
            />
            <DooTaskListView />
            <DooTaskCreateSheet
                visible={createMenuVisible}
                onClose={handleCreateMenuClose}
                onSelectTask={handleSelectTask}
                onSelectProject={handleSelectProject}
            />
        </View>
    );
}
