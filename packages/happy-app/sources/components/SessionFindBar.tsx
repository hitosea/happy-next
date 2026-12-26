import * as React from 'react';
import { ActivityIndicator, Platform, Pressable, Text, TextInput, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import type { SessionFindBarProps } from '@/hooks/useSessionFind';

// Anchors cleanly to the top-right corner of the session pane (clearing the proxy scrollbar strip),
// matching Chrome / Safari / VS Code while keeping maximum message text uncovered on wide screens.
const RIGHT_INSET_PX = 18;
const BAR_HEIGHT = 38;
const BAR_WIDTH = 356;

export const SessionFindBar = React.memo((props: SessionFindBarProps) => {
    const {
        visible,
        query,
        caseSensitive,
        currentIndex,
        totalCount,
        isSearching,
        isPagingHistory,
        inputRef,
        topOffset,
        maxWidth,
        onChangeQuery,
        onToggleCaseSensitive,
        onStep,
        onClose,
    } = props;
    const { theme } = useUnistyles();

    // IME composition protection (matching CommandPaletteInput) so pinyin letters don't search mid-composition
    const [composingText, setComposingText] = React.useState<string | null>(null);
    const isComposingRef = React.useRef(false);
    const committedTextRef = React.useRef<string | null>(null);

    React.useEffect(() => {
        if (!visible) {
            setComposingText(null);
            isComposingRef.current = false;
            return;
        }
        const element = inputRef.current as unknown as HTMLInputElement | null;
        if (Platform.OS !== 'web' || !element?.addEventListener) return;
        const handleStart = () => {
            isComposingRef.current = true;
        };
        const handleEnd = () => {
            isComposingRef.current = false;
            committedTextRef.current = element.value;
            setComposingText(null);
            onChangeQuery(element.value);
        };
        element.addEventListener('compositionstart', handleStart);
        element.addEventListener('compositionend', handleEnd);
        return () => {
            element.removeEventListener('compositionstart', handleStart);
            element.removeEventListener('compositionend', handleEnd);
        };
    }, [visible, inputRef, onChangeQuery]);

    const handleChangeText = React.useCallback((text: string) => {
        if (isComposingRef.current) {
            setComposingText(text);
            return;
        }
        const committed = committedTextRef.current;
        committedTextRef.current = null;
        if (text !== committed) {
            onChangeQuery(text);
        }
    }, [onChangeQuery]);

    const handleKeyPress = React.useCallback((e: any) => {
        if (Platform.OS !== 'web') return;
        const nativeEvent = e.nativeEvent;
        if (nativeEvent?.isComposing || nativeEvent?.keyCode === 229 || isComposingRef.current) return;
        if (nativeEvent?.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            onStep(nativeEvent.shiftKey ? -1 : 1);
        } else if (nativeEvent?.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onClose();
        }
    }, [onStep, onClose]);

    if (Platform.OS !== 'web' || !visible) return null;

    const hasQuery = query.trim().length > 0;
    const busy = isSearching || isPagingHistory;
    const noResults = hasQuery && totalCount === 0 && !busy;
    const canStep = totalCount > 0;

    return (
        <View
            pointerEvents="box-none"
            style={[styles.overlayWrapper, { top: topOffset, right: RIGHT_INSET_PX }]}
            {...({ dataSet: { findIgnore: 'true' } } as any)}
        >
            <View
                style={[
                    styles.bar,
                    styles.floatingSurface,
                    maxWidth !== undefined && { maxWidth },
                ]}
            >
                <View style={styles.leadingIcon}>
                    {busy ? (
                        <ActivityIndicator size="small" color={theme.colors.textLink} style={styles.spinnerScale} />
                    ) : (
                        <Ionicons name="search" size={15} color={theme.colors.textSecondary} />
                    )}
                </View>

                <TextInput
                    ref={inputRef}
                    style={[styles.input, Typography.default()]}
                    value={composingText ?? query}
                    onChangeText={handleChangeText}
                    onKeyPress={handleKeyPress}
                    placeholder={t('session.findPlaceholder')}
                    placeholderTextColor={theme.colors.textSecondary}
                    autoCorrect={false}
                    autoCapitalize="none"
                    spellCheck={false}
                    blurOnSubmit={false}
                />

                <Pressable
                    onPress={onToggleCaseSensitive}
                    accessibilityRole="button"
                    accessibilityLabel={t('session.findMatchCase')}
                    accessibilityState={{ selected: caseSensitive }}
                    style={({ hovered, pressed }: any) => [
                        styles.caseButton,
                        hovered && !caseSensitive && styles.buttonHovered,
                        caseSensitive && styles.caseButtonActive,
                        pressed && styles.buttonPressed,
                    ]}
                >
                    <Text
                        style={[
                            styles.caseButtonText,
                            Typography.mono(),
                            caseSensitive && { color: theme.colors.textLink },
                        ]}
                    >
                        Aa
                    </Text>
                </Pressable>

                {hasQuery && (
                    <Text
                        numberOfLines={1}
                        style={[
                            styles.counter,
                            Typography.default(),
                            noResults && styles.counterNoResults,
                        ]}
                    >
                        {totalCount > 0
                            ? `${Math.max(1, currentIndex + 1)} / ${totalCount}`
                            : noResults
                                ? t('session.findNoResults')
                                : '…'}
                    </Text>
                )}

                <View style={styles.divider} />

                <Pressable
                    onPress={() => onStep(-1)}
                    disabled={!canStep}
                    accessibilityRole="button"
                    accessibilityLabel={t('session.findPrevious')}
                    style={({ hovered, pressed }: any) => [
                        styles.navButton,
                        hovered && canStep && styles.buttonHovered,
                        pressed && canStep && styles.buttonPressed,
                        !canStep && styles.buttonDisabled,
                    ]}
                >
                    <Ionicons name="chevron-up" size={16} color={theme.colors.textSecondary} />
                </Pressable>

                <Pressable
                    onPress={() => onStep(1)}
                    disabled={!canStep}
                    accessibilityRole="button"
                    accessibilityLabel={t('session.findNext')}
                    style={({ hovered, pressed }: any) => [
                        styles.navButton,
                        hovered && canStep && styles.buttonHovered,
                        pressed && canStep && styles.buttonPressed,
                        !canStep && styles.buttonDisabled,
                    ]}
                >
                    <Ionicons name="chevron-down" size={16} color={theme.colors.textSecondary} />
                </Pressable>

                <Pressable
                    onPress={onClose}
                    accessibilityRole="button"
                    accessibilityLabel={t('sessionScope.close')}
                    style={({ hovered, pressed }: any) => [
                        styles.navButton,
                        hovered && styles.buttonHovered,
                        pressed && styles.buttonPressed,
                    ]}
                >
                    <Ionicons name="close" size={16} color={theme.colors.textSecondary} />
                </Pressable>
            </View>

            {isPagingHistory && (
                <View style={[styles.locatingPill, styles.floatingSurface]}>
                    <ActivityIndicator size="small" color={theme.colors.textSecondary} style={styles.locatingSpinner} />
                    <Text style={[styles.locatingText, Typography.default()]} numberOfLines={1}>
                        {t('session.locatingMessage')}
                    </Text>
                </View>
            )}
        </View>
    );
});
SessionFindBar.displayName = 'SessionFindBar';

const styles = StyleSheet.create((theme) => ({
    overlayWrapper: {
        position: 'absolute',
        alignItems: 'flex-end',
        gap: 6,
        zIndex: 30,
    },
    floatingSurface: {
        backgroundColor: theme.dark ? 'rgba(38, 38, 42, 0.88)' : 'rgba(255, 255, 255, 0.92)',
        borderWidth: 1,
        borderColor: theme.dark ? 'rgba(255, 255, 255, 0.15)' : 'rgba(0, 0, 0, 0.12)',
        ...(Platform.OS === 'web' ? {
            backdropFilter: 'blur(20px) saturate(180%)',
            WebkitBackdropFilter: 'blur(20px) saturate(180%)',
            boxShadow: theme.dark
                ? '0 8px 24px rgba(0, 0, 0, 0.44), 0 1px 3px rgba(0, 0, 0, 0.24)'
                : '0 6px 20px rgba(0, 0, 0, 0.11), 0 1px 3px rgba(0, 0, 0, 0.06)',
        } as any : {}),
    },
    bar: {
        width: BAR_WIDTH,
        height: BAR_HEIGHT,
        borderRadius: 11,
        flexDirection: 'row',
        alignItems: 'center',
        paddingLeft: 10,
        paddingRight: 6,
        gap: 4,
    },
    leadingIcon: {
        width: 18,
        height: 18,
        alignItems: 'center',
        justifyContent: 'center',
    },
    spinnerScale: {
        transform: [{ scale: 0.68 }],
    },
    input: {
        flex: 1,
        minWidth: 64,
        height: '100%',
        paddingVertical: 0,
        paddingHorizontal: 4,
        fontSize: 13.5,
        color: theme.colors.text,
        ...(Platform.OS === 'web' ? {
            outlineStyle: 'none',
            outlineWidth: 0,
        } as any : {}),
    },
    caseButton: {
        height: 24,
        paddingHorizontal: 6,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: 'transparent',
        alignItems: 'center',
        justifyContent: 'center',
    },
    caseButtonActive: {
        backgroundColor: theme.dark ? 'rgba(10, 132, 255, 0.22)' : 'rgba(0, 122, 255, 0.14)',
        borderColor: theme.dark ? 'rgba(10, 132, 255, 0.38)' : 'rgba(0, 122, 255, 0.28)',
    },
    caseButtonText: {
        fontSize: 11.5,
        fontWeight: '600',
        color: theme.colors.textSecondary,
    },
    counter: {
        fontSize: 11.5,
        color: theme.colors.textSecondary,
        paddingHorizontal: 4,
        fontVariant: ['tabular-nums'],
    },
    counterNoResults: {
        color: theme.colors.deleteAction,
        fontWeight: '500',
    },
    divider: {
        width: 1,
        height: 16,
        backgroundColor: theme.colors.floatingOverlay.divider,
        marginHorizontal: 2,
    },
    navButton: {
        width: 26,
        height: 26,
        borderRadius: 6,
        alignItems: 'center',
        justifyContent: 'center',
    },
    buttonHovered: {
        backgroundColor: theme.colors.floatingOverlay.pressed,
    },
    buttonPressed: {
        opacity: 0.65,
    },
    buttonDisabled: {
        opacity: 0.32,
    },
    locatingPill: {
        height: 26,
        borderRadius: 8,
        paddingHorizontal: 10,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    locatingSpinner: {
        transform: [{ scale: 0.58 }],
    },
    locatingText: {
        fontSize: 11.5,
        color: theme.colors.textSecondary,
    },
}));
