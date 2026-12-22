import * as React from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { FloatingOverlay } from './FloatingOverlay';

export const AUTOCOMPLETE_SECTION_HEADER_HEIGHT = 28;

interface AgentInputAutocompleteProps {
    suggestions: React.ReactElement[];
    sectionLabels?: (string | undefined)[];
    selectedIndex?: number;
    onSelect: (index: number) => void;
    itemHeight: number;
}

export const AgentInputAutocomplete = React.memo((props: AgentInputAutocompleteProps) => {
    const { suggestions, sectionLabels, selectedIndex = -1, onSelect, itemHeight } = props;
    const { theme } = useUnistyles();

    const itemOffsets = React.useMemo(() => {
        if (!sectionLabels || !sectionLabels.some(Boolean)) {
            return undefined;
        }
        const offsets: number[] = [];
        let y = 0;
        let lastSection: string | undefined;
        for (let i = 0; i < suggestions.length; i++) {
            const label = sectionLabels[i];
            if (label && label !== lastSection) {
                y += AUTOCOMPLETE_SECTION_HEADER_HEIGHT;
                lastSection = label;
            }
            offsets.push(y);
            y += itemHeight;
        }
        return offsets;
    }, [suggestions.length, sectionLabels, itemHeight]);

    if (suggestions.length === 0) {
        return null;
    }

    let lastRenderedSection: string | undefined;

    return (
        <FloatingOverlay
            maxHeight={240}
            keyboardShouldPersistTaps="handled"
            selectedIndex={selectedIndex}
            itemHeight={itemHeight}
            itemOffsets={itemOffsets}
        >
            {suggestions.map((suggestion, index) => {
                const sectionLabel = sectionLabels?.[index];
                const showSectionHeader = Boolean(sectionLabel && sectionLabel !== lastRenderedSection);
                if (sectionLabel) {
                    lastRenderedSection = sectionLabel;
                }
                return (
                    <React.Fragment key={suggestion.key ?? index}>
                        {showSectionHeader && (
                            <View style={[styles.sectionHeader, index > 0 && styles.sectionHeaderWithDivider]}>
                                <Text style={styles.sectionHeaderText} numberOfLines={1}>
                                    {sectionLabel}
                                </Text>
                            </View>
                        )}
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

const styles = StyleSheet.create((theme) => ({
    sectionHeader: {
        height: AUTOCOMPLETE_SECTION_HEADER_HEIGHT,
        paddingHorizontal: 16,
        justifyContent: 'center',
    },
    sectionHeaderWithDivider: {
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: theme.colors.divider,
    },
    sectionHeaderText: {
        fontSize: 11,
        fontWeight: '600',
        letterSpacing: 0.4,
        textTransform: 'uppercase',
        color: theme.colors.textSecondary,
        ...Typography.default('semiBold'),
    },
}));
