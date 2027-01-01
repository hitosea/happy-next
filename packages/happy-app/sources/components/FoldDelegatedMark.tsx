import * as React from 'react';
import { ActivityIndicator, View } from 'react-native';
import { Ionicons, MaterialCommunityIcons } from '@expo/vector-icons';
import type { FoldDelegatedTaskKind } from 'happy-wire';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { TextShimmer } from './TextShimmer';

/**
 * Renders the exact tool icon matching `formatMCPIcon` for the active delegated task kind,
 * falling back to `layers-outline` only for older fold summaries that predate `kind`.
 */
export function renderDelegatedTaskIcon(
    kind: FoldDelegatedTaskKind | undefined,
    size: number,
    color: string,
): React.ReactElement {
    switch (kind) {
        case 'exec':
            return <Ionicons name="terminal-outline" size={size} color={color} />;
        case 'transfer':
            return <Ionicons name="swap-horizontal-outline" size={size} color={color} />;
        case 'subsession':
            return <Ionicons name="git-branch-outline" size={size} color={color} />;
        case 'orchestrator':
            return <MaterialCommunityIcons name="robot-outline" size={size} color={color} />;
        default:
            return <Ionicons name="layers-outline" size={size} color={color} />;
    }
}

/**
 * What a folded line says at its far end when a delegated task it hides is still running: the
 * matching tool icon for that delegated task, and what the task was asked to do, the title carrying
 * the same band of light the line's snapshot has, or a spinner in its place when the call carried
 * no title. Only ever drawn where there is no snapshot.
 */
export const FoldDelegatedMark = React.memo((props: { label: string | null; kind?: FoldDelegatedTaskKind; showIcon?: boolean }) => {
    const { theme } = useUnistyles();
    const showIcon = props.showIcon ?? true;
    return (
        <View style={styles.row}>
            {showIcon && (
                <View style={styles.icon}>
                    {renderDelegatedTaskIcon(props.kind, 12, theme.colors.textSecondary)}
                </View>
            )}
            {props.label ? (
                <TextShimmer
                    style={styles.label}
                    baseColor={theme.colors.textSecondary}
                    highlightColor={theme.colors.text}
                >
                    {props.label}
                </TextShimmer>
            ) : (
                <ActivityIndicator size="small" color={theme.colors.textSecondary} style={styles.spinner} />
            )}
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    // The same slot as a snapshot: the far end, giving way before the line's own label does.
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        flexShrink: 1,
        minWidth: 0,
        marginLeft: 'auto',
        paddingLeft: 12,
    },
    icon: {
        width: 14,
        height: 14,
        flexShrink: 0,
        alignItems: 'center',
        justifyContent: 'center',
        opacity: 0.7,
        transform: [{ scale: 0.95 }],
    },
    label: {
        flexShrink: 1,
        minWidth: 0,
        fontSize: 12,
        color: theme.colors.textSecondary,
    },
    // Small enough not to change the height of the line.
    spinner: {
        transform: [{ scale: 0.6 }],
        height: 14,
    },
}));
