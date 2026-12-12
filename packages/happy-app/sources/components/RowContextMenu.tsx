import * as React from 'react';
import { View, Platform } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { t } from '@/text';
import { SESSION_MARKER_COLORS, type SessionMarkerColor } from '@/sync/sessionAppearance';
import { ActionMenuItem } from './ActionMenu';
import { ActionMenuModal } from './ActionMenuModal';
import { ContextMenuView, nativeContextMenuAvailable, type ContextMenuSection } from './ContextMenuView';
import {
    SESSION_COLOR_PALETTE_COMPACT_HEIGHT,
    SESSION_MARKER_COLOR_VALUES,
    SessionColorPalette,
    sessionMarkerColorLabels,
} from './SessionColorMarker';
import { MachineRailContextMenu, menuAt, type ContextMenuEvent, type MachineRailMenu } from './MachineRailContextMenu';
import { FLAT_ROW_RADIUS } from './flatRow';

export type RowLongPressProps = { onLongPress?: () => void; delayLongPress?: number };

export type RowContextMenuPalette = {
    selectedColor: SessionMarkerColor | null;
    onSelect: (color: SessionMarkerColor | null) => void;
};

/** The rows as the native menu's sections, keeping each row's SF Symbol and where it starts one. */
function rowMenuSections(items: ActionMenuItem[]): ContextMenuSection[] {
    const sections: ContextMenuSection[] = [];
    for (const item of items) {
        if (item.startsSection || sections.length === 0) {
            sections.push({ items: [] });
        }
        sections[sections.length - 1].items.push({
            label: item.label,
            icon: item.icon?.sfSymbol,
            destructive: item.destructive,
            disabled: item.disabled,
            selected: item.selected,
            onPress: item.onPress,
        });
    }
    return sections;
}

/** The session colour swatches as a native menu's palette, the one row a menu can't draw itself. */
function colorPaletteSection(palette: RowContextMenuPalette): ContextMenuSection {
    return {
        title: t('sessionInfo.colorMarker'),
        palette: true,
        items: SESSION_MARKER_COLORS.map((color) => ({
            label: sessionMarkerColorLabels[color](),
            icon: 'circle.fill',
            iconColor: SESSION_MARKER_COLOR_VALUES[color],
            selected: palette.selectedColor === color,
            onPress: () => palette.onSelect(palette.selectedColor === color ? null : color),
        })),
    };
}

/**
 * A list row's actions as a menu. On iOS they are its native context menu, elsewhere a long press
 * opens the sheet; on the web a right-click opens them at the cursor, the way the machine rail's do.
 * `children` renders the row and spreads the long-press props onto its pressable. Without items the
 * row is left as it is.
 *
 * The system's menu does not cancel React Native's touch handling, so a finger lifted just as the
 * menu lifts the row still reaches it as a tap. Pressability drops the `onPress` of a press it has
 * reported as a long press, so the row is given one to report, shorter than the roughly half second
 * the system takes to lift it — as `SessionContextMenu` does for a session row.
 */
export function RowContextMenu({ items, title, palette, flat, children }: {
    items: ActionMenuItem[];
    /** The menu's heading, where the platform shows one. */
    title?: string;
    /** The session colour swatches at the bottom, for the row's own session. */
    palette?: RowContextMenuPalette;
    // Laid flat on the background and rounded by its list, as the inbox lists it.
    flat?: boolean;
    children: (longPressProps: RowLongPressProps) => React.ReactNode;
}) {
    const { theme } = useUnistyles();
    const [menuVisible, setMenuVisible] = React.useState(false);
    const [webMenu, setWebMenu] = React.useState<MachineRailMenu | null>(null);
    const closeWebMenu = React.useCallback(() => setWebMenu(null), []);
    // A colour is the menu's last choice, as it is in a session row's menu.
    const selectPaletteColor = React.useCallback((color: SessionMarkerColor | null) => {
        palette?.onSelect(color);
        setMenuVisible(false);
        setWebMenu(null);
    }, [palette]);
    const paletteFooter = palette
        ? <SessionColorPalette selectedColor={palette.selectedColor} onSelect={selectPaletteColor} compact />
        : undefined;

    if (items.length === 0) {
        return <>{children({})}</>;
    }

    if (nativeContextMenuAvailable) {
        const sections = rowMenuSections(items);
        if (palette) sections.push(colorPaletteSection(palette));
        return (
            <ContextMenuView sections={sections} title={title} previewShape={flat ? styles.flatRowShape : undefined}>
                {/* Opaque for the lifted preview; a flat row takes the page's colour, a card's the card's. */}
                <View style={{ backgroundColor: flat ? theme.colors.groupped.background : theme.colors.surface }}>
                    {children({ onLongPress: () => {}, delayLongPress: 350 })}
                </View>
            </ContextMenuView>
        );
    }

    const openWebMenu = (event: ContextMenuEvent) => setWebMenu(menuAt(event, items.map((item) => ({
        label: item.label,
        icon: item.icon?.ionicon ?? 'ellipsis-horizontal',
        destructive: item.destructive,
        disabled: item.disabled,
        startsSection: item.startsSection,
        onPress: item.onPress,
    }))));

    return (
        <>
            <View
                // Spread rather than written inline: `onContextMenu` is a DOM prop the React Native types do not carry.
                {...(Platform.OS === 'web' ? { onContextMenu: openWebMenu } : {})}
            >
                {children({ onLongPress: Platform.OS === 'web' ? undefined : () => setMenuVisible(true) })}
            </View>
            <ActionMenuModal
                visible={menuVisible}
                title={title}
                items={items}
                onClose={() => setMenuVisible(false)}
                footerContent={paletteFooter}
            />
            <MachineRailContextMenu
                menu={webMenu}
                onClose={closeWebMenu}
                footer={paletteFooter}
                footerHeight={SESSION_COLOR_PALETTE_COMPACT_HEIGHT}
            />
        </>
    );
}

const styles = StyleSheet.create({
    // The lifted preview is rounded as the inbox rounds the row.
    flatRowShape: {
        borderRadius: FLAT_ROW_RADIUS,
    },
});
