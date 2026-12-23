import * as React from 'react';
import {
    View,
    Pressable,
    Text,
    StyleProp,
    ViewStyle,
    TextStyle,
    Platform
} from 'react-native';
import { Typography } from '@/constants/Typography';
import { layout } from './layout';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

interface ItemChildProps {
    showDivider?: boolean;
    [key: string]: any;
}

export interface ItemGroupHeaderAction {
    label: string;
    onPress: () => void;
    highlighted?: boolean;
    icon?: React.ReactNode;
}

export interface ItemGroupProps {
    title?: string | React.ReactNode;
    // A text action at the right end of the title row, set like the title; highlighted while it is on.
    headerAction?: ItemGroupHeaderAction;
    // Multiple text actions at the right end of the title row, in left-to-right order.
    headerActions?: readonly ItemGroupHeaderAction[];
    footer?: string;
    children: React.ReactNode;
    style?: StyleProp<ViewStyle>;
    headerStyle?: StyleProp<ViewStyle>;
    footerStyle?: StyleProp<ViewStyle>;
    titleStyle?: StyleProp<TextStyle>;
    footerTextStyle?: StyleProp<TextStyle>;
    containerStyle?: StyleProp<ViewStyle>;
    /** Automatically set by `ItemList` when this group sits at the very top of the list. */
    isFirst?: boolean;
}

const stylesheet = StyleSheet.create((theme, runtime) => ({
    wrapper: {
        alignItems: 'center',
    },
    container: {
        width: '100%',
        maxWidth: layout.maxWidth,
        paddingHorizontal: Platform.select({ ios: 0, default: 4 }),
    },
    header: {
        paddingTop: Platform.select({ ios: 35, default: 16 }),
        paddingBottom: Platform.select({ ios: 6, default: 8 }),
        paddingHorizontal: Platform.select({ ios: 32, default: 24 }),
    },
    headerFirst: {
        paddingTop: 12,
    },
    headerWithAction: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
    },
    headerTitleWithAction: {
        flexShrink: 1,
    },
    headerActionsRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 14,
        flexShrink: 0,
    },
    headerActionButton: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 2,
    },
    headerActionPressed: {
        opacity: 0.6,
    },
    headerActionHighlighted: {
        color: theme.colors.textLink,
    },
    headerNoTitle: {
        paddingTop: Platform.select({ ios: 20, default: 16 }),
    },
    headerNoTitleFirst: {
        paddingTop: 12,
    },
    headerText: {
        ...Typography.default('regular'),
        color: theme.colors.groupped.sectionTitle,
        fontSize: Platform.select({ ios: 13, default: 14 }),
        lineHeight: Platform.select({ ios: 18, default: 20 }),
        letterSpacing: Platform.select({ ios: -0.08, default: 0.1 }),
        textTransform: 'uppercase',
        fontWeight: Platform.select({ ios: 'normal', default: '500' }),
    },
    contentContainer: {
        backgroundColor: theme.colors.surface,
        marginHorizontal: Platform.select({ ios: 16, default: 12 }),
        borderRadius: Platform.select({ ios: 10, default: 16 }),
        overflow: 'hidden',
        shadowColor: theme.colors.shadow.color,
        shadowOffset: { width: 0, height: 0.33 },
        shadowOpacity: theme.colors.shadow.opacity,
        shadowRadius: 0,
        elevation: 1
    },
    footer: {
        paddingTop: Platform.select({ ios: 6, default: 8 }),
        paddingBottom: Platform.select({ ios: 8, default: 16 }),
        paddingHorizontal: Platform.select({ ios: 32, default: 24 }),
    },
    footerText: {
        ...Typography.default('regular'),
        color: theme.colors.groupped.sectionTitle,
        fontSize: Platform.select({ ios: 13, default: 14 }),
        lineHeight: Platform.select({ ios: 18, default: 20 }),
        letterSpacing: Platform.select({ ios: -0.08, default: 0 }),
    },
}));

export const ItemGroup = React.memo<ItemGroupProps>((props) => {
    const { theme } = useUnistyles();
    const styles = stylesheet;

    const {
        title,
        headerAction,
        headerActions,
        footer,
        children,
        style,
        headerStyle,
        footerStyle,
        titleStyle,
        footerTextStyle,
        containerStyle,
        isFirst = false,
    } = props;

    const resolvedHeaderActions = React.useMemo(
        () => (headerActions && headerActions.length > 0)
            ? headerActions
            : (headerAction ? [headerAction] : []),
        [headerAction, headerActions],
    );
    const hasHeaderActions = resolvedHeaderActions.length > 0;

    return (
        <View style={[styles.wrapper, style]}>
            <View style={styles.container}>
                {/* Header */}
                {title ? (
                    <View style={[styles.header, isFirst && styles.headerFirst, hasHeaderActions && styles.headerWithAction, headerStyle]}>
                        {typeof title === 'string' ? (
                            <Text style={[styles.headerText, hasHeaderActions && styles.headerTitleWithAction, titleStyle]} numberOfLines={hasHeaderActions ? 1 : undefined}>
                                {title}
                            </Text>
                        ) : (
                            title
                        )}
                        {hasHeaderActions && (
                            <View style={styles.headerActionsRow}>
                                {resolvedHeaderActions.map((action, index) => (
                                    <Pressable
                                        key={`${action.label}-${index}`}
                                        onPress={action.onPress}
                                        hitSlop={10}
                                        accessibilityRole="button"
                                        accessibilityState={action.highlighted !== undefined ? { selected: action.highlighted } : undefined}
                                        style={({ hovered, pressed }: any) => [
                                            styles.headerActionButton,
                                            (hovered || pressed) && styles.headerActionPressed,
                                        ]}
                                    >
                                        {action.icon}
                                        <Text style={[styles.headerText, action.highlighted && styles.headerActionHighlighted]}>
                                            {action.label}
                                        </Text>
                                    </Pressable>
                                ))}
                            </View>
                        )}
                    </View>
                ) : (
                    // Add top margin when there's no title
                    <View style={[styles.headerNoTitle, isFirst && styles.headerNoTitleFirst, headerStyle]} />
                )}

                {/* Content Container */}
                <View style={[styles.contentContainer, containerStyle]}>
                    {(() => {
                        const childArray = React.Children.toArray(children);
                        // Find the last valid item index (excluding Fragments)
                        let lastItemIndex = -1;
                        for (let i = childArray.length - 1; i >= 0; i--) {
                            const c = childArray[i];
                            if (React.isValidElement(c) && c.type !== React.Fragment) {
                                lastItemIndex = i;
                                break;
                            }
                        }
                        return childArray.map((child, index) => {
                            if (React.isValidElement<ItemChildProps>(child)) {
                                if (child.type === React.Fragment) {
                                    return child;
                                }
                                const isLast = index === lastItemIndex;
                                const childProps = child.props as ItemChildProps;
                                return React.cloneElement(child, {
                                    ...childProps,
                                    showDivider: !isLast && childProps.showDivider !== false
                                });
                            }
                            return child;
                        });
                    })()}
                </View>

                {/* Footer */}
                {footer && (
                    <View style={[styles.footer, footerStyle]}>
                        <Text style={[styles.footerText, footerTextStyle]}>
                            {footer}
                        </Text>
                    </View>
                )}
            </View>
        </View>
    );
});

function markFirstItemGroupInternal(children: React.ReactNode): {
    node: React.ReactNode;
    handled: boolean;
} {
    const childArray = React.Children.toArray(children);
    if (childArray.length === 0) {
        return { node: children, handled: false };
    }

    let changed = false;
    let handled = false;
    const nextChildren = childArray.map((child) => {
        if (handled) return child;
        if (!React.isValidElement(child)) {
            handled = true;
            return child;
        }
        if (child.type === React.Fragment) {
            const fragmentProps = child.props as { children?: React.ReactNode };
            const result = markFirstItemGroupInternal(fragmentProps.children);
            if (result.handled) {
                handled = true;
                if (result.node !== fragmentProps.children) {
                    changed = true;
                    return React.cloneElement(child, undefined, result.node);
                }
            }
            return child;
        }
        handled = true;
        if (child.type === ItemGroup) {
            const groupProps = child.props as ItemGroupProps;
            if (groupProps.isFirst === undefined) {
                changed = true;
                return React.cloneElement(child as React.ReactElement<ItemGroupProps>, {
                    isFirst: true,
                });
            }
        }
        return child;
    });

    return {
        node: changed ? nextChildren : children,
        handled,
    };
}

/**
 * Marks the very first rendered element with `isFirst: true` if (and only if) it is an `ItemGroup`
 * (traversing through leading `React.Fragment` wrappers). Non-`ItemGroup` leading elements such as
 * hero headers or search bars stop traversal immediately so their spacing stays untouched.
 */
export function markFirstItemGroup(children: React.ReactNode): React.ReactNode {
    return markFirstItemGroupInternal(children).node;
}