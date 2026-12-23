import * as React from 'react';
import { Animated, Text, StyleSheet, Platform, Keyboard, View, useWindowDimensions } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { t } from '@/text';
import { ToastPortal } from './ToastPortal';

/** Leading icon name, or `null` for a plain info toast with no icon. */
type ToastIcon = keyof typeof Ionicons.glyphMap | null;
type ShowFn = (message?: string, icon?: ToastIcon) => void;

const DEFAULT_ICON: ToastIcon = 'checkmark-circle';

// Stack of mounted ToastHosts so a host mounted inside a native Modal window
// takes precedence while open and restores the root host on unmount.
const _hosts: ShowFn[] = [];

function getActiveHost(): ShowFn | null {
    return _hosts.length > 0 ? _hosts[_hosts.length - 1] : null;
}

/**
 * Show a brief toast. Defaults to a checkmark icon and "Copied" text.
 * Pass `{ icon: null }` for a plain info toast with no leading icon.
 */
export function showToast(message?: string, options?: { icon?: ToastIcon }) {
    getActiveHost()?.(message, options?.icon === undefined ? DEFAULT_ICON : options.icon);
}

/** Shorthand: show the "Copied" toast. */
export function showCopiedToast() {
    getActiveHost()?.();
}

/**
 * Mount this component once at the app root.
 * It renders an absolutely-positioned toast that auto-fades.
 */
const BASE_BOTTOM = Platform.OS === 'ios' ? 100 : 80;

export function ToastHost() {
    const { width: windowWidth } = useWindowDimensions();
    const opacity = React.useRef(new Animated.Value(0)).current;
    const keyboardTranslation = React.useRef(new Animated.Value(0)).current;
    const timeout = React.useRef<ReturnType<typeof setTimeout>>(undefined);
    const [message, setMessage] = React.useState('');
    const [icon, setIcon] = React.useState<ToastIcon>(DEFAULT_ICON);
    const [visible, setVisible] = React.useState(false);

    React.useEffect(() => {
        if (Platform.OS !== 'ios' || !visible) return;
        const keyboardHeight = Keyboard.metrics()?.height ?? 0;
        keyboardTranslation.setValue(keyboardHeight > 0 ? BASE_BOTTOM - keyboardHeight - 20 : 0);
        const showSub = Keyboard.addListener('keyboardWillShow', (e) => {
            // Avoid a React layout commit during the keyboard animation.
            keyboardTranslation.setValue(BASE_BOTTOM - e.endCoordinates.height - 20);
        });
        const hideSub = Keyboard.addListener('keyboardWillHide', () => {
            keyboardTranslation.setValue(0);
        });
        return () => { showSub.remove(); hideSub.remove(); };
    }, [keyboardTranslation, visible]);

    const show = React.useCallback((msg?: string, nextIcon: ToastIcon = DEFAULT_ICON) => {
        if (timeout.current) clearTimeout(timeout.current);
        const resolvedMessage = msg ?? t('common.copied');
        setMessage(resolvedMessage);
        setIcon(nextIcon);
        setVisible(true);
        opacity.stopAnimation();
        opacity.setValue(1);
        const durationMs = resolvedMessage.length > 18
            ? Math.min(3200, Math.max(1800, resolvedMessage.length * 70))
            : 1200;
        timeout.current = setTimeout(() => {
            Animated.timing(opacity, { toValue: 0, duration: 400, useNativeDriver: true })
                .start(({ finished }) => { if (finished) setVisible(false); });
        }, durationMs);
    }, [opacity]);

    React.useEffect(() => {
        _hosts.push(show);
        return () => {
            const idx = _hosts.lastIndexOf(show);
            if (idx !== -1) _hosts.splice(idx, 1);
            if (timeout.current) clearTimeout(timeout.current);
        };
    }, [show]);

    if (!visible) return null;

    const maxToastWidth = Math.max(160, Math.min(420, windowWidth - 48));

    return (
        <ToastPortal>
            <View pointerEvents="none" style={toastStyles.overlay}>
                <Animated.View style={[toastStyles.container, { maxWidth: maxToastWidth, opacity, transform: [{ translateY: keyboardTranslation }] }]}>
                    {icon ? <Ionicons name={icon} size={16} color="#fff" style={toastStyles.icon} /> : null}
                    <Text style={toastStyles.text}>{message}</Text>
                </Animated.View>
            </View>
        </ToastPortal>
    );
}

const toastStyles = StyleSheet.create({
    overlay: {
        position: 'absolute',
        left: 24,
        right: 24,
        bottom: BASE_BOTTOM,
        alignItems: 'center',
        zIndex: 100000,
    },
    container: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: 'rgba(0,0,0,0.78)',
        paddingHorizontal: 16,
        paddingVertical: 10,
        borderRadius: 16,
    },
    icon: {
        marginRight: 8,
        flexShrink: 0,
    },
    text: {
        flexShrink: 1,
        color: '#fff',
        fontSize: 14,
        lineHeight: 20,
        fontWeight: '500',
    },
});
