import React from 'react';
import { View } from 'react-native';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import Svg, { Circle, Line, Path, Rect } from 'react-native-svg';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { resolveSessionIcon } from '@/components/Avatar';
import {
    BOT_AVATAR_IONICONS,
    resolveBotAvatarIconKey,
    SESSION_AVATAR_COLORS,
    SESSION_AVATAR_ICONS,
    useSessionAvatar,
} from '@/components/SessionAvatar';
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
    if (customColor) {
        if (Object.hasOwn(SESSION_AVATAR_COLORS, customColor)) {
            const hex = SESSION_AVATAR_COLORS[customColor as keyof typeof SESSION_AVATAR_COLORS];
            return { bg: hex, fg: '#FFFFFF', soft: `${hex}24` };
        }
        if (customColor.startsWith('#')) {
            return { bg: customColor, fg: '#FFFFFF', soft: `${customColor}24` };
        }
    }
    return BOT_AVATAR_PALETTE[hashString(botId) % BOT_AVATAR_PALETTE.length];
}

/**
 * Crisp geometric SVG Bot glyph rendered inside `BotAvatar` (no system emoji).
 */
export const BotMarkSvg = React.memo(({ size, color }: { size: number; color: string }) => (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        {/* Top antenna */}
        <Line x1="12" y1="3.5" x2="12" y2="6.5" stroke={color} strokeWidth={1.9} strokeLinecap="round" />
        <Circle cx="12" cy="2.8" r="1.35" fill={color} />
        {/* Side ear tabs */}
        <Path d="M3.2 11.2v3.6M20.8 11.2v3.6" stroke={color} strokeWidth={1.9} strokeLinecap="round" />
        {/* Rounded head frame */}
        <Rect x="5" y="6.8" width="14" height="12.2" rx="4.2" stroke={color} strokeWidth={1.9} />
        {/* Friendly glowing eyes */}
        <Circle cx="9.6" cy="12.6" r="1.45" fill={color} />
        <Circle cx="14.4" cy="12.6" r="1.45" fill={color} />
        {/* Subtle visor smile */}
        <Path d="M9.8 16.1c.65.5 1.35.75 2.2.75s1.55-.25 2.2-.75" stroke={color} strokeWidth={1.6} strokeLinecap="round" />
    </Svg>
));

export type BotHeaderIconVariant = 'idle' | 'managed' | 'paused' | 'observe' | 'private';

/**
 * Unified custom SVG Bot icon family (Scheme A) for the session header action:
 * - `idle`: clean outlined Bot head
 * - `managed`: solid filled Bot head with true transparent eye cutouts (`fillRule="evenodd"`)
 * - `paused`: outlined Bot head with bottom-right mini pause bars (`||`)
 * - `observe`: outlined Bot head with centered visor eye
 * - `private`: split outlined Bot head crossed by a crisp diagonal slash (true transparency on glass)
 */
export const BotHeaderStatusIcon = React.memo(({
    variant,
    size = 24,
    color,
}: {
    variant: BotHeaderIconVariant;
    size?: number;
    color: string;
}) => {
    if (variant === 'managed') {
        // Outer rounded rect (x=4.6, y=6.5, w=14.8, h=12.8, rx=4.4) + two circular eye cutouts via evenodd
        const filledHeadPath =
            'M 9 6.5 H 15 A 4.4 4.4 0 0 1 19.4 10.9 V 14.9 A 4.4 4.4 0 0 1 15 19.3 H 9 A 4.4 4.4 0 0 1 4.6 14.9 V 10.9 A 4.4 4.4 0 0 1 9 6.5 Z ' +
            'M 7.95 12.6 A 1.55 1.55 0 1 0 11.05 12.6 A 1.55 1.55 0 1 0 7.95 12.6 Z ' +
            'M 12.95 12.6 A 1.55 1.55 0 1 0 16.05 12.6 A 1.55 1.55 0 1 0 12.95 12.6 Z';
        return (
            <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
                <Line x1="12" y1="3.4" x2="12" y2="6.6" stroke={color} strokeWidth={1.9} strokeLinecap="round" />
                <Circle cx="12" cy="2.8" r="1.4" fill={color} />
                <Path d="M3.1 11.4v3.2M20.9 11.4v3.2" stroke={color} strokeWidth={1.9} strokeLinecap="round" />
                <Path d={filledHeadPath} fill={color} fillRule="evenodd" />
            </Svg>
        );
    }

    if (variant === 'paused') {
        return (
            <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
                <Line x1="12" y1="3.4" x2="12" y2="6.6" stroke={color} strokeWidth={1.8} strokeLinecap="round" />
                <Circle cx="12" cy="2.8" r="1.3" fill={color} />
                <Path d="M3.1 11.4v3.2" stroke={color} strokeWidth={1.8} strokeLinecap="round" />
                <Path
                    d="M12.5 19H9.2A4.2 4.2 0 0 1 5 14.8V11a4.2 4.2 0 0 1 4.2-4.2h5.6A4.2 4.2 0 0 1 19 11v1.4"
                    stroke={color}
                    strokeWidth={1.8}
                    strokeLinecap="round"
                />
                <Circle cx="9.6" cy="12.6" r="1.35" fill={color} />
                <Circle cx="14.2" cy="12.6" r="1.35" fill={color} />
                <Line x1="16.4" y1="15.2" x2="16.4" y2="20.4" stroke={color} strokeWidth={2.2} strokeLinecap="round" />
                <Line x1="19.8" y1="15.2" x2="19.8" y2="20.4" stroke={color} strokeWidth={2.2} strokeLinecap="round" />
            </Svg>
        );
    }

    if (variant === 'observe') {
        return (
            <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
                <Line x1="12" y1="3.4" x2="12" y2="6.6" stroke={color} strokeWidth={1.8} strokeLinecap="round" />
                <Circle cx="12" cy="2.8" r="1.3" fill={color} />
                <Path d="M3.1 11.4v3.2M20.9 11.4v3.2" stroke={color} strokeWidth={1.8} strokeLinecap="round" />
                <Rect x="5" y="6.8" width="14" height="12.2" rx="4.2" stroke={color} strokeWidth={1.8} />
                <Path
                    d="M7.8 13c1.1-1.9 2.5-2.8 4.2-2.8s3.1.9 4.2 2.8c-1.1 1.9-2.5 2.8-4.2 2.8s-3.1-.9-4.2-2.8z"
                    stroke={color}
                    strokeWidth={1.5}
                    strokeLinejoin="round"
                />
                <Circle cx="12" cy="13" r="1.25" fill={color} />
            </Svg>
        );
    }

    if (variant === 'private') {
        // Split Bot head outline cleanly along diagonal slash so background glass stays truly transparent
        return (
            <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
                <Line x1="12" y1="3.4" x2="12" y2="6.6" stroke={color} strokeWidth={1.8} strokeLinecap="round" />
                <Circle cx="12" cy="2.8" r="1.3" fill={color} />
                <Path d="M3.1 11.4v3.2M20.9 11.4v3.2" stroke={color} strokeWidth={1.8} strokeLinecap="round" />
                {/* Upper-right arc above the diagonal slash */}
                <Path
                    d="M9.6 6.8h5.2A4.2 4.2 0 0 1 19 11v4.4"
                    stroke={color}
                    strokeWidth={1.8}
                    strokeLinecap="round"
                />
                {/* Lower-left arc below the diagonal slash */}
                <Path
                    d="M5 10.6v4.2A4.2 4.2 0 0 0 9.2 19h5.6"
                    stroke={color}
                    strokeWidth={1.8}
                    strokeLinecap="round"
                />
                <Circle cx="14.4" cy="12.2" r="1.3" fill={color} />
                <Circle cx="9.6" cy="13.4" r="1.3" fill={color} />
                <Line x1="4" y1="4.8" x2="20" y2="20.8" stroke={color} strokeWidth={1.9} strokeLinecap="round" />
            </Svg>
        );
    }

    return (
        <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
            <Line x1="12" y1="3.4" x2="12" y2="6.6" stroke={color} strokeWidth={1.8} strokeLinecap="round" />
            <Circle cx="12" cy="2.8" r="1.3" fill={color} />
            <Path d="M3.1 11.4v3.2M20.9 11.4v3.2" stroke={color} strokeWidth={1.8} strokeLinecap="round" />
            <Rect x="5" y="6.8" width="14" height="12.2" rx="4.2" stroke={color} strokeWidth={1.8} />
            <Circle cx="9.6" cy="12.6" r="1.4" fill={color} />
            <Circle cx="14.4" cy="12.6" r="1.4" fill={color} />
            <Path d="M9.8 16c.65.45 1.35.7 2.2.7s1.55-.25 2.2-.7" stroke={color} strokeWidth={1.5} strokeLinecap="round" />
        </Svg>
    );
});

/**
 * Account-level Bot avatar: rounded square (`borderRadius ≈ 28%` of size) by default,
 * or circular (`shape="circle"`) in circular header avatar slots, with custom geometric SVG mark.
 */
export const BotAvatar = React.memo(({
    bot,
    size = 34,
    hasNeedsYou = false,
    shape = 'rounded',
    hideStatusDot = false,
}: {
    bot: Pick<BotRecord, 'id' | 'slug' | 'status' | 'config'>;
    size?: number;
    hasNeedsYou?: boolean;
    shape?: 'rounded' | 'circle';
    hideStatusDot?: boolean;
}) => {
    const { theme } = useUnistyles();
    const tone = getBotAvatarTone(bot.id, bot.config?.avatarColor);
    const radius = shape === 'circle' ? size / 2 : Math.round(size * 0.28);
    const isPaused = bot.status === 'paused';
    const iconKey = resolveBotAvatarIconKey(bot.config?.avatarIcon);
    const glyphSize = Math.round(size * (iconKey === 'bot' ? 0.6 : 0.56));
    const glyphColor = isPaused ? theme.colors.textSecondary : tone.fg;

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
                {iconKey === 'bot' ? (
                    <BotMarkSvg size={glyphSize} color={glyphColor} />
                ) : (
                    <Ionicons name={BOT_AVATAR_IONICONS[iconKey]} size={glyphSize} color={glyphColor} />
                )}
            </View>
            {!hideStatusDot && (hasNeedsYou || bot.status === 'active') && (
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
 * Regular session circular avatar:
 * - When the user picked a custom preset in `settings.sessionAvatars`, renders a solid-color circle
 *   with a crisp white vector icon.
 * - Otherwise renders the unified default brand-tinted circle with the session's Agent logo.
 * Preserves optional bottom-right `sessionIcon` badge (DooTask / GitHub / image URL / emoji).
 */
export const SessionAgentCircleIcon = React.memo(({
    sessionId,
    flavor,
    size = 34,
    connected = true,
    sessionIcon,
    statusDotColor,
    showStatusDot = false,
}: {
    sessionId?: string | null;
    flavor?: string | null;
    size?: number;
    connected?: boolean;
    sessionIcon?: string | null;
    statusDotColor?: string;
    showStatusDot?: boolean;
}) => {
    const { theme } = useUnistyles();
    const customAvatar = useSessionAvatar(sessionId);
    const effectiveFlavor = (flavor || 'claude').toLowerCase();
    const iconSource = FLAVOR_ICONS[effectiveFlavor] ?? FLAVOR_ICONS.claude;
    const tone = FLAVOR_CIRCLE_BG[effectiveFlavor] ?? FLAVOR_CIRCLE_BG.claude;
    const circleBg = customAvatar
        ? SESSION_AVATAR_COLORS[customAvatar.color]
        : (theme.dark ? tone.dark : tone.light);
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
                {customAvatar ? (
                    <Ionicons
                        name={SESSION_AVATAR_ICONS[customAvatar.icon]}
                        size={iconSize}
                        color="#FFFFFF"
                    />
                ) : (
                    <Image
                        source={iconSource}
                        style={{ width: iconSize, height: iconSize }}
                        contentFit="contain"
                        tintColor={shouldTint ? theme.colors.text : undefined}
                    />
                )}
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
 * Lightweight right-hand badge indicating active Bot management, soft takeover, or observation.
 * Unattached / private sessions intentionally show no lock badge in the list to keep rows clean.
 */
export const SessionBotBadge = React.memo(({
    watch,
    botName,
    compact = false,
}: {
    watch: Pick<BotWatchRecord, 'mode' | 'manageState'> | { mode: string; manageState: string } | null;
    botName?: string | null;
    isPrivate?: boolean;
    compact?: boolean;
}) => {
    const { theme } = useUnistyles();

    if (!watch) {
        return null;
    }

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

    const label = isPausedByHuman ? '已接管' : 'Bot';
    const iconVariant: BotHeaderIconVariant = isPausedByHuman
        ? 'paused'
        : isManaged
            ? 'managed'
            : 'observe';

    return (
        <View style={[badgeStyles.pill, compact && badgeStyles.pillCompact, { backgroundColor: bg }]}>
            <BotHeaderStatusIcon variant={iconVariant} size={compact ? 11 : 12.5} color={fg} />
            <Text style={[badgeStyles.text, compact && badgeStyles.textCompact, { color: fg }]} numberOfLines={1}>
                {label}
            </Text>
        </View>
    );
});
