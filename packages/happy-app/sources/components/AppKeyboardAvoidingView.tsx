import * as React from 'react';
import { KeyboardAvoidingView as RNKeyboardAvoidingView, Platform, type KeyboardAvoidingViewProps } from 'react-native';
import { KeyboardAvoidingView as ControllerKeyboardAvoidingView } from 'react-native-keyboard-controller';

/**
 * Cross-platform KeyboardAvoidingView wrapper.
 *
 * Uses `react-native-keyboard-controller` on iOS so soft-header ScrollViews avoid the RN 0.81
 * Fabric `automaticallyAdjustKeyboardInsets` bug (which clamps `-adjustedContentInset.top` to `0`
 * on keyboard show, pushing content under the transparent header even when not covered) while
 * staying smoothly synced with interactive keyboard animations. Falls back to React Native's
 * `KeyboardAvoidingView` on Android and Web.
 */
export const AppKeyboardAvoidingView = React.memo(function AppKeyboardAvoidingView(props: KeyboardAvoidingViewProps) {
    const {
        keyboardVerticalOffset = 0,
        ...rest
    } = props;
    const behavior = 'behavior' in props
        ? props.behavior
        : Platform.OS === 'ios'
            ? 'padding'
            : 'height';
    const AvoidingView = Platform.OS === 'ios' ? ControllerKeyboardAvoidingView : RNKeyboardAvoidingView;
    return (
        <AvoidingView
            {...rest}
            behavior={behavior}
            keyboardVerticalOffset={keyboardVerticalOffset}
        />
    );
});
