import React from 'react';
import { Pressable, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { layout } from '@/components/layout';
import { ActionMenuModal } from '@/components/ActionMenuModal';
import type { ActionMenuItem } from '@/components/ActionMenu';
import { Modal } from '@/modal';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import type { Session } from '@/sync/storageTypes';
import {
    findBotByHomeSessionId,
    getPrimaryWatchForSession,
    useBotStore,
} from '@/sync/bots/botStore';
import {
    attachSessionWatch,
    detachSessionWatch,
    pauseBotLease,
    resumeBotLease,
    toggleSessionPrivate,
} from '@/sync/bots/botOps';

const styles = StyleSheet.create((theme) => ({
    outer: {
        width: '100%',
        alignItems: 'center',
        paddingHorizontal: 12,
        paddingTop: 6,
        paddingBottom: 2,
    },
    pill: {
        width: '100%',
        maxWidth: layout.maxWidth,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        paddingHorizontal: 12,
        paddingVertical: 7,
        borderRadius: 12,
        borderWidth: 1,
    },
    left: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 7,
        flex: 1,
        minWidth: 0,
    },
    label: {
        fontSize: 12.5,
        flexShrink: 1,
        ...Typography.default('medium'),
    },
    actions: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    btn: {
        paddingHorizontal: 9,
        height: 24,
        borderRadius: 7,
        alignItems: 'center',
        justifyContent: 'center',
    },
    btnText: {
        fontSize: 11.5,
        ...Typography.default('semiBold'),
    },
    headerBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        height: 30,
        paddingHorizontal: 9,
        borderRadius: 15,
        backgroundColor: theme.dark ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.06)',
        marginRight: 6,
    },
    headerBtnActive: {
        backgroundColor: theme.dark ? 'rgba(59, 130, 246, 0.24)' : 'rgba(37, 99, 235, 0.12)',
    },
    headerBtnText: {
        fontSize: 12,
        ...Typography.default('medium'),
    },
}));

/**
 * Rounded floating status pill embedded inside the chat content column (zero full-width divider lines).
 * Displays Bot management / soft-takeover / read-only watch / cryptographic privacy state with 1-tap controls.
 */
export const BotSessionLeaseBanner = React.memo(({ session }: { session: Session }) => {
    const { theme } = useUnistyles();
    const navigateToSession = useNavigateToSession();
    const [busy, setBusy] = React.useState(false);

    const watchesBySessionId = useBotStore((s) => s.watchesBySessionId);
    const bots = useBotStore((s) => s.bots);
    const hasAnyBot = useBotStore((s) => s.botOrder.length > 0);
    const openBotPanel = useBotStore((s) => s.openBotPanel);

    const homeBot = findBotByHomeSessionId(bots, session.id);
    if (homeBot || session.accessLevel) {
        return null;
    }

    const watch = getPrimaryWatchForSession(watchesBySessionId, session.id);
    const bot = watch ? bots[watch.botId] : null;
    const isPrivate = !watch && hasAnyBot && session.botDataKey === null;

    if (!watch && !isPrivate) {
        return null;
    }

    const run = async (fn: () => Promise<void>) => {
        if (busy) return;
        setBusy(true);
        try {
            await fn();
        } catch (error) {
            Modal.alert('操作失败', error instanceof Error ? error.message : String(error));
        } finally {
            setBusy(false);
        }
    };

    const goToBot = () => {
        if (!bot) return;
        if (bot.homeSessionId) {
            navigateToSession(bot.homeSessionId);
        } else {
            openBotPanel(bot.id, 'watches');
        }
    };

    if (isPrivate) {
        return (
            <View style={styles.outer}>
                <View
                    style={[
                        styles.pill,
                        {
                            backgroundColor: theme.dark ? 'rgba(148,163,184,0.10)' : 'rgba(100,116,139,0.07)',
                            borderColor: theme.dark ? 'rgba(148,163,184,0.2)' : 'rgba(100,116,139,0.16)',
                        },
                    ]}
                >
                    <View style={styles.left}>
                        <Ionicons name="lock-closed-outline" size={14} color={theme.colors.textSecondary} />
                        <Text style={[styles.label, { color: theme.colors.textSecondary }]} numberOfLines={1}>
                            私密会话 · 密码学隔离，Bot 不可见
                        </Text>
                    </View>
                    <View style={styles.actions}>
                        <Pressable
                            style={[styles.btn, { backgroundColor: theme.colors.surface }]}
                            disabled={busy}
                            onPress={() => run(() => toggleSessionPrivate(session.id, false))}
                        >
                            <Text style={[styles.btnText, { color: theme.colors.text }]}>取消私密</Text>
                        </Pressable>
                    </View>
                </View>
            </View>
        );
    }

    const botName = bot?.config?.name || bot?.slug || 'Bot';
    const isManaged = watch!.mode === 'manage';
    const isPausedByHuman = isManaged && watch!.manageState === 'paused_by_human';

    const pillColors = isPausedByHuman
        ? {
            bg: theme.dark ? 'rgba(245, 158, 11, 0.14)' : 'rgba(245, 158, 11, 0.09)',
            border: theme.dark ? 'rgba(245, 158, 11, 0.32)' : 'rgba(245, 158, 11, 0.25)',
            fg: theme.dark ? '#FBBF24' : '#B45309',
            ctaBg: theme.dark ? 'rgba(245, 158, 11, 0.28)' : 'rgba(245, 158, 11, 0.18)',
        }
        : isManaged
            ? {
                bg: theme.dark ? 'rgba(59, 130, 246, 0.14)' : 'rgba(37, 99, 235, 0.075)',
                border: theme.dark ? 'rgba(59, 130, 246, 0.30)' : 'rgba(37, 99, 235, 0.20)',
                fg: theme.dark ? '#93C5FD' : '#1D4ED8',
                ctaBg: theme.dark ? 'rgba(59, 130, 246, 0.24)' : 'rgba(37, 99, 235, 0.14)',
            }
            : {
                bg: theme.dark ? 'rgba(148, 163, 184, 0.12)' : 'rgba(100, 116, 139, 0.07)',
                border: theme.dark ? 'rgba(148, 163, 184, 0.22)' : 'rgba(100, 116, 139, 0.16)',
                fg: theme.colors.textSecondary,
                ctaBg: theme.colors.surface,
            };

    return (
        <View style={styles.outer}>
            <View
                style={[
                    styles.pill,
                    { backgroundColor: pillColors.bg, borderColor: pillColors.border },
                ]}
            >
                <View style={styles.left}>
                    <Ionicons
                        name={isPausedByHuman ? 'hand-left-outline' : isManaged ? 'sparkles' : 'eye-outline'}
                        size={14}
                        color={pillColors.fg}
                    />
                    <Text style={[styles.label, { color: pillColors.fg }]} numberOfLines={1}>
                        {isPausedByHuman
                            ? `你已接管 · ${botName} 已暂停自动发言`
                            : isManaged
                                ? `由 ${botName} 托管中（直接打字即可随时接管）`
                                : `由 ${botName} 只读监听中`}
                    </Text>
                </View>

                <View style={styles.actions}>
                    {isPausedByHuman ? (
                        <Pressable
                            style={[styles.btn, { backgroundColor: pillColors.ctaBg }]}
                            disabled={busy}
                            onPress={() => run(() => resumeBotLease(session.id).then(() => {}))}
                        >
                            <Text style={[styles.btnText, { color: pillColors.fg }]}>交回托管</Text>
                        </Pressable>
                    ) : isManaged ? (
                        <Pressable
                            style={[styles.btn, { backgroundColor: pillColors.ctaBg }]}
                            disabled={busy}
                            onPress={() => run(() => pauseBotLease(session.id).then(() => {}))}
                        >
                            <Text style={[styles.btnText, { color: pillColors.fg }]}>暂停托管</Text>
                        </Pressable>
                    ) : (
                        <Pressable
                            style={[styles.btn, { backgroundColor: pillColors.ctaBg }]}
                            disabled={busy}
                            onPress={() => run(() => attachSessionWatch(watch!.botId, session.id, 'manage', { forceTransfer: true }).then(() => {}))}
                        >
                            <Text style={[styles.btnText, { color: theme.colors.text }]}>转为托管</Text>
                        </Pressable>
                    )}

                    {bot && (
                        <Pressable
                            style={[styles.btn, { backgroundColor: theme.colors.surface }]}
                            onPress={goToBot}
                        >
                            <Text style={[styles.btnText, { color: theme.colors.text }]}>去 Bot</Text>
                        </Pressable>
                    )}
                </View>
            </View>
        </View>
    );
});

/**
 * Top-right header action in SessionView:
 * - For a Bot's Home Session: toggles the outer full-height BotPanel (`面板`).
 * - For a regular owned session: opens the `🤖 交给 Bot ▾` quick-handoff / privacy menu.
 */
export const BotSessionHeaderAction = React.memo(({ session }: { session: Session }) => {
    const { theme } = useUnistyles();
    const [menuVisible, setMenuVisible] = React.useState(false);

    const bots = useBotStore((s) => s.bots);
    const botOrder = useBotStore((s) => s.botOrder);
    const watchesBySessionId = useBotStore((s) => s.watchesBySessionId);
    const desktopPanelOpen = useBotStore((s) => s.desktopPanelOpen);
    const activePanelBotId = useBotStore((s) => s.activePanelBotId);
    const toggleBotPanel = useBotStore((s) => s.toggleBotPanel);

    const homeBot = findBotByHomeSessionId(bots, session.id);

    if (session.accessLevel) {
        return null;
    }

    if (homeBot) {
        const isOpen = desktopPanelOpen && activePanelBotId === homeBot.id;
        return (
            <Pressable
                style={[styles.headerBtn, isOpen && styles.headerBtnActive]}
                onPress={() => toggleBotPanel(homeBot.id)}
                accessibilityRole="button"
                accessibilityLabel="打开 Bot 面板"
            >
                <Ionicons
                    name="albums-outline"
                    size={14}
                    color={isOpen ? theme.colors.textLink : theme.colors.header.tint}
                />
                <Text
                    style={[
                        styles.headerBtnText,
                        { color: isOpen ? theme.colors.textLink : theme.colors.header.tint },
                    ]}
                >
                    面板
                </Text>
            </Pressable>
        );
    }

    const botList = botOrder.map((id) => bots[id]).filter(Boolean);
    if (botList.length === 0) {
        return null;
    }

    const primaryWatch = getPrimaryWatchForSession(watchesBySessionId, session.id);
    const isPrivate = session.botDataKey === null;

    const menuItems: ActionMenuItem[] = [];
    if (!isPrivate) {
        for (const bot of botList) {
            const isCurrentManager = primaryWatch?.botId === bot.id && primaryWatch.mode === 'manage';
            menuItems.push({
                label: isCurrentManager ? `正由 ${bot.config.name} 托管` : `交给 ${bot.config.name} 托管`,
                selected: isCurrentManager,
                icon: { ionicon: 'sparkles', sfSymbol: 'sparkles' },
                onPress: () => {
                    if (isCurrentManager) return;
                    void attachSessionWatch(bot.id, session.id, 'manage', { forceTransfer: true }).catch((err) => {
                        Modal.alert('托管失败', err instanceof Error ? err.message : String(err));
                    });
                },
            });
            menuItems.push({
                label: `让 ${bot.config.name} 只读监听`,
                icon: { ionicon: 'eye-outline', sfSymbol: 'eye' },
                onPress: () => {
                    void attachSessionWatch(bot.id, session.id, 'observe').catch((err) => {
                        Modal.alert('监听失败', err instanceof Error ? err.message : String(err));
                    });
                },
            });
        }
    }

    if (primaryWatch) {
        menuItems.push({
            label: '解除 Bot 绑定',
            startsSection: true,
            icon: { ionicon: 'unlink-outline', sfSymbol: 'link' },
            onPress: () => {
                void detachSessionWatch(primaryWatch.botId, session.id).catch((err) => {
                    Modal.alert('解除失败', err instanceof Error ? err.message : String(err));
                });
            },
        });
    }

    menuItems.push({
        label: isPrivate ? '取消私密（允许 Bot 查看）' : '设为私密（Bot 密码学不可见）',
        startsSection: !primaryWatch,
        icon: isPrivate
            ? { ionicon: 'lock-open-outline', sfSymbol: 'lock.open' }
            : { ionicon: 'lock-closed-outline', sfSymbol: 'lock' },
        destructive: !isPrivate,
        onPress: () => {
            void toggleSessionPrivate(session.id, !isPrivate).catch((err) => {
                Modal.alert('切换私密失败', err instanceof Error ? err.message : String(err));
            });
        },
    });

    return (
        <>
            <Pressable
                style={[styles.headerBtn, primaryWatch && styles.headerBtnActive]}
                onPress={() => setMenuVisible(true)}
                accessibilityRole="button"
                accessibilityLabel="交给 Bot"
            >
                <Ionicons
                    name={isPrivate ? 'lock-closed-outline' : 'sparkles'}
                    size={13.5}
                    color={primaryWatch ? theme.colors.textLink : theme.colors.header.tint}
                />
                <Text
                    style={[
                        styles.headerBtnText,
                        { color: primaryWatch ? theme.colors.textLink : theme.colors.header.tint },
                    ]}
                >
                    {isPrivate ? '私密' : primaryWatch ? '已绑定' : '交给 Bot'}
                </Text>
                <Ionicons
                    name="chevron-down"
                    size={12}
                    color={primaryWatch ? theme.colors.textLink : theme.colors.header.tint}
                />
            </Pressable>
            <ActionMenuModal
                visible={menuVisible}
                items={menuItems}
                onClose={() => setMenuVisible(false)}
            />
        </>
    );
});
