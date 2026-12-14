import React, { useCallback, useState } from 'react';
import { View, ScrollView, RefreshControl } from 'react-native';
import { Stack } from 'expo-router';
import { UsagePanel } from '@/components/usage/UsagePanel';
import { SettingsAccountQuotaSection } from '@/components/usage/SettingsAccountQuotaSection';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { layout } from '@/components/layout';
import { t } from '@/text';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { softHeaderOptions } from '@/components/navigation/softHeader';

const stylesheet = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
        backgroundColor: theme.colors.groupped.background,
    },
    scrollContent: {
        alignItems: 'center',
    },
    contentWrapper: {
        width: '100%',
        maxWidth: layout.maxWidth,
    },
}));

export default function UsageSettingsScreen() {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const safeArea = useSafeAreaInsets();
    const [refreshing, setRefreshing] = useState(false);
    const [refreshNonce, setRefreshNonce] = useState(0);

    const handleRefresh = useCallback(() => {
        setRefreshing(true);
        setRefreshNonce((n) => n + 1);
    }, []);

    const handleRefreshComplete = useCallback(() => {
        setRefreshing(false);
    }, []);

    return (
        <View style={styles.container}>
            <Stack.Screen
                options={{
                    ...softHeaderOptions,
                    headerTitle: t('settings.usage'),
                }}
            />
            <ScrollView
                style={{ flex: 1 }}
                contentInsetAdjustmentBehavior="automatic"
                contentContainerStyle={[
                    styles.scrollContent,
                    { paddingBottom: safeArea.bottom + 20 }
                ]}
                refreshControl={
                    <RefreshControl
                        refreshing={refreshing}
                        onRefresh={handleRefresh}
                        tintColor={theme.colors.textSecondary}
                    />
                }
            >
                <View style={styles.contentWrapper}>
                    <SettingsAccountQuotaSection refreshNonce={refreshNonce} />
                    <UsagePanel
                        refreshNonce={refreshNonce}
                        onRefreshComplete={handleRefreshComplete}
                    />
                </View>
            </ScrollView>
        </View>
    );
}
