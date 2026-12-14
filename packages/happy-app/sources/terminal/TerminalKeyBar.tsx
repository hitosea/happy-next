import { memo, type ReactNode } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { Octicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useUnistyles } from 'react-native-unistyles';
import { useKeyboardSpace } from '@/hooks/useKeyboardVisible';
import { resolveTerminalBarBottomPadding } from './terminalBarPadding';
import { t } from '@/text';
import type { QuickCommand } from '@/utils/quickCommands';

/**
 * The keys a soft keyboard cannot produce.
 *
 * iOS and Android keyboards have no Escape, no Tab, and no arrow keys, so
 * without this bar a terminal on a phone can run commands but cannot use them —
 * no shell history, no vim, no Ctrl-C. Everything here is something the
 * on-screen keyboard structurally cannot send.
 *
 * Labels stay in English on purpose: `esc`, `tab` and `^C` are what every
 * terminal user already reads, and translating them would make the bar harder
 * to recognise, not easier.
 *
 * It is also the bottom edge of the screen, so it is the row that has to clear
 * the home indicator, and the row that has to move up when the keyboard takes
 * that space. Its own padding is what does both, which is what makes the grid
 * above it shrink by the keyboard's height rather than sit behind it with the
 * cursor — the last line of a shell that has filled the screen — under the
 * keyboard where nobody can see it.
 */
export interface TerminalKeyBarProps {
    ctrlActive: boolean;
    onToggleCtrl: () => void;
    /** A key name (`ArrowUp`, `Tab`, …) or a literal character, to be encoded. */
    onKey: (key: string) => void;
    /** Raw bytes, for keys that are not an encoding of anything. */
    onSend: (data: string) => void;
    /** Which shell this is, shown at the end of the row. Dropped when narrow. */
    status?: string;
    /** Matching terminal quick commands shown as one-tap toolbar chips. */
    quickCommands?: readonly QuickCommand[];
    onQuickCommand?: (command: QuickCommand) => void;
    onOpenQuickCommands?: () => void;
}

/**
 * Below this the bar is still usable but the description is not: it would be
 * the first thing to run out of room, and the keys are the reason the row is
 * there at all.
 */
const STATUS_MIN_WINDOW_WIDTH = 640;

const NAMED_KEYS: Array<{ label: string; key: string }> = [
    { label: 'esc', key: 'Escape' },
    { label: 'tab', key: 'Tab' },
    { label: '↑', key: 'ArrowUp' },
    { label: '↓', key: 'ArrowDown' },
    { label: '←', key: 'ArrowLeft' },
    { label: '→', key: 'ArrowRight' },
];

const LITERAL_KEYS = ['/', '-', '|', '~'];

const CTRL_C = '\x03';

export const TerminalKeyBar = memo(({
    ctrlActive,
    onToggleCtrl,
    onKey,
    onSend,
    status,
    quickCommands,
    onQuickCommand,
    onOpenQuickCommands,
}: TerminalKeyBarProps) => {
    const { theme } = useUnistyles();
    const { width } = useWindowDimensions();
    const safeArea = useSafeAreaInsets();
    // Plain state rather than a `KeyboardAvoidingView`, whose padding is worked
    // out from the view's own frame: React Native reports that frame relative
    // to the screen's content, so under a header the keyboard's height comes
    // out short by the header's, and the bottom of the grid — the cursor — is
    // left behind the keyboard. Padding on the row that actually sits at the
    // bottom needs no such arithmetic.
    const bottomPadding = resolveTerminalBarBottomPadding({
        keyboardHeight: useKeyboardSpace(),
        safeAreaBottom: safeArea.bottom,
    });
    const barColors = {
        bar: theme.colors.surface,
        border: theme.colors.divider,
        button: theme.colors.surfaceHighest,
        label: theme.colors.text,
        active: theme.colors.textLink,
    };

    return (
        <View
            style={[
                styles.bar,
                { backgroundColor: barColors.bar, borderTopColor: barColors.border, paddingBottom: bottomPadding },
            ]}
        >
            <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.content}
                style={styles.keys}
                keyboardShouldPersistTaps="always"
            >
                {NAMED_KEYS.map((entry) => (
                    <BarButton
                        key={entry.key}
                        colors={barColors}
                        label={entry.label}
                        onPress={() => onKey(entry.key)}
                    />
                ))}
                {/* Ctrl-C gets its own button: interrupting a running command is
                    the one thing a terminal needs constantly, and three taps
                    (ctrl, then c) is too many for it. */}
                <BarButton colors={barColors} label="^C" onPress={() => onSend(CTRL_C)} />
                <BarButton
                    active={ctrlActive}
                    colors={barColors}
                    label="ctrl"
                    onPress={onToggleCtrl}
                />
                {LITERAL_KEYS.map((char) => (
                    <BarButton key={char} colors={barColors} label={char} onPress={() => onKey(char)} />
                ))}
                {onOpenQuickCommands ? (
                    <BarButton
                        colors={barColors}
                        accessibilityLabel={t('quickCommands.title')}
                        icon={<Octicons name="zap" size={14} color={barColors.label} />}
                        onPress={onOpenQuickCommands}
                    />
                ) : null}
                {quickCommands?.slice(0, 6).map((cmd) => (
                    <BarButton
                        key={cmd.id}
                        colors={barColors}
                        label={cmd.name}
                        onPress={() => onQuickCommand?.(cmd)}
                    />
                ))}
            </ScrollView>
            {status && width >= STATUS_MIN_WINDOW_WIDTH ? (
                <Text
                    numberOfLines={1}
                    style={[styles.status, { color: theme.colors.textSecondary }]}
                >
                    {status}
                </Text>
            ) : null}
        </View>
    );
});

interface BarColors {
    button: string;
    label: string;
    active: string;
}

function BarButton({
    label,
    icon,
    accessibilityLabel,
    onPress,
    colors,
    active = false,
}: {
    label?: string;
    icon?: ReactNode;
    accessibilityLabel?: string;
    onPress: () => void;
    colors: BarColors;
    active?: boolean;
}) {
    return (
        <Pressable
            accessibilityRole="button"
            accessibilityLabel={accessibilityLabel ?? label}
            onPress={onPress}
            style={({ pressed }) => [
                styles.button,
                { backgroundColor: active ? colors.active : colors.button },
                pressed && styles.buttonPressed,
            ]}
        >
            {icon ?? (
                <Text style={[styles.buttonLabel, { color: active ? '#FFFFFF' : colors.label }]}>{label}</Text>
            )}
        </Pressable>
    );
}

const styles = StyleSheet.create({
    bar: {
        alignItems: 'center',
        borderTopWidth: StyleSheet.hairlineWidth,
        flexDirection: 'row',
    },
    keys: {
        flexGrow: 1,
        flexShrink: 1,
    },
    content: {
        gap: 6,
        paddingHorizontal: 8,
        paddingVertical: 6,
    },
    status: {
        flexShrink: 1,
        fontFamily: 'Menlo',
        fontSize: 11,
        maxWidth: 360,
        paddingHorizontal: 10,
    },
    button: {
        alignItems: 'center',
        borderRadius: 6,
        justifyContent: 'center',
        minWidth: 40,
        paddingHorizontal: 10,
        paddingVertical: 8,
    },
    buttonPressed: {
        opacity: 0.6,
    },
    buttonLabel: {
        fontFamily: 'Menlo',
        fontSize: 13,
    },
});
