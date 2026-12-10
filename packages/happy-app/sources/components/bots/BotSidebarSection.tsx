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
import { useIsTablet } from '@/utils/responsive';
import { PressHighlight } from '@/components/PressHighlight';
import { SESSION_SELECTION_BAR_GRAY } from '@/components/SessionColorMarker';
import { BotAvatar } from './BotVisuals';

const ROW_INSET = 8;
const ROW_RADIUS = 6;
const LIST_INSET = 16;
const ROW_HEIGHT = Platform.OS === 'web' ? 54 : 60;
const ROW_HEIGHT_COMPACT = 40;
const MARKER_HEIGHT = 20;
const MARKER_INSET = (ROW_HEIGHT - MARKER_HEIGHT) / 2;
const MARKER_INSET_COMPACT = (ROW_HEIGHT_COMPACT - 18) / 2;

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
    rowOuter: {
        position: 'relative',
    },
    rowFrame: {
        marginHorizontal: ROW_INSET,
        marginBottom: 4,
    },
    rowFrameCompact: {
        marginBottom: 2,
    },
    row: {
        height: ROW_HEIGHT,
        paddingHorizontal: LIST_INSET - ROW_INSET,
        borderRadius: ROW_RADIUS,
        overflow: 'hidden',
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
    },
    rowCompact: {
        height: ROW_HEIGHT_COMPACT,
        gap: 8,
    },
    rowSelected: {
        backgroundColor: theme.colors.surfaceSelected,
    },
    rowHover: {
        backgroundColor: theme.colors.sessionList.rowHover,
    },
    selectionBar: {
        position: 'absolute',
        left: 0,
        top: MARKER_INSET,
        bottom: MARKER_INSET + 4,
        width: 3,
        borderRadius: 1.5,
        backgroundColor: SESSION_SELECTION_BAR_GRAY,
    },
    selectionBarCompact: {
        top: MARKER_INSET_COMPACT,
        bottom: MARKER_INSET_COMPACT + 2,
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
    const isTablet = useIsTablet();

    const botOrder = useBotStore((s) => s.botOrder);
    const bots = useBotStore((s) => s.bots);
    const watchesByBotId = useBotStore((s) => s.watchesByBotId);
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

    if (botList.length === 0) {
        return null;
    }

    const handleBotPress = (bot: BotRecord) => {
        if (isTablet) {
            setHighlightedBotId(bot.id);
        } else {
            setHighlightedBotId(null);
        }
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
                // Match regular session rows: only paint persistent selected fill on desktop/tablet split-view,
                // never leave a Bot row stuck highlighted on single-column phones.
                const isSelected = isTablet && (
                    (bot.homeSessionId !== null && selectedSessionId === bot.homeSessionId) ||
                    (desktopPanelOpen && activePanelBotId === bot.id)
                );
                const hostLabel = bot.hostMachineId ? machineNames.get(bot.hostMachineId) : null;

                const subParts: string[] = [];
                if (managedCount > 0) subParts.push(`托管 ${managedCount}`);
                if (observedCount > 0) subParts.push(`监听 ${observedCount}`);
                if (subParts.length === 0) subParts.push(bot.scopeMode === 'global' ? '全局待命' : '指定范围');
                if (hostLabel) subParts.push(hostLabel);

                return (
                    <View key={bot.id} style={styles.rowOuter}>
                        <View style={[styles.rowFrame, compact && styles.rowFrameCompact]}>
                            <Pressable
                                onPress={() => handleBotPress(bot)}
                                style={({ hovered }: any) => [
                                    styles.row,
                                    compact && styles.rowCompact,
                                    Platform.OS === 'web' && hovered && styles.rowHover,
                                    isSelected && styles.rowSelected,
                                ]}
                            >
                                {({ pressed }) => (
                                    <>
                                        {Platform.OS !== 'web' && pressed && <PressHighlight />}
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
                                        {(needsYou > 0 || (managedCount + observedCount) > 0) && (
                                            <View style={styles.right}>
                                                {needsYou > 0 ? (
                                                    <View style={styles.needsYouDot}>
                                                        <Text style={styles.needsYouDotText}>{needsYou}</Text>
                                                    </View>
                                                ) : (
                                                    <View style={styles.countPill}>
                                                        <Text style={styles.countText}>{managedCount + observedCount}</Text>
                                                    </View>
                                                )}
                                            </View>
                                        )}
                                    </>
                                )}
                            </Pressable>
                        </View>
                        {isSelected && (
                            <View style={[styles.selectionBar, compact && styles.selectionBarCompact]} />
                        )}
                    </View>
                );
            })}
        </View>
    );
});
