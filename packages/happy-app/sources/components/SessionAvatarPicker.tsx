import * as React from 'react';
import { View, Pressable, Platform } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Item } from '@/components/Item';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { useSettingMutable } from '@/sync/storage';
import { t } from '@/text';
import {
    DEFAULT_SESSION_AVATAR,
    resolveSessionAvatar,
    SESSION_AVATAR_COLOR_KEYS,
    SESSION_AVATAR_COLORS,
    SESSION_AVATAR_ICONS,
    SessionAgentCircleIcon,
    type SessionAvatarColor,
    type SessionAvatarIcon,
    type SessionAvatarPreset,
} from './SessionAvatar';

/**
 * Inline expandable session avatar picker mirroring `MachineAvatarPicker` 1:1.
 * Persists `{ icon, color }` in cloud-synced `settings.sessionAvatars`.
 * Pass an incrementing `expandSignal` to programmatically expand (e.g. when tapping the hero avatar).
 */
export const SessionAvatarPicker = React.memo(({
    sessionId,
    flavor,
    showDivider = true,
    expandSignal = 0,
}: {
    sessionId: string;
    flavor?: string | null;
    showDivider?: boolean;
    expandSignal?: number;
}) => {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const [avatars, setAvatars] = useSettingMutable('sessionAvatars');
    const [expanded, setExpanded] = React.useState(false);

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

    const sessionAvatar = resolveSessionAvatar(avatars, sessionId);

    const saveSessionAvatar = (next: SessionAvatarPreset | null) => {
        const { [sessionId]: _previous, ...rest } = avatars;
        setAvatars(next ? { ...rest, [sessionId]: next } : rest);
    };

    const pickSessionIcon = (icon: SessionAvatarIcon) => {
        saveSessionAvatar({ icon, color: sessionAvatar?.color ?? DEFAULT_SESSION_AVATAR.color });
    };
    const pickSessionColor = (color: SessionAvatarColor) => {
        saveSessionAvatar({ icon: sessionAvatar?.icon ?? DEFAULT_SESSION_AVATAR.icon, color });
    };

    const showReset = Boolean(sessionAvatar);

    return (
        <View>
            <Item
                title={t('sessionInfo.avatar')}
                subtitle={t('sessionInfo.avatarDescription')}
                icon={
                    <SessionAgentCircleIcon
                        sessionId={sessionId}
                        flavor={flavor}
                        size={29}
                        connected
                        showStatusDot={false}
                    />
                }
                rightElement={
                    <Animated.View style={[styles.chevron, chevronStyle]}>
                        <Ionicons name="chevron-forward" size={CHEVRON_SIZE} color={theme.colors.groupped.chevron} />
                    </Animated.View>
                }
                showChevron={false}
                onPress={() => setExpanded((v) => !v)}
                showDivider={!expanded && showDivider}
            />
            {expanded && (
                <View style={styles.presets}>
                    <Text style={styles.caption}>{t('sessionInfo.avatarIcon')}</Text>
                    <View style={styles.grid}>
                        {(Object.keys(SESSION_AVATAR_ICONS) as SessionAvatarIcon[]).map((icon) => {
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
                        })}
                    </View>

                    <Text style={styles.caption}>{t('sessionInfo.avatarColor')}</Text>
                    <View style={styles.grid}>
                        {SESSION_AVATAR_COLOR_KEYS.map((color) => {
                            const selected = sessionAvatar?.color === color;
                            return (
                                <Pressable
                                    key={color}
                                    accessibilityRole="button"
                                    accessibilityLabel={color}
                                    accessibilityState={{ selected }}
                                    onPress={() => pickSessionColor(color)}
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
                            onPress={() => saveSessionAvatar(null)}
                            hitSlop={8}
                            style={styles.reset}
                        >
                            <Text style={styles.resetText}>{t('sessionInfo.avatarReset')}</Text>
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
