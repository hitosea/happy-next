import * as React from 'react';
import { Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { CROSS_MACHINE_ACTIONS, type CrossMachineAction } from 'happy-wire';
import { Typography } from '@/constants/Typography';
import {
    getCrossMachineActionColors,
    getCrossMachineActionIcon,
    getCrossMachineActionLabel,
} from './crossMachineMeta';

export interface ActionSegmentedControlProps {
    value: CrossMachineAction;
    onChange: (next: CrossMachineAction) => void;
}

/**
 * Flush 3-column horizontal action selector designed to sit directly inside an `ItemGroup`
 * without nested card-in-card chrome.
 */
export const ActionSegmentedControl = React.memo<ActionSegmentedControlProps>(({
    value,
    onChange,
}) => {
    const { theme } = useUnistyles();

    return (
        <View style={styles.row}>
            {CROSS_MACHINE_ACTIONS.map((option, index) => {
                const active = value === option;
                const prevActive = index > 0 && CROSS_MACHINE_ACTIONS[index - 1] === value;
                const hideDivider = active || prevActive;
                const colors = getCrossMachineActionColors(option, theme.dark);
                return (
                    <React.Fragment key={option}>
                        {index > 0 && (
                            <View style={[styles.divider, hideDivider && styles.dividerHidden]} />
                        )}
                        <Pressable
                            accessibilityRole="button"
                            accessibilityState={{ selected: active }}
                            onPress={() => onChange(option)}
                            style={({ pressed }) => [
                                styles.cell,
                                active && { backgroundColor: colors.bg },
                                pressed && !active && styles.cellPressed,
                            ]}
                        >
                            <Ionicons
                                name={getCrossMachineActionIcon(option)}
                                size={18}
                                color={active ? colors.fg : theme.colors.textSecondary}
                            />
                            <Text
                                style={[
                                    styles.label,
                                    active && { color: colors.fg, fontWeight: '600' },
                                ]}
                                numberOfLines={1}
                            >
                                {getCrossMachineActionLabel(option)}
                            </Text>
                        </Pressable>
                    </React.Fragment>
                );
            })}
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    row: {
        flexDirection: 'row',
        alignItems: 'stretch',
        backgroundColor: theme.colors.surface,
    },
    divider: {
        width: StyleSheet.hairlineWidth,
        backgroundColor: theme.colors.divider,
        marginVertical: 10,
    },
    dividerHidden: {
        backgroundColor: 'transparent',
    },
    cell: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        paddingVertical: 14,
        paddingHorizontal: 8,
    },
    cellPressed: {
        backgroundColor: theme.colors.surfacePressedOverlay,
    },
    label: {
        ...Typography.default(),
        fontSize: 15,
        color: theme.colors.textSecondary,
    },
}));
