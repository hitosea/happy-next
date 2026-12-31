import React from 'react';
import { Pressable, StyleProp, View, ViewStyle } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { t } from '@/text';
import { liquidGlassAvailable } from './GlassSurface';
import { SESSION_MARKER_COLORS, type SessionMarkerColor } from '@/sync/sessionAppearance';
import { useSessionMarkerColor } from '@/sync/storage';

// The palette's height, so a menu that hosts it can clamp against the window edge.
export const SESSION_COLOR_PALETTE_HEIGHT = 64;
export const SESSION_COLOR_PALETTE_COMPACT_HEIGHT = 46;

export const SESSION_MARKER_COLOR_VALUES: Record<SessionMarkerColor, string> = {
    red: '#FF5F57',
    orange: '#FF9F0A',
    yellow: '#FFD60A',
    green: '#30C759',
    blue: '#0A84FF',
    purple: '#BF5AF2',
    teal: '#40C8E0',
};

// The bar beside a selected row that carries no colour of its own.
export const SESSION_SELECTION_BAR_GRAY = '#8E8E93';

// A row marked with a colour is tinted with it: lightly at rest, more under the pointer, most while
// selected. A dark background takes a little more of the colour to show it as clearly.
const MARKER_TINT_ALPHA = {
    light: { rest: 0.12, hover: 0.18, selected: 0.26 },
    dark: { rest: 0.14, hover: 0.2, selected: 0.28 },
};

export type SessionMarkerTintLevel = keyof typeof MARKER_TINT_ALPHA.light;

export function sessionMarkerTint(color: SessionMarkerColor, level: SessionMarkerTintLevel, dark: boolean): string {
    const hex = SESSION_MARKER_COLOR_VALUES[color];
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    return `rgba(${r}, ${g}, ${b}, ${MARKER_TINT_ALPHA[dark ? 'dark' : 'light'][level]})`;
}

const styles = StyleSheet.create((theme) => ({
    // The marker as a bar down the row's leading edge. Full row height, so the parent must clip
    // it (`overflow: 'hidden'`) if the row has rounded corners.
    markerBar: {
        position: 'absolute',
        left: 0,
        top: 0,
        bottom: 0,
        width: 4,
    },
    paletteSection: {
        height: SESSION_COLOR_PALETTE_HEIGHT,
        paddingHorizontal: 12,
        alignItems: 'center',
        justifyContent: 'center',
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: theme.colors.divider,
    },
    paletteSectionCompact: {
        height: SESSION_COLOR_PALETTE_COMPACT_HEIGHT,
        paddingHorizontal: 8,
    },
    palette: {
        width: '100%',
        flexDirection: 'row',
        flexWrap: 'wrap',
        justifyContent: 'center',
        alignItems: 'center',
        gap: 2,
    },
    paletteCompact: {
        justifyContent: 'flex-start',
    },
    swatchButton: {
        width: 44,
        height: 44,
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 6,
    },
    swatch: {
        width: 18,
        height: 18,
        borderRadius: 9,
        borderWidth: 2,
        borderColor: 'transparent',
        alignItems: 'center',
        justifyContent: 'center',
    },
}));

export const sessionMarkerColorLabels: Record<SessionMarkerColor, () => string> = {
    red: () => t('sessionInfo.markerRed'),
    orange: () => t('sessionInfo.markerOrange'),
    yellow: () => t('sessionInfo.markerYellow'),
    green: () => t('sessionInfo.markerGreen'),
    blue: () => t('sessionInfo.markerBlue'),
    purple: () => t('sessionInfo.markerPurple'),
    teal: () => t('sessionInfo.markerTeal'),
};

/**
 * The marker as a bar down the row's leading edge — how every session row draws it.
 *
 * A bar is out of flow, so "no marker" needs no placeholder and nothing moves when one is added
 * or removed. It also holds still: a trailing dot rides the end of a `flex: 1` title, so its
 * horizontal position drifts with the title's length and a column of them can't be scanned.
 */
export function SessionMarkerBar({ sessionId, style }: { sessionId: string; style?: StyleProp<ViewStyle> }) {
    const color = useSessionMarkerColor(sessionId);
    if (!color) return null;
    return (
        <View
            pointerEvents="none"
            {...({ dataSet: { srMarkerBar: 'true' } } as any)}
            style={[styles.markerBar, style, { backgroundColor: SESSION_MARKER_COLOR_VALUES[color] }]}
        />
    );
}

export function SessionColorPalette({
    selectedColor,
    onSelect,
    compact = false,
}: {
    selectedColor: SessionMarkerColor | null;
    onSelect: (color: SessionMarkerColor | null) => void;
    compact?: boolean;
}) {
    const { theme } = useUnistyles();
    return (
        <View style={[styles.paletteSection, compact && styles.paletteSectionCompact]}>
            <View style={[styles.palette, compact && styles.paletteCompact]}>
                {SESSION_MARKER_COLORS.map(color => {
                    const selected = selectedColor === color;
                    const checkColor = color === 'yellow' || color === 'orange' || color === 'green'
                        ? '#3A3A3C'
                        : '#FFFFFF';
                    return (
                        <Pressable
                            key={color}
                            accessibilityRole="button"
                            accessibilityLabel={sessionMarkerColorLabels[color]()}
                            accessibilityHint={selected ? t('sessionInfo.clearColorMarker') : undefined}
                            accessibilityState={{ selected }}
                            onPress={() => onSelect(selected ? null : color)}
                            style={({ pressed }) => [
                                styles.swatchButton,
                                compact && { width: 26, height: 26 },
                                // On iOS 26 it sits on the glass action menu, which a solid highlight would cover.
                                pressed && { backgroundColor: liquidGlassAvailable ? theme.colors.surfaceRipple : theme.colors.surfacePressed },
                            ]}
                        >
                            <View
                                style={[
                                    styles.swatch,
                                    { backgroundColor: SESSION_MARKER_COLOR_VALUES[color] },
                                ]}
                            >
                                {selected ? <Ionicons name="checkmark" size={12} color={checkColor} /> : null}
                            </View>
                        </Pressable>
                    );
                })}
            </View>
        </View>
    );
}
