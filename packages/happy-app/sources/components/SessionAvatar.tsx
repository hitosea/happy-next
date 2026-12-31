import React from 'react';
import { View } from 'react-native';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { resolveSessionIcon } from '@/components/Avatar';
import { useSetting } from '@/sync/storage';
import { MACHINE_AVATAR_COLORS, type MachineAvatarColor } from './MachineAvatar';

/**
 * Shared 8-color Apple system palette (matching `MACHINE_AVATAR_COLORS` across the app).
 */
export const SESSION_AVATAR_COLORS = MACHINE_AVATAR_COLORS;
export type SessionAvatarColor = MachineAvatarColor;

/**
 * 12 crisp vector icons for regular sessions (white glyph on circular solid color).
 */
export const SESSION_AVATAR_ICONS = {
    code: 'code-slash-outline',
    terminal: 'terminal-outline',
    bug: 'bug-outline',
    branch: 'git-branch-outline',
    rocket: 'rocket-outline',
    doc: 'document-text-outline',
    bulb: 'bulb-outline',
    server: 'server-outline',
    layers: 'layers-outline',
    wrench: 'construct-outline',
    globe: 'globe-outline',
    star: 'star-outline',
} as const satisfies Record<string, React.ComponentProps<typeof Ionicons>['name']>;

export type SessionAvatarIcon = keyof typeof SESSION_AVATAR_ICONS;
export type SessionAvatarPreset = { icon: SessionAvatarIcon; color: SessionAvatarColor };
export const DEFAULT_SESSION_AVATAR: SessionAvatarPreset = { icon: 'code', color: 'blue' };
export const SESSION_AVATAR_COLOR_KEYS = Object.keys(SESSION_AVATAR_COLORS) as SessionAvatarColor[];

const FLAVOR_ICONS: Record<string, any> = {
    claude: require('@/assets/images/icon-claude.png'),
    codex: require('@/assets/images/icon-gpt.png'),
    gemini: require('@/assets/images/icon-gemini.png'),
    antigravity: require('@/assets/images/icon-antigravity.png'),
    deepseek: require('@/assets/images/icon-deepseek.png'),
    qoder: require('@/assets/images/icon-qoder.png'),
    qodercn: require('@/assets/images/icon-qoder.png'),
};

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

export function resolveSessionAvatar(
    avatars: Record<string, { icon: string; color: string }> | undefined,
    sessionId: string | null | undefined,
): SessionAvatarPreset | null {
    const stored = sessionId && avatars ? avatars[sessionId] : undefined;
    if (
        !stored
        || !Object.hasOwn(SESSION_AVATAR_ICONS, stored.icon)
        || !Object.hasOwn(SESSION_AVATAR_COLORS, stored.color)
    ) {
        return null;
    }
    return stored as SessionAvatarPreset;
}

export function useSessionAvatar(sessionId: string | null | undefined): SessionAvatarPreset | null {
    const avatars = useSetting('sessionAvatars');
    return resolveSessionAvatar(avatars, sessionId);
}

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

    const needsRelative = Boolean(resolvedSessionIcon || (showStatusDot && statusDotColor));
    return (
        <View
            {...(needsRelative ? ({ dataSet: { srRel: 'true' } } as any) : ({ dataSet: { srStatic: 'true' } } as any))}
            style={{ width: size, height: size, position: needsRelative ? 'relative' : undefined }}
        >
            <View
                {...({ dataSet: { srStatic: 'true', srAvatar: 'true' } } as any)}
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
                    {...({ dataSet: { srAbs: 'true' } } as any)}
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
                    {...({ dataSet: { srAbs: 'true' } } as any)}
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
