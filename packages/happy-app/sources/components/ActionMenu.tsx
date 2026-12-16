/**
 * ActionMenu Component
 *
 * A simple vertical action menu that can be shown via Modal.show()
 * Used as an alternative to ActionSheetIOS for Android and Web platforms.
 */

import React from 'react';
import { View, Text, Pressable, ScrollView } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { EditSquareIcon } from './EditSquareIcon';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { GlassSurface, liquidGlassAvailable } from './GlassSurface';
import type { Button as SwiftUIButton } from '@expo/ui/swift-ui';

type SFSymbol = NonNullable<React.ComponentProps<typeof SwiftUIButton>['systemImage']>;

/** A row's icon, named for each place it renders: Ionicons in the sheet, an SF Symbol in iOS's native menu. */
export interface ActionMenuIcon {
    ionicon: React.ComponentProps<typeof Ionicons>['name'];
    sfSymbol: SFSymbol;
}

export interface ActionMenuItem {
    label: string;
    onPress: () => void;
    destructive?: boolean;
    /** Display label in secondary/muted color */
    secondary?: boolean;
    /** Custom text color (overrides default) */
    color?: string;
    /** Show checkmark to indicate current/active state */
    selected?: boolean;
    disabled?: boolean;
    icon?: ActionMenuIcon;
    /** Opens a new group: iOS's native menus draw a divider above the row; the sheet, whose rows are already ruled, ignores it. */
    startsSection?: boolean;
}

interface ActionMenuProps {
    items: ActionMenuItem[];
    onClose: () => void;
    title?: string;
    headerContent?: React.ReactNode;
    footerContent?: React.ReactNode;
    maxHeight?: number;
}

const styles = StyleSheet.create((theme) => ({
    wrapper: {
        width: '100%',
        maxWidth: 400,
        paddingHorizontal: 8,
    },
    container: {
        borderRadius: 14,
        overflow: 'hidden',
    },
    // iOS 26: the cards are glass with the rounder corners of its sheets and menus.
    cardGlass: {
        borderRadius: 26,
    },
    item: {
        paddingVertical: 16,
        paddingHorizontal: 20,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    itemContent: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
    },
    itemLast: {
        borderBottomWidth: 0,
    },
    itemText: {
        fontSize: 17,
        color: theme.colors.textLink,
        ...Typography.default(),
    },
    itemTextDestructive: {
        color: theme.colors.textDestructive,
    },
    itemTextSecondary: {
        color: theme.colors.textSecondary,
    },
    itemDisabled: {
        opacity: 0.45,
    },
    titleContainer: {
        paddingVertical: 12,
        paddingHorizontal: 20,
        alignItems: 'center',
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    titleText: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        ...Typography.default('semiBold'),
    },
    cancelContainer: {
        marginTop: 8,
        borderRadius: 14,
        overflow: 'hidden',
    },
    cancelItem: {
        paddingVertical: 16,
        paddingHorizontal: 20,
        alignItems: 'center',
    },
    cancelText: {
        fontSize: 17,
        color: theme.colors.textLink,
        ...Typography.default('semiBold'),
    },
}));

export function ActionMenu({ items, onClose, title, headerContent, footerContent, maxHeight = 400 }: ActionMenuProps) {
    const { theme } = useUnistyles();
    const safeArea = useSafeAreaInsets();
    // A solid highlight would cover the glass; on it the pressed row is only shaded.
    const pressedColor = liquidGlassAvailable ? theme.colors.surfaceRipple : theme.colors.surfacePressed;

    const handleItemPress = (item: ActionMenuItem) => {
        // Call item.onPress first (may be wrapped to defer execution)
        item.onPress();
        // Then close the menu
        onClose();
    };

    return (
        <View style={[styles.wrapper, { paddingBottom: safeArea.bottom + 8 }]}>
            <GlassSurface
                glass={liquidGlassAvailable}
                color={theme.colors.surface}
                style={[styles.container, liquidGlassAvailable && styles.cardGlass, { maxHeight }]}
            >
                {title ? (
                    <View style={styles.titleContainer}>
                        <Text style={styles.titleText} numberOfLines={2}>{title}</Text>
                    </View>
                ) : null}
                {headerContent}
                <ScrollView bounces={false}>
                    {items.map((item, index) => (
                        <Pressable
                            key={index}
                            disabled={item.disabled}
                            style={({ pressed }) => [
                                styles.item,
                                index === items.length - 1 && styles.itemLast,
                                pressed && { backgroundColor: pressedColor },
                                item.disabled && styles.itemDisabled,
                            ]}
                            onPress={() => handleItemPress(item)}
                        >
                            <View style={styles.itemContent}>
                                {item.icon ? (
                                    (() => {
                                        const iconColor = item.color
                                            || (item.destructive ? theme.colors.textDestructive
                                                : item.secondary ? theme.colors.textSecondary
                                                    : theme.colors.textLink);
                                        return item.icon.ionicon === 'create-outline' ? (
                                            <EditSquareIcon size={22} color={iconColor} />
                                        ) : (
                                            <Ionicons
                                                name={item.icon.ionicon}
                                                size={22}
                                                color={iconColor}
                                            />
                                        );
                                    })()
                                ) : null}
                                <Text
                                    style={[
                                        styles.itemText,
                                        item.destructive && styles.itemTextDestructive,
                                        item.secondary && styles.itemTextSecondary,
                                        item.color ? { color: item.color } : undefined,
                                    ]}
                                >
                                    {item.label}
                                </Text>
                                {item.selected ? (
                                    <Ionicons name="checkmark" size={20} color={item.color || theme.colors.textLink} />
                                ) : null}
                            </View>
                        </Pressable>
                    ))}
                    {footerContent}
                </ScrollView>
            </GlassSurface>
            <GlassSurface
                glass={liquidGlassAvailable}
                color={theme.colors.surface}
                style={[styles.cancelContainer, liquidGlassAvailable && styles.cardGlass]}
            >
                <Pressable
                    style={({ pressed }) => [
                        styles.cancelItem,
                        pressed && { backgroundColor: pressedColor },
                    ]}
                    onPress={onClose}
                >
                    <Text style={styles.cancelText}>{t('common.cancel')}</Text>
                </Pressable>
            </GlassSurface>
        </View>
    );
}
