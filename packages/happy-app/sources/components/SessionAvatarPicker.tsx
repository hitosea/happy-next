import * as React from 'react';
import { View, Pressable, Platform } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Item } from '@/components/Item';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { Modal } from '@/modal';
import { useSettingMutable } from '@/sync/storage';
import { updateBotSettings } from '@/sync/bots/botOps';
import type { BotRecord } from '@/sync/bots/botStore';
import {
    BOT_AVATAR_ICON_KEYS,
    BOT_AVATAR_IONICONS,
    DEFAULT_SESSION_AVATAR,
    resolveBotAvatarIconKey,
    resolveBotColorKeyFromHex,
    resolveSessionAvatar,
    SESSION_AVATAR_COLOR_KEYS,
    SESSION_AVATAR_COLORS,
    SESSION_AVATAR_ICONS,
    type BotAvatarIconKey,
    type SessionAvatarColor,
    type SessionAvatarIcon,
    type SessionAvatarPreset,
} from './SessionAvatar';
import { BotAvatar, BotMarkSvg, getBotAvatarTone, SessionAgentCircleIcon } from './bots/BotVisuals';

/**
 * Inline expandable session avatar picker mirroring `MachineAvatarPicker` 1:1.
 * - For regular sessions: persists `{ icon, color }` in cloud-synced `settings.sessionAvatars`.
 * - For Bot sessions: persists `{ avatarIcon, avatarColor }` in encrypted `BotConfigEnvelope`.
 * Pass an incrementing `expandSignal` to programmatically expand (e.g. when tapping the hero avatar).
 */
export const SessionAvatarPicker = React.memo(({
    sessionId,
    flavor,
    homeBot,
    showDivider = true,
    expandSignal = 0,
}: {
    sessionId: string;
    flavor?: string | null;
    homeBot?: BotRecord | null;
    showDivider?: boolean;
    expandSignal?: number;
}) => {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const [avatars, setAvatars] = useSettingMutable('sessionAvatars');
    const [expanded, setExpanded] = React.useState(false);
    const [savingBot, setSavingBot] = React.useState(false);

    React.useEffect(() => {
        if (expandSignal > 0) {
            setExpanded(true);
        }
    }, [expandSignal]);

    const rotation = useSharedValue(0);
    React.useEffect(() => {
        rotation.value = withTiming(expanded ? 90 : 0, { duration: 180 });
    }, [expanded, rotation]);
    const chevronStyle = useAnimatedStyle(() => ({ transform: [{ rotate: `${rotation.value}deg` }] }));

    const isBot = Boolean(homeBot);
    const sessionAvatar = resolveSessionAvatar(avatars, sessionId);

    // Bot active icon & color resolution
    const botIconKey = homeBot ? resolveBotAvatarIconKey(homeBot.config?.avatarIcon) : 'bot';
    const botTone = homeBot ? getBotAvatarTone(homeBot.id, homeBot.config?.avatarColor) : null;
    const botColorKey = homeBot ? resolveBotColorKeyFromHex(homeBot.config?.avatarColor ?? botTone?.bg) : null;
    const activeBotColorHex = botTone?.bg ?? SESSION_AVATAR_COLORS.blue;
    const hasCustomBotAvatar = Boolean(homeBot && (homeBot.config?.avatarIcon || homeBot.config?.avatarColor));

    const saveSessionAvatar = (next: SessionAvatarPreset | null) => {
        const { [sessionId]: _previous, ...rest } = avatars;
        setAvatars(next ? { ...rest, [sessionId]: next } : rest);
    };

    const saveBotAvatar = async (patch: { avatarIcon?: string; avatarColor?: string }) => {
        if (!homeBot || savingBot) return;
        setSavingBot(true);
        try {
            await updateBotSettings(homeBot.id, { configPatch: patch });
        } catch (err) {
            Modal.alert('保存图标失败', err instanceof Error ? err.message : String(err));
        } finally {
            setSavingBot(false);
        }
    };

    const pickSessionIcon = (icon: SessionAvatarIcon) => {
        saveSessionAvatar({ icon, color: sessionAvatar?.color ?? DEFAULT_SESSION_AVATAR.color });
    };
    const pickSessionColor = (color: SessionAvatarColor) => {
        saveSessionAvatar({ icon: sessionAvatar?.icon ?? DEFAULT_SESSION_AVATAR.icon, color });
    };

    const pickBotIcon = (icon: BotAvatarIconKey) => {
        void saveBotAvatar({
            avatarIcon: icon,
            avatarColor: homeBot?.config?.avatarColor ?? activeBotColorHex,
        });
    };
    const pickBotColor = (color: SessionAvatarColor) => {
        void saveBotAvatar({
            avatarIcon: botIconKey,
            avatarColor: SESSION_AVATAR_COLORS[color],
        });
    };
    const resetBotAvatar = () => {
        void saveBotAvatar({ avatarIcon: undefined, avatarColor: undefined });
    };

    const showReset = isBot ? hasCustomBotAvatar : Boolean(sessionAvatar);

    return (
        <View>
            <Item
                title={isBot ? 'Bot 图标' : '会话图标'}
                subtitle={isBot ? '自定义 Bot 在列表和对话中的图标与颜色' : '自定义此会话在列表和对话中的图标与颜色'}
                icon={
                    isBot && homeBot ? (
                        <BotAvatar bot={homeBot} size={29} hideStatusDot />
                    ) : (
                        <SessionAgentCircleIcon sessionId={sessionId} flavor={flavor} size={29} />
                    )
                }
                rightElement={
                    <Animated.View style={[styles.chevron, chevronStyle]}>
                        <Ionicons name="chevron-forward" size={CHEVRON_SIZE} color={theme.colors.groupped.chevron} />
                    </Animated.View>
                }
                showChevron={false}
                showDivider={expanded || showDivider}
                onPress={() => setExpanded((value) => !value)}
            />
            {expanded && (
                <View style={styles.presets}>
                    <Text style={styles.caption}>图标</Text>
                    <View style={styles.grid}>
                        {isBot ? (
                            BOT_AVATAR_ICON_KEYS.map((iconKey) => {
                                const selected = botIconKey === iconKey;
                                return (
                                    <Pressable
                                        key={iconKey}
                                        disabled={savingBot}
                                        accessibilityRole="button"
                                        accessibilityLabel={iconKey}
                                        accessibilityState={{ selected }}
                                        onPress={() => pickBotIcon(iconKey)}
                                        style={({ pressed }) => [
                                            styles.iconCell,
                                            selected && { backgroundColor: activeBotColorHex },
                                            pressed && !selected && styles.pressed,
                                        ]}
                                    >
                                        {iconKey === 'bot' ? (
                                            <BotMarkSvg
                                                size={22}
                                                color={selected ? '#FFFFFF' : theme.colors.textSecondary}
                                            />
                                        ) : (
                                            <Ionicons
                                                name={BOT_AVATAR_IONICONS[iconKey]}
                                                size={22}
                                                color={selected ? '#FFFFFF' : theme.colors.textSecondary}
                                            />
                                        )}
                                    </Pressable>
                                );
                            })
                        ) : (
                            (Object.keys(SESSION_AVATAR_ICONS) as SessionAvatarIcon[]).map((icon) => {
                                const selected = sessionAvatar?.icon === icon;
                                return (
                                    <Pressable
                                        key={icon}
                                        accessibilityRole="button"
                                        accessibilityLabel={icon}
                                        accessibilityState={{ selected }}
                                        onPress={() => pickSessionIcon(icon)}
                                        style={({ pressed }) => [
                                            styles.iconCell,
                                            selected && {
                                                backgroundColor: SESSION_AVATAR_COLORS[sessionAvatar.color],
                                            },
                                            pressed && !selected && styles.pressed,
                                        ]}
                                    >
                                        <Ionicons
                                            name={SESSION_AVATAR_ICONS[icon]}
                                            size={22}
                                            color={selected ? '#FFFFFF' : theme.colors.textSecondary}
                                        />
                                    </Pressable>
                                );
                            })
                        )}
                    </View>

                    <Text style={styles.caption}>颜色</Text>
                    <View style={styles.grid}>
                        {SESSION_AVATAR_COLOR_KEYS.map((color) => {
                            const selected = isBot ? botColorKey === color : sessionAvatar?.color === color;
                            return (
                                <Pressable
                                    key={color}
                                    disabled={isBot && savingBot}
                                    accessibilityRole="button"
                                    accessibilityLabel={color}
                                    accessibilityState={{ selected }}
                                    onPress={() => (isBot ? pickBotColor(color) : pickSessionColor(color))}
                                    style={({ pressed }) => [
                                        styles.colorCell,
                                        selected && styles.colorCellSelected,
                                        pressed && styles.pressed,
                                    ]}
                                >
                                    <View style={[styles.colorSwatch, { backgroundColor: SESSION_AVATAR_COLORS[color] }]}>
                                        {selected && <Ionicons name="checkmark" size={18} color="#FFFFFF" />}
                                    </View>
                                </Pressable>
                            );
                        })}
                    </View>

                    {showReset && (
                        <Pressable
                            onPress={() => (isBot ? resetBotAvatar() : saveSessionAvatar(null))}
                            disabled={isBot && savingBot}
                            hitSlop={8}
                            style={styles.reset}
                        >
                            <Text style={styles.resetText}>恢复默认</Text>
                        </Pressable>
                    )}
                </View>
            )}
            {expanded && showDivider && <View style={styles.divider} />}
        </View>
    );
});

const CHEVRON_SIZE = Platform.OS === 'ios' ? 17 : 24;

const stylesheet = StyleSheet.create((theme) => ({
    chevron: {
        marginLeft: 4,
    },
    presets: {
        paddingHorizontal: 16,
        paddingTop: 12,
        paddingBottom: 16,
        gap: 10,
    },
    caption: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    grid: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 10,
    },
    iconCell: {
        width: 44,
        height: 44,
        borderRadius: 12,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.colors.surfaceHighest,
    },
    colorCell: {
        width: 44,
        height: 44,
        borderRadius: 22,
        alignItems: 'center',
        justifyContent: 'center',
        borderWidth: 2,
        borderColor: 'transparent',
    },
    colorCellSelected: {
        borderColor: theme.colors.text,
    },
    colorSwatch: {
        width: 34,
        height: 34,
        borderRadius: 17,
        alignItems: 'center',
        justifyContent: 'center',
    },
    pressed: {
        opacity: 0.6,
    },
    // As `Item` draws it under a row with an icon: a hairline on iOS only, inset past the icon.
    divider: {
        height: Platform.select({ ios: StyleSheet.hairlineWidth, default: 0 }),
        marginLeft: Platform.select({ ios: 75, default: 0 }),
        backgroundColor: theme.colors.divider,
    },
    reset: {
        alignSelf: 'flex-start',
        paddingVertical: 4,
    },
    resetText: {
        fontSize: 15,
        color: theme.colors.textLink,
        ...Typography.default(),
    },
}));
