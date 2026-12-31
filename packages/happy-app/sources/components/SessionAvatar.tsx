import React from 'react';
import { Platform, View } from 'react-native';
import { Asset } from 'expo-asset';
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

const DISCONNECTED_ALPHA = 0.48;
const WEB_BAKED_ICON_MAX_PX = 96;

/**
 * Multiplies the alpha of a `#RRGGBB` or `rgba(r, g, b, a)` color so disconnected web
 * session avatars do not need `opacity < 1` (which forces a WebKit RenderLayer per row).
 */
export function scaleColorAlpha(color: string, factor: number): string {
    const rgbaMatch = color.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)$/i);
    if (rgbaMatch) {
        const baseAlpha = rgbaMatch[4] !== undefined ? Number(rgbaMatch[4]) : 1;
        const nextAlpha = Math.max(0, Math.min(1, Number((baseAlpha * factor).toFixed(3))));
        return `rgba(${rgbaMatch[1]}, ${rgbaMatch[2]}, ${rgbaMatch[3]}, ${nextAlpha})`;
    }
    const hexMatch = color.match(/^#([0-9a-f]{6})$/i);
    if (hexMatch) {
        const hex = hexMatch[1];
        const r = parseInt(hex.slice(0, 2), 16);
        const g = parseInt(hex.slice(2, 4), 16);
        const b = parseInt(hex.slice(4, 6), 16);
        const nextAlpha = Math.max(0, Math.min(1, Number(factor.toFixed(3))));
        return `rgba(${r}, ${g}, ${b}, ${nextAlpha})`;
    }
    return color;
}

function resolveWebAssetUri(source: unknown): string | null {
    if (!source) return null;
    if (typeof source === 'string') return source;
    if (typeof source === 'number') {
        try {
            const asset = Asset.fromModule(source);
            return asset?.uri || null;
        } catch {
            return null;
        }
    }
    if (typeof source === 'object') {
        const obj = source as { uri?: unknown; default?: unknown };
        if (typeof obj.uri === 'string') return obj.uri;
        if (typeof obj.default === 'string') return obj.default;
    }
    return null;
}

// Module-level cache of tiny pre-tinted / pre-dimmed flavor PNG data URLs (at most ~16 entries
// total across the app's lifetime). Baking tint + alpha once into a shared PNG lets every sidebar
// row render a plain opaque `<img>` with `position: static`, zero SVG `<filter>`, and zero
// `opacity < 1` RenderLayer in WebKit.
const bakedWebIconCache = new Map<string, string>();
const bakedWebIconInFlight = new Map<string, Set<() => void>>();

function requestBakedWebIcon(rawUri: string, tintColor: string | undefined, alpha: number, onReady: () => void): () => void {
    const key = `${rawUri}|${tintColor ?? ''}|${alpha}`;
    if (bakedWebIconCache.has(key) || typeof window === 'undefined' || typeof document === 'undefined') {
        return () => {};
    }
    let listeners = bakedWebIconInFlight.get(key);
    if (listeners) {
        listeners.add(onReady);
        return () => {
            listeners?.delete(onReady);
        };
    }
    listeners = new Set([onReady]);
    bakedWebIconInFlight.set(key, listeners);

    const img = new window.Image();
    // Avoid setting `crossOrigin = 'anonymous'` for same-origin / bundled assets (including
    // Tauri's `tauri://localhost` custom scheme where CORS headers are omitted and setting
    // `crossOrigin` causes WKWebView to reject the load).
    try {
        const resolvedUrl = new URL(rawUri, window.location.href);
        if (resolvedUrl.origin !== window.location.origin) {
            img.crossOrigin = 'anonymous';
        }
    } catch {
        // Relative or non-standard URL: treat as same-origin.
    }
    img.onload = () => {
        try {
            const natW = img.naturalWidth || 64;
            const natH = img.naturalHeight || 64;
            const scale = Math.min(1, WEB_BAKED_ICON_MAX_PX / Math.max(natW, natH));
            const w = Math.max(1, Math.round(natW * scale));
            const h = Math.max(1, Math.round(natH * scale));
            const canvas = document.createElement('canvas');
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext('2d');
            if (ctx) {
                if (tintColor) {
                    const tmp = document.createElement('canvas');
                    tmp.width = w;
                    tmp.height = h;
                    const tctx = tmp.getContext('2d');
                    if (tctx) {
                        tctx.drawImage(img, 0, 0, w, h);
                        tctx.globalCompositeOperation = 'source-in';
                        tctx.fillStyle = tintColor;
                        tctx.fillRect(0, 0, w, h);
                        ctx.globalAlpha = alpha;
                        ctx.drawImage(tmp, 0, 0);
                    }
                } else {
                    ctx.globalAlpha = alpha;
                    ctx.drawImage(img, 0, 0, w, h);
                }
                bakedWebIconCache.set(key, canvas.toDataURL('image/png'));
            }
        } catch {
            // Canvas tainted or unavailable: keep raw URI fallback.
        } finally {
            const pending = bakedWebIconInFlight.get(key);
            bakedWebIconInFlight.delete(key);
            if (pending) {
                pending.forEach((cb) => cb());
            }
        }
    };
    img.onerror = () => {
        bakedWebIconInFlight.delete(key);
    };
    img.src = rawUri;

    return () => {
        listeners?.delete(onReady);
    };
}

function useWebBakedIconUri(rawUri: string | null, tintColor: string | undefined, alpha: number): string | null {
    const needsBake = Boolean(rawUri && (tintColor || alpha < 1));
    const cacheKey = needsBake && rawUri ? `${rawUri}|${tintColor ?? ''}|${alpha}` : null;
    const [, bump] = React.useState(0);

    React.useEffect(() => {
        if (!cacheKey || !rawUri || bakedWebIconCache.has(cacheKey)) return;
        return requestBakedWebIcon(rawUri, tintColor, alpha, () => {
            bump((v) => v + 1);
        });
    }, [cacheKey, rawUri, tintColor, alpha]);

    if (!rawUri) return null;
    if (!cacheKey) return rawUri;
    return bakedWebIconCache.get(cacheKey) ?? rawUri;
}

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
    const isWeb = Platform.OS === 'web';
    const webRawIconUri = isWeb && !customAvatar ? resolveWebAssetUri(iconSource) : null;
    const webIconUri = useWebBakedIconUri(
        webRawIconUri,
        shouldTint ? theme.colors.text : undefined,
        connected ? 1 : DISCONNECTED_ALPHA,
    );
    const webBadgeUri = isWeb && resolvedSessionIcon?.type === 'image'
        ? resolveWebAssetUri(resolvedSessionIcon.source)
        : null;
    const resolvedCircleBg = isWeb && !connected
        ? scaleColorAlpha(circleBg, DISCONNECTED_ALPHA)
        : circleBg;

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
                    backgroundColor: resolvedCircleBg,
                    alignItems: 'center',
                    justifyContent: 'center',
                    ...(isWeb ? null : { opacity: connected ? 1 : DISCONNECTED_ALPHA }),
                }}
            >
                {customAvatar ? (
                    <Ionicons
                        name={SESSION_AVATAR_ICONS[customAvatar.icon]}
                        size={iconSize}
                        color={isWeb && !connected ? `rgba(255, 255, 255, ${DISCONNECTED_ALPHA})` : '#FFFFFF'}
                    />
                ) : isWeb && webIconUri ? (
                    <img
                        src={webIconUri}
                        alt=""
                        draggable={false}
                        style={{
                            width: iconSize,
                            height: iconSize,
                            objectFit: 'contain',
                            display: 'block',
                            pointerEvents: 'none',
                            userSelect: 'none',
                            WebkitUserSelect: 'none',
                        }}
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
                        isWeb && webBadgeUri ? (
                            <img
                                src={webBadgeUri}
                                alt=""
                                draggable={false}
                                style={{
                                    width: badgeSize - 3,
                                    height: badgeSize - 3,
                                    borderRadius: badgeSize / 2,
                                    objectFit: 'cover',
                                    display: 'block',
                                    pointerEvents: 'none',
                                    userSelect: 'none',
                                }}
                            />
                        ) : (
                            <Image
                                source={resolvedSessionIcon.source}
                                style={{ width: badgeSize - 3, height: badgeSize - 3, borderRadius: badgeSize / 2 }}
                                contentFit="cover"
                            />
                        )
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
