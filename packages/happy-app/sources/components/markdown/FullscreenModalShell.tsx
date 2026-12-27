import * as React from 'react';
import {
    Modal as NativeModal,
    Platform,
    Pressable,
    Text,
    View,
} from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { KeyboardController } from 'react-native-keyboard-controller';
import { Typography } from '@/constants/Typography';
import { ToastHost } from '@/components/Toast';
import {
    getDesktopPlatform,
    getDesktopTitleBarDragProps,
    MACOS_TITLE_BAR_HEIGHT,
    MACOS_TRAFFIC_LIGHT_GUTTER,
} from '@/desktop/desktopWindowUtils';
import { useDesktopWindowFullscreen } from '@/desktop/useDesktopWindowFullscreen';
import { t } from '@/text';

export type FullscreenModalShellProps = {
    visible: boolean;
    title: string;
    /** Rendered next to the title, e.g. a zoom badge. */
    titleAccessory?: React.ReactNode;
    /** Extra actions rendered before the close button. */
    actions?: React.ReactNode;
    /** Floating controls pinned to the bottom of the body, e.g. a zoom bar. */
    footer?: React.ReactNode;
    backgroundColor: string;
    onClose: () => void;
    children: React.ReactNode;
};

/**
 * Shared full-screen viewer chrome for message content (Mermaid diagrams, tables).
 * Keeps the toolbar, close affordance and safe-area handling identical across viewers.
 */
export const FullscreenModalShell = React.memo(function FullscreenModalShell({
    visible,
    title,
    titleAccessory,
    actions,
    footer,
    backgroundColor,
    onClose,
    children,
}: FullscreenModalShellProps) {
    const { theme } = useUnistyles();
    const insets = useSafeAreaInsets();
    const [iosModalVisible, setIosModalVisible] = React.useState(false);

    const modalVisible = Platform.OS === 'ios' ? iosModalVisible : visible;
    const isMacOSDesktop = getDesktopPlatform() === 'macos';
    const isDesktopWindowFullscreen = useDesktopWindowFullscreen(isMacOSDesktop && modalVisible);
    const reserveMacOSTrafficLights = isMacOSDesktop && !isDesktopWindowFullscreen;
    const desktopHeaderDragProps = getDesktopTitleBarDragProps(isMacOSDesktop, { allowMaximize: true });

    React.useEffect(() => {
        if (Platform.OS !== 'ios') return;
        if (!visible) {
            setIosModalVisible(false);
            return;
        }
        let cancelled = false;
        const present = async () => {
            if (KeyboardController.isVisible()) {
                await KeyboardController.dismiss();
            }
            if (!cancelled) setIosModalVisible(true);
        };
        void present();
        return () => {
            cancelled = true;
        };
    }, [visible]);

    // Web: Esc closes the viewer from anywhere.
    React.useEffect(() => {
        if (Platform.OS !== 'web' || !modalVisible) return;
        if (typeof window === 'undefined') return;
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            onClose();
        };
        window.addEventListener('keydown', handleKeyDown, { capture: true });
        return () => window.removeEventListener('keydown', handleKeyDown, { capture: true });
    }, [modalVisible, onClose]);

    if (!modalVisible) return null;

    return (
        <NativeModal
            visible={modalVisible}
            transparent={false}
            animationType="fade"
            presentationStyle="fullScreen"
            statusBarTranslucent={Platform.OS === 'android'}
            onRequestClose={onClose}
        >
            <View style={[styles.root, { backgroundColor }]}>
                {/* Header toolbar */}
                <View
                    {...desktopHeaderDragProps}
                    style={[
                        styles.header,
                        {
                            paddingTop: isMacOSDesktop ? 0 : Math.max(insets.top, 8) + 4,
                            paddingBottom: isMacOSDesktop ? 0 : 8,
                            height: isMacOSDesktop ? MACOS_TITLE_BAR_HEIGHT : undefined,
                            paddingLeft: reserveMacOSTrafficLights
                                ? MACOS_TRAFFIC_LIGHT_GUTTER
                                : Math.max(insets.left, 12),
                            paddingRight: Math.max(insets.right, 12),
                            backgroundColor: theme.colors.surface,
                            borderBottomColor: theme.colors.divider,
                        },
                        isMacOSDesktop && ({ userSelect: 'none' } as any),
                    ]}
                >
                    <View style={styles.headerLeft}>
                        <Text style={[styles.headerTitle, { color: theme.colors.text }]}>
                            {title}
                        </Text>
                        {titleAccessory}
                    </View>

                    <View style={styles.headerActions}>
                        {actions}
                        <Pressable
                            style={({ pressed }) => [
                                styles.iconButton,
                                pressed && { backgroundColor: theme.colors.surfacePressed },
                            ]}
                            onPress={onClose}
                            hitSlop={6}
                            accessibilityRole="button"
                            accessibilityLabel={t('markdown.mermaidClose')}
                            {...(Platform.OS === 'web' ? { title: t('markdown.mermaidClose') } : {})}
                        >
                            <Ionicons name="close" size={24} color={theme.colors.text} />
                        </Pressable>
                    </View>
                </View>

                {/* Main body */}
                <View style={styles.body}>
                    {children}
                    {footer ? (
                        <View
                            pointerEvents="box-none"
                            style={[styles.footerWrapper, { bottom: Math.max(insets.bottom, 12) + 12 }]}
                        >
                            {footer}
                        </View>
                    ) : null}
                </View>

                {/* Native modals render in their own OS window above the root ToastHost. */}
                {Platform.OS !== 'web' ? <ToastHost /> : null}
            </View>
        </NativeModal>
    );
});

const styles = StyleSheet.create((theme) => ({
    root: {
        flex: 1,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingBottom: 8,
        borderBottomWidth: StyleSheet.hairlineWidth,
    },
    headerLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    headerTitle: {
        ...Typography.default('semiBold'),
        fontSize: 16,
    },
    headerActions: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
    },
    iconButton: {
        width: 36,
        height: 36,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
    },
    body: {
        flex: 1,
        position: 'relative',
    },
    footerWrapper: {
        position: 'absolute',
        left: 0,
        right: 0,
        alignItems: 'center',
    },
}));
