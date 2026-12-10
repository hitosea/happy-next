import { Ionicons } from '@expo/vector-icons';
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

/**
 * 12 vector icon keys for Bots: `'bot'` renders our custom geometric `BotMarkSvg`;
 * the remaining 11 map to crisp Ionicons glyphs.
 */
export const BOT_AVATAR_IONICONS = {
    search: 'search-outline',
    shield: 'shield-checkmark-outline',
    pulse: 'pulse-outline',
    rocket: 'rocket-outline',
    bolt: 'flash-outline',
    code: 'code-slash-outline',
    terminal: 'terminal-outline',
    book: 'book-outline',
    globe: 'globe-outline',
    layers: 'layers-outline',
    star: 'star-outline',
} as const satisfies Record<string, React.ComponentProps<typeof Ionicons>['name']>;

export type BotAvatarIconKey = 'bot' | keyof typeof BOT_AVATAR_IONICONS;

export const BOT_AVATAR_ICON_KEYS: readonly BotAvatarIconKey[] = [
    'bot',
    'search',
    'shield',
    'pulse',
    'rocket',
    'bolt',
    'code',
    'terminal',
    'book',
    'globe',
    'layers',
    'star',
];

export const SESSION_AVATAR_COLOR_KEYS = Object.keys(SESSION_AVATAR_COLORS) as SessionAvatarColor[];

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

export function resolveBotAvatarIconKey(raw: string | undefined): BotAvatarIconKey {
    if (raw === 'bot') return 'bot';
    if (raw && Object.hasOwn(BOT_AVATAR_IONICONS, raw)) {
        return raw as BotAvatarIconKey;
    }
    return 'bot';
}

export function resolveBotColorKeyFromHex(color: string | undefined): SessionAvatarColor | null {
    if (!color) return null;
    if (Object.hasOwn(SESSION_AVATAR_COLORS, color)) {
        return color as SessionAvatarColor;
    }
    const normalized = color.trim().toUpperCase();
    for (const key of SESSION_AVATAR_COLOR_KEYS) {
        if (SESSION_AVATAR_COLORS[key].toUpperCase() === normalized) {
            return key;
        }
    }
    return null;
}

/**
 * Picks a random `{ avatarIcon, avatarColor }` for a newly created Bot,
 * preferring icons & colors not yet used by existing Bots so multiple Bots look distinct.
 */
export function pickRandomBotAvatar(
    existingBots: ReadonlyArray<{ config?: { avatarIcon?: string; avatarColor?: string } }> = [],
): { avatarIcon: BotAvatarIconKey; avatarColor: string } {
    const usedIcons = new Set(existingBots.map((b) => b.config?.avatarIcon).filter(Boolean));
    const usedColors = new Set(
        existingBots
            .map((b) => b.config?.avatarColor?.trim().toUpperCase())
            .filter(Boolean),
    );

    const iconPool = BOT_AVATAR_ICON_KEYS.filter((k) => !usedIcons.has(k));
    const finalIconPool = iconPool.length > 0 ? iconPool : BOT_AVATAR_ICON_KEYS;
    const avatarIcon = finalIconPool[Math.floor(Math.random() * finalIconPool.length)] ?? 'bot';

    const colorPool = SESSION_AVATAR_COLOR_KEYS.filter(
        (k) => !usedColors.has(SESSION_AVATAR_COLORS[k].toUpperCase()),
    );
    const finalColorPool = colorPool.length > 0 ? colorPool : SESSION_AVATAR_COLOR_KEYS;
    const colorKey = finalColorPool[Math.floor(Math.random() * finalColorPool.length)] ?? 'blue';

    return {
        avatarIcon,
        avatarColor: SESSION_AVATAR_COLORS[colorKey],
    };
}
