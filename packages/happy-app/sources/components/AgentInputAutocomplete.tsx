import * as React from 'react';
import { Pressable, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { FloatingOverlay } from './FloatingOverlay';
import { Text } from './StyledText';
import { Typography } from '@/constants/Typography';

interface AgentInputAutocompleteProps {
    suggestions: React.ReactElement[];
    sectionHeaders?: (string | undefined)[];
    selectedIndex?: number;
    onSelect: (index: number) => void;
    itemHeight: number;
}

const styles = StyleSheet.create((theme) => ({
    sectionHeader: {
        paddingHorizontal: 16,
        paddingTop: 8,
        paddingBottom: 4,
    },
    sectionHeaderFollowing: {
        paddingTop: 10,
    },
    sectionHeaderText: {
        fontSize: 11.5,
        lineHeight: 15,
        color: theme.colors.textSecondary,
        ...Typography.default('semiBold'),
    },
}));

export const AgentInputAutocomplete = React.memo((props: AgentInputAutocompleteProps) => {
    const { suggestions, sectionHeaders, selectedIndex = -1, onSelect, itemHeight } = props;
    const { theme } = useUnistyles();

    if (suggestions.length === 0) {
        return null;
    }

    return (
        <FloatingOverlay maxHeight={240} keyboardShouldPersistTaps="handled" selectedIndex={selectedIndex} itemHeight={itemHeight}>
            {suggestions.map((suggestion, index) => {
                const header = sectionHeaders?.[index];
                return (
                    <React.Fragment key={index}>
                        {header ? (
                            <View
                                style={[styles.sectionHeader, index > 0 && styles.sectionHeaderFollowing]}
                                pointerEvents="none"
                            >
                                <Text style={styles.sectionHeaderText}>{header}</Text>
                            </View>
                        ) : null}
                        <Pressable
                            onPress={() => onSelect(index)}
                            style={({ pressed }) => ({
                                height: itemHeight,
                                backgroundColor: pressed
                                    ? theme.colors.floatingOverlay.pressed
                                    : selectedIndex === index
                                        ? theme.colors.floatingOverlay.selected
                                        : 'transparent',
                            })}
                        >
                            {suggestion}
                        </Pressable>
                    </React.Fragment>
                );
            })}
        </FloatingOverlay>
    );
});