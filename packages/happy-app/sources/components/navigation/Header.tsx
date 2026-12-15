import * as React from 'react';
import { View, Text, Platform, Pressable, type LayoutChangeEvent } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { NativeStackHeaderProps } from '@react-navigation/native-stack';
import { Ionicons } from '@expo/vector-icons';
import { layout } from '../layout';
import { useHeaderHeight, useIsTablet } from '@/utils/responsive';
import { Typography } from '@/constants/Typography';
import { StyleSheet } from 'react-native-unistyles';
import { t } from '@/text';
import { isTauriDesktop } from '@/utils/tauri';
import { useAuth } from '@/auth/AuthContext';
import { getDesktopPlatform, handleDesktopTitleBarMouseDown } from '@/desktop/desktopWindowUtils';

interface HeaderProps {
    title?: React.ReactNode;
    subtitle?: string;
    headerLeft?: (() => React.ReactNode) | null;
    headerRight?: (() => React.ReactNode) | null;
    headerStyle?: any;
    headerTitleStyle?: any;
    headerSubtitleStyle?: any;
    headerTintColor?: string;
    headerBackgroundColor?: string;
    headerShadowVisible?: boolean;
    headerTransparent?: boolean;
    safeAreaEnabled?: boolean;
    headerTitleAlign?: 'left' | 'center';
    headerFullWidth?: boolean;
}

export const Header = React.memo((props: HeaderProps) => {
    const styles = stylesheet;
    const { isAuthenticated } = useAuth();
    // Signed out on macOS there is no title bar drawn above the page (see DesktopWindowFrame): the
    // traffic lights sit over this header, so it makes room for them and moves the window. Everywhere
    // else the desktop title bar does that.
    const isMacOSUnauthenticatedHeader = getDesktopPlatform() === 'macos' && !isAuthenticated;
    const desktopDragProps = isMacOSUnauthenticatedHeader ? {
        onMouseDown: (event: any) => {
            handleDesktopTitleBarMouseDown(event, { allowMaximize: false });
        },
    } as any : {};

    const {
        title,
        subtitle,
        headerLeft,
        headerRight,
        headerStyle,
        headerTitleStyle,
        headerSubtitleStyle,
        headerTintColor, // Accept but ignore - using theme instead
        headerBackgroundColor, // Accept but ignore - using theme instead
        headerShadowVisible = true,
        headerTransparent = false,
        safeAreaEnabled = true,
        headerTitleAlign = 'center',
        headerFullWidth = false,
    } = props;

    const leftAligned = headerTitleAlign === 'left';

    // The side containers share the free space equally to keep the title centered, so a title wider
    // than the bar squeezes them to nothing and the back / action buttons end up under it. Measure
    // the buttons and keep room for the wider side on both.
    const [leftWidth, setLeftWidth] = React.useState(0);
    const [rightWidth, setRightWidth] = React.useState(0);
    const sideMinWidth = Math.max(leftWidth, rightWidth);
    const handleLeftLayout = React.useCallback((e: LayoutChangeEvent) => setLeftWidth(Math.ceil(e.nativeEvent.layout.width)), []);
    const handleRightLayout = React.useCallback((e: LayoutChangeEvent) => setRightWidth(Math.ceil(e.nativeEvent.layout.width)), []);

    const insets = useSafeAreaInsets();
    const paddingTop = safeAreaEnabled ? insets.top : 0;
    const headerHeight = useHeaderHeight();

    const containerStyle = [
        styles.container,
        headerTransparent && styles.containerTransparent,
        !headerTransparent && styles.containerNormal,
        {
            paddingTop,
        },
        headerShadowVisible && styles.shadow,
        headerStyle,
    ];

    const subtitleStyle = [
        styles.subtitle,
        headerSubtitleStyle,
    ];

    return (
        <View style={[containerStyle]}>
            <View {...desktopDragProps} style={styles.contentWrapper}>
                <View style={[styles.content, headerFullWidth && styles.contentFullWidth, { height: headerHeight }]}>
                    <View style={[
                        styles.leftContainer,
                        leftAligned && styles.sideContainerHug,
                        isMacOSUnauthenticatedHeader && styles.macOSWindowControlsInset,
                        !leftAligned && { minWidth: sideMinWidth },
                    ]}>
                        <View style={styles.sideContent} onLayout={handleLeftLayout}>
                            {headerLeft && headerLeft()}
                        </View>
                    </View>

                    <View style={[styles.centerContainer, leftAligned && styles.centerContainerLeft]}>
                        <View
                            {...(isMacOSUnauthenticatedHeader ? {
                                'data-desktop-no-drag': true,
                                onMouseDown: (event: any) => {
                                    event.stopPropagation?.();
                                },
                            } as any : {})}
                            style={[styles.selectableTitle, leftAligned && styles.selectableTitleLeft]}
                        >
                            {subtitle ? (
                                <View style={[styles.titleLine, leftAligned && styles.selectableTitleLeft]}>
                                    {title}
                                </View>
                            ) : title}
                            {subtitle && <Text style={subtitleStyle} numberOfLines={1}>{subtitle}</Text>}
                        </View>
                    </View>

                    <View style={[styles.rightContainer, leftAligned && styles.sideContainerHug, !leftAligned && { minWidth: sideMinWidth }]}>
                        <View style={styles.sideContent} onLayout={handleRightLayout}>
                            {headerRight && headerRight()}
                        </View>
                    </View>
                </View>
            </View>
        </View>
    );
});

// Extended navigation options to support subtitle
interface ExtendedNavigationOptions extends Partial<NativeStackHeaderProps['options']> {
    headerSubtitle?: string;
    headerSubtitleColor?: string;
    headerSubtitleStyle?: any;
    headerFullWidth?: boolean;
}

export const HeaderBackButton = React.memo((props: { tintColor?: string; onPress: () => void }) => {
    return (
        <Pressable
            onPress={props.onPress}
            hitSlop={15}
            accessibilityRole="button"
            accessibilityLabel={t('common.back')}
            style={{
                width: 38,
                height: 38,
                alignItems: 'center',
                justifyContent: 'center',
            }}
        >
            <Ionicons
                name={Platform.OS === 'ios' ? 'chevron-back' : 'arrow-back'}
                size={Platform.OS === 'ios' ? 28 : 24}
                color={props.tintColor ?? '#000'}
            />
        </Pressable>
    );
});

// Component wrapper for navigation header
const NavigationHeaderComponent: React.FC<NativeStackHeaderProps> = React.memo((props) => {
    const { options, route, back, navigation } = props;
    const extendedOptions = options as ExtendedNavigationOptions;
    const isTablet = useIsTablet();
    const { isAuthenticated } = useAuth();

    // In the authenticated tablet master-detail layout, index 0 is the empty
    // detail pane and index 1 is the first real screen selected from the
    // permanent sidebar. Avoid offering a back action that only returns to the
    // empty pane. Unauthenticated tablet screens do not have that sidebar and
    // should retain their normal back navigation.
    const shouldHideBackButton = React.useMemo(() => {
        if (!isTablet || !isAuthenticated || isTauriDesktop()) return false;

        // Get navigation state to check stack depth
        const state = navigation.getState();
        const currentIndex = state?.index ?? 0;

        // Hide back button if we're at the first or second screen in the stack
        // In tablet mode, index 0 is the empty screen, index 1 is the first real screen
        return currentIndex <= 1;
    }, [isAuthenticated, isTablet, navigation]);

    // Extract title - handle both string and function types
    // A string title gets as tall a line as the sessions tab's picker title, so a subtitle stands
    // as far under either.
    let title: React.ReactNode | null = null;
    if (options.headerTitle) {
        if (typeof options.headerTitle === 'string') {
            title = (
                <Text numberOfLines={1} style={[
                    { fontSize: 17, lineHeight: 24, fontWeight: '600', textAlign: options.headerTitleAlign === 'left' ? 'left' : Platform.OS === 'ios' ? 'center' : 'left', color: options.headerTintColor || '#000', includeFontPadding: false },
                    Typography.default('semiBold'),
                    options.headerTitleStyle
                ]}>
                    {options.headerTitle}
                </Text>
            );
        } else if (typeof options.headerTitle === 'function') {
            // Handle function type headerTitle
            title = options.headerTitle({ children: route.name, tintColor: options.headerTintColor });
        }
    } else if (typeof options.title === 'string') {
        title = (
            <Text numberOfLines={1} style={[
                { fontSize: 17, lineHeight: 24, fontWeight: '600', textAlign: Platform.OS === 'ios' ? 'center' : 'left', color: options.headerTintColor || '#000', includeFontPadding: false },
                Typography.default('semiBold'),
                options.headerTitleStyle
            ]}>
                {options.title}
            </Text>
        );
    }

    // Determine header left content
    let headerLeftContent: (() => React.ReactNode) | undefined | null = null;
    if (options.headerLeft) {
        // Use custom headerLeft if provided
        headerLeftContent = () => options.headerLeft!({ canGoBack: !!back, tintColor: options.headerTintColor });
    } else if (back && options.headerBackVisible !== false && !shouldHideBackButton) {
        // Show default back button if can go back and not explicitly hidden
        // Also hide on tablet when at first or second screen
        headerLeftContent = () => (
            <HeaderBackButton
                tintColor={options.headerTintColor}
                onPress={() => navigation.goBack()}
            />
        );
    }

    return (
        <Header
            title={title}
            subtitle={extendedOptions.headerSubtitle}
            headerLeft={headerLeftContent}
            headerRight={options.headerRight ?
                () => options.headerRight!({ canGoBack: !!back, tintColor: options.headerTintColor }) :
                undefined
            }
            headerStyle={options.headerStyle}
            headerTitleStyle={options.headerTitleStyle}
            headerSubtitleStyle={[
                extendedOptions.headerSubtitleColor && { color: extendedOptions.headerSubtitleColor },
                extendedOptions.headerSubtitleStyle,
            ]}
            headerShadowVisible={options.headerShadowVisible}
            headerTransparent={options.headerTransparent}
            headerTitleAlign={options.headerTitleAlign}
            headerFullWidth={extendedOptions.headerFullWidth}
        />
    );
});

// Export a render function for React Navigation
export const createHeader = (props: NativeStackHeaderProps) => {
    if (props.options.headerShown === false) {
        return null;
    }
    return <NavigationHeaderComponent {...props} />;
};

const stylesheet = StyleSheet.create((theme, runtime) => ({
    container: {
        position: 'relative',
        zIndex: 100,
    },
    containerTransparent: {
        backgroundColor: 'transparent',
    },
    containerNormal: {
        backgroundColor: theme.colors.header.background,
    },
    contentWrapper: {
        width: '100%',
        alignItems: 'center',
    },
    content: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: Platform.select({ ios: 8, default: 16 }),
        width: '100%',
        maxWidth: layout.headerMaxWidth,
    },
    contentFullWidth: {
        maxWidth: '100%',
    },
    leftContainer: {
        flexGrow: 1,
        flexBasis: 0,
        flexShrink: 0,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'flex-start',
    },
    sideContent: {
        flexDirection: 'row',
        alignItems: 'center',
        flexShrink: 0,
    },
    macOSWindowControlsInset: {
        transform: [{ translateX: 74 }],
    },
    sideContainerHug: {
        flexGrow: 0,
        flexBasis: 'auto',
        minWidth: 0,
    },
    centerContainerLeft: {
        flexGrow: 1,
        flexShrink: 1,
        minWidth: 0,
        alignItems: 'flex-start',
    },
    centerContainer: {
        flexGrow: 0,
        flexShrink: 1,
        minWidth: 0,
        alignSelf: 'stretch',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 12,
        overflow: 'hidden',
    },
    selectableTitle: {
        alignItems: 'center',
        flexDirection: 'column',
        justifyContent: 'center',
        maxWidth: '100%',
        userSelect: Platform.select({ web: 'text', default: undefined }),
    },
    selectableTitleLeft: {
        alignItems: 'flex-start',
    },
    // Above a subtitle the title gets a line of its own of a set height, so the subtitle stands
    // equally far under a plain title and under a picker title with a chevron, and switching tabs
    // doesn't move it.
    titleLine: {
        height: 24,
        maxWidth: '100%',
        alignItems: 'center',
        justifyContent: 'center',
    },
    rightContainer: {
        flexGrow: 1,
        flexBasis: 0,
        flexShrink: 0,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'flex-end',
    },
    title: {
        fontSize: 17,
        fontWeight: '600',
        textAlign: 'center',
        includeFontPadding: false,
        color: theme.colors.header.tint,
        ...Typography.default('semiBold'),
    },
    // Android pads text above and below for the font's ascent; the title and subtitle drop it, so
    // the two lines stand as close as on iOS.
    subtitle: {
        fontSize: 13,
        includeFontPadding: false,
        fontWeight: '400',
        textAlign: Platform.OS === 'ios' ? 'center' : 'left',
        marginTop: 2,
        color: theme.colors.header.tint,
        ...Typography.default('regular'),
    },
    shadow: {
        shadowColor: theme.colors.shadow.color,
        shadowOffset: { width: 0, height: 1 },
        shadowOpacity: theme.colors.shadow.opacity,
        shadowRadius: 3,
        elevation: 4,
        boxShadow: '0 1px 3px rgba(0, 0, 0, 0.15)',
    },
    backButton: {
        color: theme.colors.header.tint,
    },
}));
