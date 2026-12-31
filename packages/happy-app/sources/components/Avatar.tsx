import * as React from "react";
import { View, Text } from "react-native";
import { Image } from "expo-image";
import { AvatarSkia } from "./AvatarSkia";
import { AvatarGradient } from "./AvatarGradient";
import { AvatarBrutalist } from "./AvatarBrutalist";
import { useSetting } from '@/sync/storage';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

interface AvatarProps {
    id: string;
    title?: boolean;
    square?: boolean;
    size?: number;
    monochrome?: boolean;
    flavor?: string | null;
    imageUrl?: string | null;
    thumbhash?: string | null;
    sessionIcon?: string | null;  // preset key, image URL (http/https), or emoji
    hideBadges?: boolean;  // when true, skip flavor / sessionIcon overlays
    hideFlavorBadge?: boolean;  // when true, skip the flavor overlay but keep the session icon
}

const flavorIcons = {
    claude: require('@/assets/images/icon-claude.png'),
    codex: require('@/assets/images/icon-gpt.png'),
    gemini: require('@/assets/images/icon-gemini.png'),
    antigravity: require('@/assets/images/icon-antigravity.png'),
    deepseek: require('@/assets/images/icon-deepseek.png'),
    qoder: require('@/assets/images/icon-qoder.png'),
};

const sessionIconPresets: Record<string, any> = {
    dootask: require('@/assets/images/icon-dootask.png'),
    github: require('@/assets/images/icon-github-session.png'),
};

export function resolveSessionIcon(value: string): { type: 'image'; source: any } | { type: 'emoji'; value: string } {
    if (value.startsWith('http://') || value.startsWith('https://')) {
        return { type: 'image', source: { uri: value } };
    }
    const preset = sessionIconPresets[value];
    if (preset) {
        return { type: 'image', source: preset };
    }
    return { type: 'emoji', value };
}

const styles = StyleSheet.create((theme) => ({
    container: {
        position: 'relative',
    },
    flavorIcon: {
        position: 'absolute',
        bottom: -2,
        right: -2,
        backgroundColor: theme.colors.surface,
        borderRadius: 100,
        padding: 2,
        shadowColor: theme.colors.shadow.color,
        shadowOffset: { width: 0, height: 1 },
        shadowOpacity: 0.2,
        shadowRadius: 2,
        elevation: 3,
    },
    sessionIconBadge: {
        position: 'absolute',
        bottom: -2,
        backgroundColor: theme.colors.surface,
        borderRadius: 100,
        padding: 2,
        overflow: 'hidden',
    },
}));

export const Avatar = React.memo((props: AvatarProps) => {
    const { flavor, size = 48, imageUrl, thumbhash, sessionIcon, hideBadges, hideFlavorBadge, ...avatarProps } = props;
    const avatarStyle = useSetting('avatarStyle');
    const { theme } = useUnistyles();

    // Determine flavor icon
    const effectiveFlavor = flavor || 'claude';
    const flavorIcon = flavorIcons[effectiveFlavor as keyof typeof flavorIcons] || flavorIcons.claude;
    // Make icons smaller while keeping same circle size
    // Claude slightly bigger than codex; Antigravity's A fills its frame like Codex's knot
    const circleSize = Math.round(size * 0.35);
    const iconSize = effectiveFlavor === 'codex' || effectiveFlavor === 'antigravity'
        ? Math.round(size * 0.25)
        : effectiveFlavor === 'claude' || effectiveFlavor === 'deepseek'
            ? Math.round(size * 0.28)
            : effectiveFlavor === 'qoder'
                ? Math.round(size * 0.26)
                : Math.round(size * 0.35);

    const renderSessionIconBadge = (offsetRight: number) => {
        if (!sessionIcon) return null;
        const resolved = resolveSessionIcon(sessionIcon);
        if (resolved.type === 'image') {
            return (
                <View
                    {...({ dataSet: { srAbs: 'true' } } as any)}
                    style={[styles.sessionIconBadge, {
                        right: offsetRight,
                        width: circleSize,
                        height: circleSize,
                        alignItems: 'center',
                        justifyContent: 'center',
                    }]}
                >
                    <Image
                        source={resolved.source}
                        style={{ width: circleSize - 4, height: circleSize - 4, borderRadius: 100 }}
                        contentFit="cover"
                    />
                </View>
            );
        }
        // Emoji
        return (
            <View
                {...({ dataSet: { srAbs: 'true' } } as any)}
                style={[styles.sessionIconBadge, {
                    right: offsetRight,
                    width: circleSize,
                    height: circleSize,
                    alignItems: 'center',
                    justifyContent: 'center',
                }]}
            >
                <Text style={{ fontSize: circleSize * 0.55 }}>{resolved.value}</Text>
            </View>
        );
    };

    // Render custom image if provided
    if (imageUrl) {
        const imageElement = (
            <Image
                source={{ uri: imageUrl, thumbhash: thumbhash || undefined }}
                placeholder={thumbhash ? { thumbhash: thumbhash } : undefined}
                contentFit="cover"
                style={{
                    width: size,
                    height: size,
                    borderRadius: avatarProps.square ? 0 : size / 2
                }}
            />
        );

        const hasSessionIcon = !hideBadges && !!sessionIcon;
        const hasFlavorIcon = !hideBadges && !hideFlavorBadge && !!flavor;

        if (hasSessionIcon || hasFlavorIcon) {
            const sessionIconRight = hasFlavorIcon ? Math.round(circleSize * 0.55) : -2;
            return (
                <View {...({ dataSet: { srRel: 'true' } } as any)} style={[styles.container, { width: size, height: size }]}>
                    {imageElement}
                    {hasSessionIcon && renderSessionIconBadge(sessionIconRight)}
                    {hasFlavorIcon && (
                        <View
                            {...({ dataSet: { srAbs: 'true' } } as any)}
                            style={[styles.flavorIcon, {
                                width: circleSize,
                                height: circleSize,
                                alignItems: 'center',
                                justifyContent: 'center',
                            }]}
                        >
                            <Image
                                source={flavorIcon}
                                style={{ width: iconSize, height: iconSize }}
                                contentFit="contain"
                                tintColor={effectiveFlavor === 'codex' || effectiveFlavor === 'qoder' ? theme.colors.text : undefined}
                            />
                        </View>
                    )}
                </View>
            );
        }

        return imageElement;
    }

    // Original generated avatar logic
    // Determine which avatar variant to render
    let AvatarComponent: React.ComponentType<any>;
    if (avatarStyle === 'pixelated') {
        AvatarComponent = AvatarSkia;
    } else if (avatarStyle === 'brutalist') {
        AvatarComponent = AvatarBrutalist;
    } else {
        AvatarComponent = AvatarGradient;
    }

    const hasSessionIcon = !hideBadges && !!sessionIcon;
    const hasFlavorIcon = !hideBadges && !hideFlavorBadge && !!flavor;

    if (hasSessionIcon || hasFlavorIcon) {
        // Compute offset: when both badges shown, sessionIcon shifts left
        const sessionIconRight = hasFlavorIcon ? Math.round(circleSize * 0.55) : -2;

        return (
            <View {...({ dataSet: { srRel: 'true' } } as any)} style={[styles.container, { width: size, height: size }]}>
                <AvatarComponent {...avatarProps} size={size} />
                {hasSessionIcon && renderSessionIconBadge(sessionIconRight)}
                {hasFlavorIcon && (
                    <View
                        {...({ dataSet: { srAbs: 'true' } } as any)}
                        style={[styles.flavorIcon, {
                            width: circleSize,
                            height: circleSize,
                            alignItems: 'center',
                            justifyContent: 'center',
                        }]}
                    >
                        <Image
                            source={flavorIcon}
                            style={{ width: iconSize, height: iconSize }}
                            contentFit="contain"
                            tintColor={effectiveFlavor === 'codex' || effectiveFlavor === 'qoder' ? theme.colors.text : undefined}
                        />
                    </View>
                )}
            </View>
        );
    }

    return <AvatarComponent {...avatarProps} size={size} />;
});