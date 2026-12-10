import React from 'react';
import { Platform, Pressable, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { layout } from '@/components/layout';
import { ActionMenuModal } from '@/components/ActionMenuModal';
import type { ActionMenuIcon, ActionMenuItem } from '@/components/ActionMenu';
import { NativeMenu } from '@/components/NativeMenu';
import { Modal } from '@/modal';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import type { Session } from '@/sync/storageTypes';
import {
    findBotByHomeSessionId,
    getPrimaryWatchForSession,
    useBotStore,
    type BotRecord,
    type BotWatchRecord,
} from '@/sync/bots/botStore';
import {
    attachSessionWatch,
    detachSessionWatch,
    pauseBotLease,
    resumeBotLease,
    toggleSessionPrivate,
} from '@/sync/bots/botOps';
import { BotHeaderStatusIcon, type BotHeaderIconVariant } from './BotVisuals';

const HEADER_ICON_MARGIN = Platform.OS === 'web' ? 8 : 4;

const styles = StyleSheet.create((theme) => ({
    outer: {
        width: '100%',
        alignItems: 'center',
        paddingHorizontal: 12,
        paddingTop: 6,
        paddingBottom: 4,
        zIndex: 25,
    },
    outerFloating: {
        position: 'absolute',
        left: 0,
        right: 0,
        zIndex: 25,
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
        borderRadius: 14,
        borderWidth: 1,
    },
    pillFloating: {
        shadowColor: '#000000',
        shadowOffset: { width: 0, height: 3 },
        shadowOpacity: theme.dark ? 0.32 : 0.1,
        shadowRadius: 8,
        elevation: 4,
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
    headerIconBtn: {
        width: 38,
        height: 38,
        alignItems: 'center',
        justifyContent: 'center',
        marginRight: HEADER_ICON_MARGIN,
        position: 'relative',
    },
    // Keep the exact 38×38 box (so left capsule padding matches the 2-icon capsule) while
    // compensating `+`'s 10px inner glyph margin for the 24px Bot icon (`7px` inner pad + `-2px` + `10px` = `15px`).
    headerIconBtnRegular: {
        width: 38,
        height: 38,
        alignItems: 'center',
        justifyContent: 'center',
        marginRight: Platform.OS === 'web' ? 2 : -2,
        position: 'relative',
    },
    headerIconInner: {
        flex: 1,
        alignSelf: 'stretch',
        alignItems: 'center',
        justifyContent: 'center',
        position: 'relative',
    },
    headerNeedsYouDot: {
        position: 'absolute',
        top: 8,
        right: 5,
        width: 7,
        height: 7,
        borderRadius: 3.5,
        backgroundColor: '#F59E0B',
    },
}));

/**
 * Returns whether `BotSessionLeaseBanner` will render a visible bar for this session
 * (only when a Bot is actively managing, paused-by-human, or observing this session —
 * never for unattached/private sessions).
 */
export function useHasBotLeaseBanner(session: Session | null | undefined): boolean {
    const watchesBySessionId = useBotStore((s) => s.watchesBySessionId);
    const bots = useBotStore((s) => s.bots);

    if (!session || session.accessLevel) return false;
    if (findBotByHomeSessionId(bots, session.id)) return false;

    const watch = getPrimaryWatchForSession(watchesBySessionId, session.id);
    return Boolean(watch);
}

/**
 * Rounded floating status pill placed cleanly below the navigation header (respecting iOS transparent
 * header inset so it never enters the safe area / status bar).
 * Shown ONLY while a Bot is actively managing, soft-paused, or observing this session.
 */
export const BotSessionLeaseBanner = React.memo(({
    session,
    topInset = 0,
    floating = false,
}: {
    session: Session;
    topInset?: number;
    floating?: boolean;
}) => {
    const { theme } = useUnistyles();
    const navigateToSession = useNavigateToSession();
    const [busy, setBusy] = React.useState(false);

    const watchesBySessionId = useBotStore((s) => s.watchesBySessionId);
    const bots = useBotStore((s) => s.bots);
    const openBotPanel = useBotStore((s) => s.openBotPanel);
    const botListCount = useBotStore((s) => s.botOrder.length);

    const homeBot = findBotByHomeSessionId(bots, session.id);
    if (homeBot || session.accessLevel) {
        return null;
    }

    const watch = getPrimaryWatchForSession(watchesBySessionId, session.id);
    if (!watch) {
        return null;
    }
    const bot = bots[watch.botId] ?? null;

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

    const botName = botListCount <= 1 ? 'Bot' : (bot?.config?.name || bot?.slug || 'Bot');
    const isManaged = watch!.mode === 'manage';
    const isPausedByHuman = isManaged && watch!.manageState === 'paused_by_human';

    const pillColors = isPausedByHuman
        ? {
            bg: floating
                ? (theme.dark ? 'rgba(42, 32, 16, 0.94)' : 'rgba(255, 250, 238, 0.95)')
                : (theme.dark ? 'rgba(245, 158, 11, 0.14)' : 'rgba(245, 158, 11, 0.09)'),
            border: theme.dark ? 'rgba(245, 158, 11, 0.36)' : 'rgba(245, 158, 11, 0.28)',
            fg: theme.dark ? '#FBBF24' : '#B45309',
            ctaBg: theme.dark ? 'rgba(245, 158, 11, 0.28)' : 'rgba(245, 158, 11, 0.18)',
        }
        : isManaged
            ? {
                bg: floating
                    ? (theme.dark ? 'rgba(22, 33, 52, 0.94)' : 'rgba(242, 247, 255, 0.95)')
                    : (theme.dark ? 'rgba(59, 130, 246, 0.14)' : 'rgba(37, 99, 235, 0.075)'),
                border: theme.dark ? 'rgba(59, 130, 246, 0.34)' : 'rgba(37, 99, 235, 0.22)',
                fg: theme.dark ? '#93C5FD' : '#1D4ED8',
                ctaBg: theme.dark ? 'rgba(59, 130, 246, 0.24)' : 'rgba(37, 99, 235, 0.14)',
            }
            : {
                bg: floating
                    ? (theme.dark ? 'rgba(30, 32, 38, 0.94)' : 'rgba(248, 249, 251, 0.95)')
                    : (theme.dark ? 'rgba(148, 163, 184, 0.12)' : 'rgba(100, 116, 139, 0.07)'),
                border: theme.dark ? 'rgba(148, 163, 184, 0.24)' : 'rgba(100, 116, 139, 0.18)',
                fg: theme.colors.textSecondary,
                ctaBg: theme.colors.surface,
            };

    return (
        <View
            pointerEvents="box-none"
            style={[
                styles.outer,
                floating ? [styles.outerFloating, { top: topInset }] : (topInset > 0 && { marginTop: topInset }),
            ]}
        >
            <View
                style={[
                    styles.pill,
                    floating && styles.pillFloating,
                    { backgroundColor: pillColors.bg, borderColor: pillColors.border },
                ]}
            >
                <View style={styles.left}>
                    <BotHeaderStatusIcon
                        variant={isPausedByHuman ? 'paused' : isManaged ? 'managed' : 'observe'}
                        size={16}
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

export type BotSessionHeaderConfig =
    | {
        kind: 'home';
        homeBot: BotRecord;
        isOpen: boolean;
        needsYou: number;
        tintColor?: string;
        onToggle: () => void;
    }
    | {
        kind: 'regular';
        isPrivate: boolean;
        primaryWatch: BotWatchRecord | null;
        menuItems: ActionMenuItem[];
        variant: BotHeaderIconVariant;
        sfSymbol: ActionMenuIcon['sfSymbol'];
        iconColor: string;
        tintColor?: string;
        accessibilityLabel: string;
    };

/**
 * Computes header action configuration for both native iOS `unstable_headerRightItems` (standalone
 * glass pill in a `1 + 2` layout) and the custom `BotSessionHeaderAction` on Web/Android/Mac.
 */
export function useBotSessionHeaderConfig(session: Session | null | undefined): BotSessionHeaderConfig | null {
    const { theme } = useUnistyles();
    const bots = useBotStore((s) => s.bots);
    const botOrder = useBotStore((s) => s.botOrder);
    const watchesBySessionId = useBotStore((s) => s.watchesBySessionId);
    const desktopPanelOpen = useBotStore((s) => s.desktopPanelOpen);
    const activePanelBotId = useBotStore((s) => s.activePanelBotId);
    const toggleBotPanel = useBotStore((s) => s.toggleBotPanel);

    const sessionId = session?.id ?? null;
    const isShared = Boolean(session?.accessLevel);
    const isPrivateKeyMissing = session ? session.botDataKey === null : false;
    const textLink = theme.colors.textLink;
    const headerTint = theme.colors.header.tint;
    const textSecondary = theme.colors.textSecondary;

    return React.useMemo<BotSessionHeaderConfig | null>(() => {
        if (!sessionId || isShared) {
            return null;
        }

        const homeBot = findBotByHomeSessionId(bots, sessionId);
        if (homeBot) {
            const isOpen = desktopPanelOpen && activePanelBotId === homeBot.id;
            return {
                kind: 'home',
                homeBot,
                isOpen,
                needsYou: homeBot.itemCounts?.needs_you ?? 0,
                tintColor: isOpen ? textLink : undefined,
                onToggle: () => toggleBotPanel(homeBot.id),
            };
        }

        const botList = botOrder.map((id) => bots[id]).filter((b): b is BotRecord => Boolean(b));
        if (botList.length === 0) {
            return null;
        }

        const primaryWatch = getPrimaryWatchForSession(watchesBySessionId, sessionId);
        const isPrivate = isPrivateKeyMissing;

        const menuItems: ActionMenuItem[] = [];
        const singleBot = botList.length === 1;
        if (!isPrivate) {
            for (const bot of botList) {
                const isCurrentManager = primaryWatch?.botId === bot.id && primaryWatch.mode === 'manage';
                const displayLabel = singleBot ? 'Bot' : bot.config.name;
                menuItems.push({
                    label: isCurrentManager ? `由 ${displayLabel} 托管` : `交给 ${displayLabel} 托管`,
                    selected: isCurrentManager,
                    icon: {
                        ionicon: 'heart-outline',
                        sfSymbol: 'heart',
                        render: (color, size) => <BotHeaderStatusIcon variant="managed" size={size} color={color} />,
                    },
                    onPress: () => {
                        if (isCurrentManager) return;
                        void attachSessionWatch(bot.id, sessionId, 'manage', { forceTransfer: true }).catch((err) => {
                            Modal.alert('托管失败', err instanceof Error ? err.message : String(err));
                        });
                    },
                });
                menuItems.push({
                    label: `让 ${displayLabel} 只读监听`,
                    icon: {
                        ionicon: 'eye-outline',
                        sfSymbol: 'eye',
                        render: (color, size) => <BotHeaderStatusIcon variant="observe" size={size} color={color} />,
                    },
                    onPress: () => {
                        void attachSessionWatch(bot.id, sessionId, 'observe').catch((err) => {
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
                    void detachSessionWatch(primaryWatch.botId, sessionId).catch((err) => {
                        Modal.alert('解除失败', err instanceof Error ? err.message : String(err));
                    });
                },
            });
        }

        menuItems.push({
            label: isPrivate ? '允许 Bot 查看' : '禁止 Bot 查看',
            startsSection: !primaryWatch,
            icon: isPrivate
                ? {
                    ionicon: 'eye-outline',
                    sfSymbol: 'eye',
                    render: (color, size) => <BotHeaderStatusIcon variant="idle" size={size} color={color} />,
                }
                : {
                    ionicon: 'eye-off-outline',
                    sfSymbol: 'eye.slash',
                    render: (color, size) => <BotHeaderStatusIcon variant="private" size={size} color={color} />,
                },
            destructive: !isPrivate,
            onPress: () => {
                void toggleSessionPrivate(sessionId, !isPrivate).catch((err) => {
                    Modal.alert('切换私密失败', err instanceof Error ? err.message : String(err));
                });
            },
        });

        const isPausedByHuman = primaryWatch?.mode === 'manage' && primaryWatch.manageState === 'paused_by_human';
        const isManaged = primaryWatch?.mode === 'manage' && !isPausedByHuman;
        const isObserved = primaryWatch?.mode === 'observe';

        const variant: BotHeaderIconVariant = isPrivate
            ? 'private'
            : isPausedByHuman
                ? 'paused'
                : isManaged
                    ? 'managed'
                    : isObserved
                        ? 'observe'
                        : 'idle';
        const sfSymbol: ActionMenuIcon['sfSymbol'] = isPrivate
            ? 'eye.slash'
            : isPausedByHuman
                ? 'hand.raised'
                : isObserved
                    ? 'eye'
                    : 'sparkles';
        const iconColor = isPrivate
            ? textSecondary
            : isPausedByHuman
                ? '#F59E0B'
                : primaryWatch
                    ? textLink
                    : headerTint;
        const tintColor = isPrivate
            ? textSecondary
            : isPausedByHuman
                ? '#F59E0B'
                : primaryWatch
                    ? textLink
                    : undefined;

        return {
            kind: 'regular',
            isPrivate,
            primaryWatch,
            menuItems,
            variant,
            sfSymbol,
            iconColor,
            tintColor,
            accessibilityLabel: isPrivate ? '私密会话' : primaryWatch ? 'Bot 托管设置' : '交给 Bot',
        };
    }, [
        sessionId,
        isShared,
        isPrivateKeyMissing,
        bots,
        botOrder,
        watchesBySessionId,
        desktopPanelOpen,
        activePanelBotId,
        toggleBotPanel,
        textLink,
        headerTint,
        textSecondary,
    ]);
}

/**
 * Top-right header action in SessionView for Web/Android/Mac Catalyst (on iOS, `SessionView` uses
 * native `unstable_headerRightItems` for a clean `1 + 2` split glass capsule layout).
 */
export const BotSessionHeaderAction = React.memo(({ session }: { session: Session }) => {
    const { theme } = useUnistyles();
    const [menuVisible, setMenuVisible] = React.useState(false);
    const config = useBotSessionHeaderConfig(session);

    if (!config) {
        return null;
    }

    if (config.kind === 'home') {
        return (
            <Pressable
                style={styles.headerIconBtn}
                hitSlop={10}
                onPress={config.onToggle}
                accessibilityRole="button"
                accessibilityLabel="打开 Bot 面板"
            >
                <Ionicons
                    name="options-outline"
                    size={22}
                    color={config.isOpen ? theme.colors.textLink : theme.colors.header.tint}
                />
                {config.needsYou > 0 && <View style={styles.headerNeedsYouDot} />}
            </Pressable>
        );
    }

    return (
        <>
            <NativeMenu
                items={config.menuItems}
                activation="press"
                onFallbackOpen={() => setMenuVisible(true)}
                style={styles.headerIconBtnRegular}
            >
                <View
                    style={styles.headerIconInner}
                    accessible
                    accessibilityRole="button"
                    accessibilityLabel={config.accessibilityLabel}
                >
                    <BotHeaderStatusIcon
                        variant={config.variant}
                        size={24}
                        color={config.iconColor}
                    />
                </View>
            </NativeMenu>
            <ActionMenuModal
                visible={menuVisible}
                items={config.menuItems}
                onClose={() => setMenuVisible(false)}
            />
        </>
    );
});
