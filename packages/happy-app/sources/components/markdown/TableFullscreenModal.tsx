import * as React from 'react';
import { ScrollView, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { t } from '@/text';
import { FullscreenModalShell } from './FullscreenModalShell';

export type TableFullscreenModalProps = {
    visible: boolean;
    onClose: () => void;
    /** The rendered table grid; the modal supplies the full-screen scroll surface. */
    children: React.ReactNode;
};

/**
 * Full-screen reader for markdown tables. Uses the same toolbar as the Mermaid
 * viewer so expanding any message content feels like one feature.
 *
 * The table fills the available width: short tables get the extra width shared
 * between their columns, while a table wider than the screen keeps its natural
 * column widths and scrolls horizontally inside the frame.
 */
export const TableFullscreenModal = React.memo(function TableFullscreenModal({
    visible,
    onClose,
    children,
}: TableFullscreenModalProps) {
    const { theme } = useUnistyles();
    const insets = useSafeAreaInsets();

    return (
        <FullscreenModalShell
            visible={visible}
            title={t('markdown.tableTitle')}
            backgroundColor={theme.colors.surface}
            onClose={onClose}
        >
            <ScrollView
                style={styles.scroll}
                contentContainerStyle={[
                    styles.content,
                    {
                        paddingBottom: Math.max(insets.bottom, 16) + 16,
                        paddingLeft: Math.max(insets.left, 16),
                        paddingRight: Math.max(insets.right, 16),
                    },
                ]}
            >
                <View style={[styles.tableCard, { borderColor: theme.colors.divider }]}>
                    {children}
                </View>
            </ScrollView>
        </FullscreenModalShell>
    );
});

const styles = StyleSheet.create(() => ({
    scroll: {
        flex: 1,
    },
    content: {
        flexGrow: 1,
        justifyContent: 'center',
        paddingTop: 16,
    },
    tableCard: {
        alignSelf: 'stretch',
        borderWidth: 1,
        borderRadius: 10,
        overflow: 'hidden',
    },
}));
