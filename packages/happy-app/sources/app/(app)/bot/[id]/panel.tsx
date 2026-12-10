import React from 'react';
import { ActivityIndicator, Platform, View } from 'react-native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useHeaderHeight as useNavigationHeaderHeight } from '@react-navigation/elements';
import { useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { BotPanel } from '@/components/bots/BotPanel';
import { softHeaderOptions } from '@/components/navigation/softHeader';
import { useBotStore, type BotMemorySubTab, type BotPanelTab, type BotWorkSubTab } from '@/sync/bots/botStore';
import { useMachineNameMap } from '@/hooks/useMachineNameMap';
import { isRunningOnMac } from '@/utils/platform';

const VALID_TABS = new Set<BotPanelTab>(['watches', 'memory', 'soul', 'settings']);
const VALID_MEMORY_SUBS = new Set<BotMemorySubTab>(['facts', 'history']);
const VALID_WORK_SUBS = new Set<BotWorkSubTab>(['items', 'sessions', 'automations']);

/**
 * Native full-screen Bot Panel page for mobile / narrow viewports so iOS edge-swipe back
 * and native stack transitions work out of the box (desktop wide screens still use the outer
 * right side dock in `BotRightPanelDock`).
 */
export default function BotPanelPage() {
    const router = useRouter();
    const { theme } = useUnistyles();
    const params = useLocalSearchParams<{ id?: string; tab?: string; sub?: string }>();
    const botId = typeof params.id === 'string' ? params.id : '';
    const initialTab = typeof params.tab === 'string' && VALID_TABS.has(params.tab as BotPanelTab)
        ? (params.tab as BotPanelTab)
        : null;
    const initialMemorySub = typeof params.sub === 'string' && VALID_MEMORY_SUBS.has(params.sub as BotMemorySubTab)
        ? (params.sub as BotMemorySubTab)
        : null;
    const initialWorkSub = typeof params.sub === 'string' && VALID_WORK_SUBS.has(params.sub as BotWorkSubTab)
        ? (params.sub as BotWorkSubTab)
        : null;

    const bot = useBotStore((s) => (botId ? s.bots[botId] ?? null : null));
    const loading = useBotStore((s) => s.loading);
    const setPanelTab = useBotStore((s) => s.setPanelTab);
    const setWorkSubTab = useBotStore((s) => s.setWorkSubTab);
    const setMemorySubTab = useBotStore((s) => s.setMemorySubTab);
    const machineNames = useMachineNameMap();
    const headerHeight = useNavigationHeaderHeight();
    const shouldUseTransparentNativeHeader = Platform.OS === 'ios' && !isRunningOnMac();

    React.useEffect(() => {
        if (initialTab) {
            setPanelTab(initialTab);
        }
        if (initialMemorySub) {
            setMemorySubTab(initialMemorySub);
        }
        if (initialWorkSub) {
            setWorkSubTab(initialWorkSub);
        }
    }, [initialTab, initialMemorySub, initialWorkSub, setPanelTab, setMemorySubTab, setWorkSubTab]);

    const hostLabel = bot?.hostMachineId
        ? (machineNames.get(bot.hostMachineId) ?? bot.hostMachineId)
        : undefined;
    const subtitle = bot
        ? `@${bot.slug}${hostLabel ? ` · ${hostLabel}` : ''}`
        : undefined;

    const screenOptions = React.useMemo(() => ({
        ...(shouldUseTransparentNativeHeader ? softHeaderOptions : {}),
        headerShown: true,
        headerTitle: bot?.config.name || 'Bot 面板',
        headerSubtitle: shouldUseTransparentNativeHeader ? subtitle : undefined,
        headerSubtitleColor: shouldUseTransparentNativeHeader ? theme.colors.textSecondary : undefined,
    }), [shouldUseTransparentNativeHeader, bot?.config.name, subtitle, theme.colors.textSecondary]);

    const handleClose = React.useCallback(() => {
        if (router.canGoBack()) {
            router.back();
        } else {
            router.replace('/');
        }
    }, [router]);

    return (
        <>
            <Stack.Screen options={screenOptions} />
            {bot ? (
                <BotPanel
                    bot={bot}
                    onClose={handleClose}
                    embedded
                    headerTopInset={shouldUseTransparentNativeHeader ? headerHeight : 0}
                />
            ) : loading ? (
                <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: theme.colors.groupped.background }}>
                    <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                </View>
            ) : (
                <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: theme.colors.groupped.background, paddingHorizontal: 32 }}>
                    <Text style={{ fontSize: 15, color: theme.colors.textSecondary, textAlign: 'center' }}>
                        未找到该 Bot
                    </Text>
                </View>
            )}
        </>
    );
}
