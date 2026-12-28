import * as React from 'react';
import { Platform, Pressable, useWindowDimensions, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { SessionContextMenuPortal } from './SessionContextMenuPortal';

/**
 * The machine rail's right-click menu, web only: on a machine it offers that machine's actions, on
 * the rail around them its display options. Native has no right button, and the rail's buttons keep
 * their long press free.
 *
 * Opened at the cursor and dismissed the way `SessionContextMenu` is — a press or right-click
 * elsewhere, Escape, or any scroll — and drawn to match it, so the sidebar's menus read as one.
 */
export type MachineRailMenuItem = {
    label: string;
    icon: React.ComponentProps<typeof Ionicons>['name'];
    onPress: () => void;
    destructive?: boolean;
    disabled?: boolean;
    /** Draws a divider above this row, as a native menu's section break does. */
    startsSection?: boolean;
};

export type MachineRailMenu = { x: number; y: number; items: MachineRailMenuItem[] };

export type ContextMenuEvent = {
    preventDefault: () => void;
    stopPropagation: () => void;
    nativeEvent: { pageX: number; pageY: number; clientX?: number; clientY?: number };
};

export function menuAt(event: ContextMenuEvent, items: MachineRailMenuItem[]): MachineRailMenu {
    event.preventDefault();
    event.stopPropagation();
    return {
        x: event.nativeEvent.clientX ?? event.nativeEvent.pageX,
        y: event.nativeEvent.clientY ?? event.nativeEvent.pageY,
        items,
    };
}

const MENU_WIDTH = 212;
const COMPACT_MENU_WIDTH = 160;
const ITEM_HEIGHT = 42;
const COMPACT_ITEM_HEIGHT = 32;
const MENU_PADDING = 4;
const SECTION_DIVIDER_HEIGHT = 9;
const EDGE_GAP = 8;
const ICON_SIZE = 18;
const COMPACT_ICON_SIZE = 16;

export function MachineRailContextMenu({ menu, onClose, footer, footerHeight = 0, compact = false }: {
    menu: MachineRailMenu | null;
    onClose: () => void;
    /** Drawn below the rows, as the session colour palette is in a row's menu. */
    footer?: React.ReactNode;
    /** The footer's height, counted into the menu so it still clamps against the window edge. */
    footerHeight?: number;
    /** Compact sizing matching `DropdownMenu.web.tsx` for lightweight inline action menus. */
    compact?: boolean;
}) {
    const { theme } = useUnistyles();
    const { width, height } = useWindowDimensions();
    const [hovered, setHovered] = React.useState<number | null>(null);
    const menuRef = React.useRef<HTMLElement | null>(null);

    React.useEffect(() => {
        setHovered(null);
        if (Platform.OS !== 'web' || menu === null || typeof document === 'undefined') return;

        const isInsideMenu = (target: EventTarget | null) => target instanceof Node && !!menuRef.current?.contains(target);
        const handlePointerDown = (event: PointerEvent) => {
            if (!isInsideMenu(event.target)) onClose();
        };
        const handleContextMenuOutside = (event: MouseEvent) => {
            if (isInsideMenu(event.target)) {
                event.preventDefault();
                return;
            }
            // Left alone rather than prevented: right-clicking another button opens its own menu.
            onClose();
        };
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') onClose();
        };
        const handleScroll = () => onClose();

        document.addEventListener('pointerdown', handlePointerDown, true);
        document.addEventListener('contextmenu', handleContextMenuOutside, true);
        document.addEventListener('keydown', handleKeyDown, true);
        window.addEventListener('scroll', handleScroll, true);
        return () => {
            document.removeEventListener('pointerdown', handlePointerDown, true);
            document.removeEventListener('contextmenu', handleContextMenuOutside, true);
            document.removeEventListener('keydown', handleKeyDown, true);
            window.removeEventListener('scroll', handleScroll, true);
        };
    }, [menu, onClose]);

    if (Platform.OS !== 'web' || menu === null) return null;

    const menuWidth = compact ? COMPACT_MENU_WIDTH : MENU_WIDTH;
    const itemHeight = compact ? COMPACT_ITEM_HEIGHT : ITEM_HEIGHT;
    const iconSize = compact ? COMPACT_ICON_SIZE : ICON_SIZE;
    const dividerCount = menu.items.filter((item) => item.startsSection).length;
    const menuHeight = menu.items.length * itemHeight + MENU_PADDING * 2
        + dividerCount * SECTION_DIVIDER_HEIGHT + (footer ? footerHeight : 0);
    const left = Math.max(EDGE_GAP, Math.min(menu.x, width - menuWidth - EDGE_GAP));
    const top = Math.max(EDGE_GAP, Math.min(menu.y, height - menuHeight - EDGE_GAP));

    return (
        <SessionContextMenuPortal>
            <View
                ref={(node) => { menuRef.current = node as unknown as HTMLElement | null; }}
                pointerEvents="auto"
                style={[styles.menu, compact && styles.menuCompact, { left, top }]}
            >
                {menu.items.map((item, index) => (
                    <React.Fragment key={item.label}>
                        {item.startsSection && <View style={styles.sectionDivider} />}
                        <Pressable
                            disabled={item.disabled}
                            onHoverIn={() => setHovered(index)}
                            onHoverOut={() => setHovered(current => current === index ? null : current)}
                            onPress={(event) => {
                                event.stopPropagation?.();
                                onClose();
                                item.onPress();
                            }}
                            style={({ pressed }) => [
                                styles.item,
                                compact && styles.itemCompact,
                                (pressed || hovered === index) && { backgroundColor: theme.colors.surfacePressed },
                                item.disabled && styles.disabled,
                            ]}
                        >
                            <Ionicons
                                name={item.icon}
                                size={iconSize}
                                color={item.destructive
                                    ? theme.colors.textDestructive
                                    : compact
                                        ? theme.colors.text
                                        : theme.colors.textSecondary}
                            />
                            <Text
                                style={[
                                    styles.itemText,
                                    compact && styles.itemTextCompact,
                                    item.destructive && styles.destructiveText,
                                ]}
                                numberOfLines={1}
                            >
                                {item.label}
                            </Text>
                        </Pressable>
                    </React.Fragment>
                ))}
                {footer}
            </View>
        </SessionContextMenuPortal>
    );
}

const styles = StyleSheet.create((theme) => ({
    menu: {
        position: 'absolute',
        width: MENU_WIDTH,
        paddingVertical: MENU_PADDING,
        borderRadius: 10,
        backgroundColor: theme.colors.surface,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        shadowColor: theme.colors.shadow.color,
        shadowOffset: { width: 0, height: 8 },
        shadowOpacity: 0.22,
        shadowRadius: 20,
        elevation: 12,
        overflow: 'hidden',
    },
    menuCompact: {
        width: COMPACT_MENU_WIDTH,
        padding: MENU_PADDING,
        backgroundColor: theme.dark ? theme.colors.surfaceHighest : theme.colors.surface,
    },
    sectionDivider: {
        height: StyleSheet.hairlineWidth,
        marginVertical: 4,
        backgroundColor: theme.colors.divider,
    },
    item: {
        height: ITEM_HEIGHT,
        paddingHorizontal: 12,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
    },
    itemCompact: {
        height: COMPACT_ITEM_HEIGHT,
        paddingHorizontal: 10,
        gap: 8,
        borderRadius: 6,
    },
    itemText: {
        flex: 1,
        fontSize: 14,
        color: theme.colors.text,
        ...Typography.default(),
    },
    itemTextCompact: {
        fontSize: 13,
    },
    destructiveText: {
        color: theme.colors.textDestructive,
    },
    disabled: {
        opacity: 0.45,
    },
}));
