import React from 'react';
import { Platform, Pressable, View } from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { useBotStore, type BotRecord } from '@/sync/bots/botStore';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { useMachineNameMap } from '@/hooks/useMachineNameMap';
import { useSessions } from '@/sync/storage';
import { BotAvatar } from './BotVisuals';
import { BotOnboardingSyncModal } from './BotOnboardingSyncModal';

const ROW_INSET = 8;
const LIST_INSET = 16;

const styles = StyleSheet.create((theme) => ({
    section: {
        marginBottom: 14,
    },
    header: {
        height: 36,
        paddingHorizontal: LIST_INSET,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
    },
    headerLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    headerTitle: {
        fontSize: 12,
        letterSpacing: 0.4,
        color: theme.colors.groupped.sectionTitle,
        ...Typography.default('semiBold'),
    },
    needsYouChip: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        paddingHorizontal: 7,
        height: 20,
        borderRadius: 10,
        backgroundColor: theme.dark ? 'rgba(245, 158, 11, 0.22)' : 'rgba(245, 158, 11, 0.14)',
    },
    needsYouText: {
        fontSize: 11,
        color: theme.dark ? '#FBBF24' : '#B45309',
        ...Typography.default('semiBold'),
    },
    addButton: {
        width: 24,
        height: 24,
        borderRadius: 6,
        alignItems: 'center',
        justifyContent: 'center',
    },
    rowFrame: {
        marginHorizontal: ROW_INSET,
        marginBottom: 2,
    },
    row: {
        height: Platform.OS === 'web' ? 54 : 60,
        paddingHorizontal: LIST_INSET - ROW_INSET,
        borderRadius: 8,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
    },
    rowCompact: {
        height: 40,
        gap: 8,
    },
    rowSelected: {
        backgroundColor: theme.colors.surfaceSelected,
    },
    rowHover: {
        backgroundColor: theme.colors.sessionList.rowHover,
    },
    content: {
        flex: 1,
        minWidth: 0,
        justifyContent: 'center',
    },
    nameRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    name: {
        fontSize: 15,
        color: theme.colors.sessionList.text,
        flexShrink: 1,
        ...Typography.default('medium'),
    },
    nameCompact: {
        fontSize: 14.5,
    },
    subtext: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        marginTop: 1,
        ...Typography.default(),
    },
    right: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    countPill: {
        paddingHorizontal: 6,
        height: 18,
        borderRadius: 9,
        backgroundColor: theme.dark ? 'rgba(59, 130, 246, 0.2)' : 'rgba(37, 99, 235, 0.1)',
        alignItems: 'center',
        justifyContent: 'center',
    },
    countText: {
        fontSize: 10.5,
        color: theme.dark ? '#93C5FD' : '#1D4ED8',
        ...Typography.default('medium'),
    },
    needsYouDot: {
        minWidth: 18,
        height: 18,
        paddingHorizontal: 5,
        borderRadius: 9,
        backgroundColor: '#F59E0B',
        alignItems: 'center',
        justifyContent: 'center',
    },
    needsYouDotText: {
        fontSize: 10.5,
        color: '#FFFFFF',
        ...Typography.default('semiBold'),
    },
    panelTrigger: {
        width: 26,
        height: 26,
        borderRadius: 6,
        alignItems: 'center',
        justifyContent: 'center',
    },
    onboardingBanner: {
        marginHorizontal: ROW_INSET,
        marginTop: 4,
        paddingHorizontal: 10,
        paddingVertical: 7,
        borderRadius: 8,
        backgroundColor: theme.dark ? 'rgba(59, 130, 246, 0.14)' : 'rgba(37, 99, 235, 0.08)',
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 6,
    },
    onboardingText: {
        fontSize: 11.5,
        color: theme.dark ? '#93C5FD' : '#1D4ED8',
        flex: 1,
        ...Typography.default('medium'),
    },
}));

/**
 * Top Account-Level Bots section embedded inside the unified session list.
 * Visible under "All machines" and single-machine views; never shown in "Shared with me".
 * Uses 34px rounded-square avatars in normal mode and 24px in compact mode.
 */
export const BotSidebarSection = React.memo(({
    compact = false,
    selectedSessionId,
}: {
    compact?: boolean;
    selectedSessionId?: string | null;
}) => {
    const router = useRouter();
    const navigateToSession = useNavigateToSession();
    const machineNames = useMachineNameMap();
    const { theme } = useUnistyles();

    const botOrder = useBotStore((s) => s.botOrder);
    const bots = useBotStore((s) => s.bots);
    const watchesByBotId = useBotStore((s) => s.watchesByBotId);
    const highlightedBotId = useBotStore((s) => s.highlightedBotId);
    const activePanelBotId = useBotStore((s) => s.activePanelBotId);
    const desktopPanelOpen = useBotStore((s) => s.desktopPanelOpen);
    const setHighlightedBotId = useBotStore((s) => s.setHighlightedBotId);
    const openBotPanel = useBotStore((s) => s.openBotPanel);

    const botList: BotRecord[] = React.useMemo(
        () => botOrder.map((id) => bots[id]).filter((b): b is BotRecord => Boolean(b)),
        [botOrder, bots],
    );

    const totalNeedsYou = React.useMemo(
        () => botList.reduce((acc, b) => acc + (b.itemCounts?.needs_you ?? 0), 0),
        [botList],
    );

    const rawSessions = useSessions();
    const unsyncedCount = React.useMemo(() => {
        if (!rawSessions || botList.length === 0) return 0;
        let count = 0;
        for (const item of rawSessions) {
            if (typeof item !== 'string' && !item.accessLevel && !item.ownerProfile && !item.botDataKey) {
                count += 1;
            }
        }
        return count;
    }, [rawSessions, botList.length]);
    const [dismissedOnboarding, setDismissedOnboarding] = React.useState(false);
    const [showOnboardingModal, setShowOnboardingModal] = React.useState(false);

    if (botList.length === 0) {
        return null;
    }

    const handleBotPress = (bot: BotRecord) => {
        setHighlightedBotId(highlightedBotId === bot.id ? null : bot.id);
        if (bot.homeSessionId) {
            navigateToSession(bot.homeSessionId);
        } else {
            openBotPanel(bot.id, 'watches');
        }
    };

    return (
        <View style={styles.section}>
            <View style={styles.header}>
                <View style={styles.headerLeft}>
                    <Text style={styles.headerTitle}>BOTS</Text>
                    {totalNeedsYou > 0 && (
                        <Pressable
                            style={styles.needsYouChip}
                            onPress={() => {
                                const first = botList.find((b) => (b.itemCounts?.needs_you ?? 0) > 0);
                                if (first) handleBotPress(first);
                            }}
                        >
                            <Ionicons name="alert-circle" size={12} color={theme.dark ? '#FBBF24' : '#B45309'} />
                            <Text style={styles.needsYouText}>需要你 {totalNeedsYou}</Text>
                        </Pressable>
                    )}
                </View>
                <Pressable
                    style={styles.addButton}
                    onPress={() => router.push('/new?type=bot')}
                    accessibilityRole="button"
                    accessibilityLabel="新建 Bot"
                >
                    <Ionicons name="add" size={18} color={theme.colors.groupped.sectionTitle} />
                </Pressable>
            </View>

            {botList.map((bot) => {
                const watches = watchesByBotId[bot.id] ?? [];
                const managedCount = watches.filter((w) => w.mode === 'manage').length;
                const observedCount = watches.filter((w) => w.mode === 'observe').length;
                const needsYou = bot.itemCounts?.needs_you ?? 0;
                const isSelected =
                    (bot.homeSessionId !== null && selectedSessionId === bot.homeSessionId) ||
                    (desktopPanelOpen && activePanelBotId === bot.id) ||
                    highlightedBotId === bot.id;
                const hostLabel = bot.hostMachineId ? machineNames.get(bot.hostMachineId) : null;

                const subParts: string[] = [];
                if (managedCount > 0) subParts.push(`托管 ${managedCount}`);
                if (observedCount > 0) subParts.push(`监听 ${observedCount}`);
                if (subParts.length === 0) subParts.push(bot.scopeMode === 'global' ? '全局待命' : '指定范围');
                if (hostLabel) subParts.push(hostLabel);

                return (
                    <View key={bot.id} style={styles.rowFrame}>
                        <Pressable
                            onPress={() => handleBotPress(bot)}
                            style={({ hovered, pressed }: any) => [
                                styles.row,
                                compact && styles.rowCompact,
                                Platform.OS === 'web' && (hovered || pressed) && styles.rowHover,
                                isSelected && styles.rowSelected,
                            ]}
                        >
                            <BotAvatar
                                bot={bot}
                                size={compact ? 24 : (Platform.OS === 'web' ? 34 : 40)}
                                hasNeedsYou={needsYou > 0}
                            />
                            <View style={styles.content}>
                                <View style={styles.nameRow}>
                                    <Text style={[styles.name, compact && styles.nameCompact]} numberOfLines={1}>
                                        {bot.config?.name || bot.slug}
                                    </Text>
                                </View>
                                {!compact && (
                                    <Text style={styles.subtext} numberOfLines={1}>
                                        {subParts.join(' · ')}
                                    </Text>
                                )}
                            </View>
                            <View style={styles.right}>
                                {needsYou > 0 ? (
                                    <View style={styles.needsYouDot}>
                                        <Text style={styles.needsYouDotText}>{needsYou}</Text>
                                    </View>
                                ) : (managedCount + observedCount) > 0 ? (
                                    <View style={styles.countPill}>
                                        <Text style={styles.countText}>{managedCount + observedCount}</Text>
                                    </View>
                                ) : null}
                                <Pressable
                                    style={styles.panelTrigger}
                                    onPress={(e) => {
                                        e.stopPropagation?.();
                                        openBotPanel(bot.id, 'watches');
                                    }}
                                    accessibilityRole="button"
                                    accessibilityLabel="打开 Bot 面板"
                                >
                                    <Ionicons name="options-outline" size={15} color={theme.colors.textSecondary} />
                                </Pressable>
                            </View>
                        </Pressable>
                    </View>
                );
            })}

            {!dismissedOnboarding && unsyncedCount > 0 && (
                <Pressable
                    style={styles.onboardingBanner}
                    onPress={() => setShowOnboardingModal(true)}
                >
                    <Ionicons name="key-outline" size={13} color={theme.dark ? '#93C5FD' : '#1D4ED8'} />
                    <Text style={styles.onboardingText} numberOfLines={1}>
                        {unsyncedCount} 个历史会话未同步 Bot 密钥 · 去勾选
                    </Text>
                    <Pressable
                        hitSlop={8}
                        onPress={(e) => {
                            e.stopPropagation?.();
                            setDismissedOnboarding(true);
                        }}
                    >
                        <Ionicons name="close" size={13} color={theme.dark ? '#93C5FD' : '#1D4ED8'} />
                    </Pressable>
                </Pressable>
            )}

            <BotOnboardingSyncModal
                visible={showOnboardingModal}
                onClose={() => setShowOnboardingModal(false)}
            />
        </View>
    );
});
