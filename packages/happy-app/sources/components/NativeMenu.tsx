import * as React from 'react';
import { Pressable, type Insets, type StyleProp, type ViewStyle } from 'react-native';
import type { ActionMenuItem } from './ActionMenu';

export type HeaderActionButtonProps = {
    onPress?: () => void;
    disabled?: boolean;
    hitSlop?: number | Insets;
    accessibilityLabel?: string;
    style?: StyleProp<ViewStyle>;
    children: React.ReactNode;
};

/**
 * A button placed inside a native stack `headerRight`. On iOS (non-Catalyst) it overlays a native
 * `UIButton` (`HappyMenuButton`, see `NativeMenu.ios.tsx`) so UIKit consumes the touch directly
 * without triggering the screen's scroll view to jump to the top, while keeping exact custom layout
 * and icon spacing. Elsewhere it renders a standard `Pressable`.
 */
export const HeaderActionButton = React.memo(({
    onPress,
    disabled,
    hitSlop,
    accessibilityLabel,
    style,
    children,
}: HeaderActionButtonProps) => (
    <Pressable
        onPress={onPress}
        disabled={disabled}
        hitSlop={hitSlop}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        style={style}
    >
        {children}
    </Pressable>
));
HeaderActionButton.displayName = 'HeaderActionButton';

export type NativeMenuProps = {
    /** The menu's rows, the same ones an `ActionMenuModal` takes. */
    items: ActionMenuItem[];
    /** Opens the menu on a tap (`press`) or a long press (`longPress`). */
    activation?: 'press' | 'longPress';
    /** What a tap does while the menu opens on a long press. */
    onPress?: () => void;
    /**
     * The native menu has shown (`true`) or started going away (`false`), so the page can keep the
     * tap that dismisses it from landing on what is under it. Not called by the fallback here.
     */
    onOpenChange?: (open: boolean) => void;
    /** Leaves the trigger as it is, without opening anything (a busy or unavailable action). */
    disabled?: boolean;
    /** Outer size and placement of the trigger; `children` fill it. */
    style?: StyleProp<ViewStyle>;
    /** Where the native menu is unavailable: show the page's `ActionMenuModal` instead. */
    onFallbackOpen: () => void;
    children: React.ReactNode;
};

/**
 * A trigger that opens its menu natively where it can (see `NativeMenu.ios.tsx`). Here it is a
 * plain pressable that hands over to the page's own `ActionMenuModal`.
 */
export const NativeMenu = React.memo(({ activation = 'press', onPress, disabled, style, onFallbackOpen, children }: NativeMenuProps) => (
    <Pressable
        style={style}
        disabled={disabled}
        onPress={activation === 'press' ? onFallbackOpen : onPress}
        onLongPress={activation === 'longPress' ? onFallbackOpen : undefined}
    >
        {children}
    </Pressable>
));
NativeMenu.displayName = 'NativeMenu';
