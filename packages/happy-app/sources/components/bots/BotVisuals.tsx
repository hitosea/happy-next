import React from 'react';
import { View } from 'react-native';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { resolveSessionIcon } from '@/components/Avatar';
import type { BotRecord, BotWatchRecord } from '@/sync/bots/botStore';

const FLAVOR_ICONS: Record<string, any> = {
    claude: require('@/assets/images/icon-claude.png'),
    codex: require('@/assets/images/icon-gpt.png'),
    gemini: require('@/assets/images/icon-gemini.png'),
    antigravity: require('@/assets/images/icon-antigravity.png'),
    deepseek: require('@/assets/images/icon-deepseek.png'),
    qoder: require('@/assets/images/icon-qoder.png'),
    qodercn: require('@/assets/images/icon-qoder.png'),
};

const BOT_AVATAR_PALETTE = [
    { bg: '#2563EB', fg: '#FFFFFF', soft: 'rgba(37, 99, 235, 0.14)' },
    { bg: '#7C3AED', fg: '#FFFFFF', soft: 'rgba(124, 58, 237, 0.14)' },
    { bg: '#0891B2', fg: '#FFFFFF', soft: 'rgba(8, 145, 178, 0.14)' },
    { bg: '#059669', fg: '#FFFFFF', soft: 'rgba(5, 150, 105, 0.14)' },
    { bg: '#D97706', fg: '#FFFFFF', soft: 'rgba(217, 119, 6, 0.14)' },
    { bg: '#DB2777', fg: '#FFFFFF', soft: 'rgba(219, 39, 119, 0.14)' },
] as const;

function hashString(input: string): number {
    let hash = 0;
    for (let i = 0; i < input.length; i++) {
        hash = ((hash << 5) - hash + input.charCodeAt(i)) | 0;
    }
    return Math.abs(hash);
}

export function getBotAvatarTone(botId: string, customColor?: string) {
    if (customColor && customColor.startsWith('#')) {
        return { bg: customColor, fg: '#FFFFFF', soft: `${customColor}24` };
    }
    return BOT_AVATAR_PALETTE[hashString(botId) % BOT_AVATAR_PALETTE.length];
}

/**
 * Account-level Bot avatar: rounded square (`borderRadius ≈ 28%` of size),
 * 34px in normal mode / 24px in compact mode — visually distinct from circular regular sessions.
 */
export const BotAvatar = React.memo(({
    bot,
    size = 34,
    hasNeedsYou = false,
}: {
    bot: Pick<BotRecord, 'id' | 'slug' | 'status' | 'config'>;
    size?: number;
    hasNeedsYou?: boolean;
}) => {
    const { theme } = useUnistyles();
    const tone = getBotAvatarTone(bot.id, bot.config?.avatarColor);
    const radius = Math.round(size * 0.28);
    const emoji = bot.config?.avatarEmoji?.trim();
    const initial = (bot.config?.name || bot.slug || 'B').trim().slice(0, 1).toUpperCase();
    const isPaused = bot.status === 'paused';

    const dotSize = size >= 30 ? 9 : 7;

    return (
        <View style={{ width: size, height: size, position: 'relative' }}>
            <View
                style={{
                    width: size,
                    height: size,
                    borderRadius: radius,
                    backgroundColor: isPaused ? theme.colors.surfaceHighest : tone.bg,
                    alignItems: 'center',
                    justifyContent: 'center',
                    opacity: isPaused ? 0.72 : 1,
                }}
            >
                {emoji ? (
                    <Text style={{ fontSize: Math.round(size * 0.5) }}>{emoji}</Text>
                ) : (
                    <Text
                        style={{
                            color: isPaused ? theme.colors.textSecondary : tone.fg,
                            fontSize: Math.round(size * 0.44),
                            ...Typography.default('semiBold'),
                        }}
                    >
                        {initial}
                    </Text>
                )}
            </View>
            {(hasNeedsYou || bot.status === 'active') && (
                <View
                    style={{
                        position: 'absolute',
                        right: -1,
                        bottom: -1,
                        width: dotSize,
                        height: dotSize,
                        borderRadius: dotSize / 2,
                        backgroundColor: hasNeedsYou ? '#F59E0B' : '#22C55E',
                        borderWidth: 1.5,
                        borderColor: theme.colors.surface,
                    }}
                />
            )}
        </View>
    );
});

const FLAVOR_CIRCLE_BG: Record<string, { light: string; dark: string }> = {
    claude: { light: '#F6E6DC', dark: 'rgba(217, 119, 87, 0.24)' },
    codex: { light: '#E5F2EC', dark: 'rgba(16, 163, 127, 0.24)' },
    gpt: { light: '#E5F2EC', dark: 'rgba(16, 163, 127, 0.24)' },
    openai: { light: '#E5F2EC', dark: 'rgba(16, 163, 127, 0.24)' },
    gemini: { light: '#E6F0FE', dark: 'rgba(66, 133, 244, 0.24)' },
    antigravity: { light: '#EAEDF5', dark: 'rgba(148, 163, 184, 0.22)' },
    deepseek: { light: '#E5EEFF', dark: 'rgba(77, 107, 254, 0.24)' },
    qoder: { light: '#E3F5EE', dark: 'rgba(16, 185, 129, 0.24)' },
    qodercn: { light: '#E3F5EE', dark: 'rgba(16, 185, 129, 0.24)' },
};

/**
 * Regular session row avatar in normal mode: borderless brand-tinted circle with clean Agent logo
 * and optional bottom-right `sessionIcon` badge (DooTask / GitHub / image URL / emoji).
 */
export const SessionAgentCircleIcon = React.memo(({
    flavor,
    size = 34,
    connected = true,
    sessionIcon,
    statusDotColor,
    showStatusDot = false,
}: {
    flavor?: string | null;
    size?: number;
    connected?: boolean;
    sessionIcon?: string | null;
    statusDotColor?: string;
    showStatusDot?: boolean;
}) => {
    const { theme } = useUnistyles();
    const effectiveFlavor = (flavor || 'claude').toLowerCase();
    const iconSource = FLAVOR_ICONS[effectiveFlavor] ?? FLAVOR_ICONS.claude;
    const tone = FLAVOR_CIRCLE_BG[effectiveFlavor] ?? FLAVOR_CIRCLE_BG.claude;
    const circleBg = theme.dark ? tone.dark : tone.light;
    const iconSize = Math.round(size * 0.56);
    const dotSize = size >= 38 ? 10 : 9;
    const badgeSize = Math.round(size * 0.42);
    // Only monochrome vendor marks (`codex`, `qoder`) should be tinted; keep `antigravity`, `claude`,
    // `gemini`, and `deepseek` in their original full-color artwork (matching Avatar.tsx).
    const shouldTint = effectiveFlavor === 'codex' || effectiveFlavor === 'qoder' || effectiveFlavor === 'qodercn';
    const resolvedSessionIcon = sessionIcon ? resolveSessionIcon(sessionIcon) : null;

    return (
        <View style={{ width: size, height: size, position: 'relative' }}>
            <View
                style={{
                    width: size,
                    height: size,
                    borderRadius: size / 2,
                    backgroundColor: circleBg,
                    alignItems: 'center',
                    justifyContent: 'center',
                    opacity: connected ? 1 : 0.48,
                }}
            >
                <Image
                    source={iconSource}
                    style={{ width: iconSize, height: iconSize }}
                    contentFit="contain"
                    tintColor={shouldTint ? theme.colors.text : undefined}
                />
            </View>
            {resolvedSessionIcon && (
                <View
                    style={{
                        position: 'absolute',
                        right: -2,
                        bottom: -2,
                        width: badgeSize,
                        height: badgeSize,
                        borderRadius: badgeSize / 2,
                        backgroundColor: theme.colors.surface,
                        alignItems: 'center',
                        justifyContent: 'center',
                        overflow: 'hidden',
                        shadowColor: theme.colors.shadow.color,
                        shadowOffset: { width: 0, height: 1 },
                        shadowOpacity: 0.16,
                        shadowRadius: 2,
                        elevation: 2,
                    }}
                >
                    {resolvedSessionIcon.type === 'image' ? (
                        <Image
                            source={resolvedSessionIcon.source}
                            style={{ width: badgeSize - 3, height: badgeSize - 3, borderRadius: badgeSize / 2 }}
                            contentFit="cover"
                        />
                    ) : (
                        <Text style={{ fontSize: Math.round(badgeSize * 0.56) }}>{resolvedSessionIcon.value}</Text>
                    )}
                </View>
            )}
            {!resolvedSessionIcon && showStatusDot && statusDotColor && (
                <View
                    style={{
                        position: 'absolute',
                        right: -1,
                        bottom: -1,
                        width: dotSize,
                        height: dotSize,
                        borderRadius: dotSize / 2,
                        backgroundColor: statusDotColor,
                        borderWidth: 1.5,
                        borderColor: theme.colors.surface,
                    }}
                />
            )}
        </View>
    );
});

const badgeStyles = StyleSheet.create((theme) => ({
    pill: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 3,
        paddingHorizontal: 6,
        height: 18,
        borderRadius: 9,
    },
    pillCompact: {
        paddingHorizontal: 5,
        height: 16,
        borderRadius: 8,
    },
    text: {
        fontSize: 10.5,
        lineHeight: 13,
        ...Typography.default('medium'),
    },
    textCompact: {
        fontSize: 10,
        lineHeight: 12,
    },
}));

/**
 * Lightweight right-hand badge indicating Bot management, soft takeover, observation, or cryptographic privacy.
 */
export const SessionBotBadge = React.memo(({
    watch,
    botName,
    isPrivate,
    compact = false,
}: {
    watch: Pick<BotWatchRecord, 'mode' | 'manageState'> | { mode: string; manageState: string } | null;
    botName?: string | null;
    isPrivate?: boolean;
    compact?: boolean;
}) => {
    const { theme } = useUnistyles();

    if (watch) {
        const isManaged = watch.mode === 'manage';
        const isPausedByHuman = isManaged && watch.manageState === 'paused_by_human';

        const bg = isPausedByHuman
            ? (theme.dark ? 'rgba(245, 158, 11, 0.18)' : 'rgba(245, 158, 11, 0.12)')
            : isManaged
                ? (theme.dark ? 'rgba(59, 130, 246, 0.22)' : 'rgba(37, 99, 235, 0.10)')
                : (theme.dark ? 'rgba(148, 163, 184, 0.16)' : 'rgba(100, 116, 139, 0.10)');

        const fg = isPausedByHuman
            ? (theme.dark ? '#FBBF24' : '#B45309')
            : isManaged
                ? (theme.dark ? '#93C5FD' : '#1D4ED8')
                : theme.colors.textSecondary;

        const label = isPausedByHuman
            ? '已接管'
            : (botName || 'Bot');

        const iconName: keyof typeof Ionicons.glyphMap = isPausedByHuman
            ? 'hand-left-outline'
            : isManaged
                ? 'sparkles'
                : 'eye-outline';

        return (
            <View style={[badgeStyles.pill, compact && badgeStyles.pillCompact, { backgroundColor: bg }]}>
                <Ionicons name={iconName} size={compact ? 9.5 : 10.5} color={fg} />
                <Text style={[badgeStyles.text, compact && badgeStyles.textCompact, { color: fg }]} numberOfLines={1}>
                    {label}
                </Text>
            </View>
        );
    }

    if (isPrivate) {
        return (
            <View
                style={[
                    badgeStyles.pill,
                    compact && badgeStyles.pillCompact,
                    { backgroundColor: theme.dark ? 'rgba(148,163,184,0.14)' : 'rgba(100,116,139,0.09)' },
                ]}
            >
                <Ionicons name="lock-closed-outline" size={compact ? 9 : 10} color={theme.colors.textSecondary} />
                {!compact && (
                    <Text style={[badgeStyles.text, { color: theme.colors.textSecondary }]}>私密</Text>
                )}
            </View>
        );
    }

    return null;
});
