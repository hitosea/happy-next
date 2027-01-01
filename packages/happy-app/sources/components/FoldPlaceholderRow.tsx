import * as React from 'react';
import { Platform, View } from 'react-native';
import type { FoldDelegatedTaskKind } from 'happy-wire';
import { StyleSheet } from 'react-native-unistyles';
import type { DecryptedSessionFold } from '@/sync/typesMessage';
import { layout } from './layout';
import { TurnHeader } from './TurnHeader';
import { delegatedLabel, foldHidesRunningDelegatedSummary } from './foldDelegated';
import { t } from '@/text';

export type PlaceholderDelegatedInfo = {
    label: string | null | undefined;
    kind?: FoldDelegatedTaskKind;
};

/**
 * Computes the active delegated task label and tool kind for a lazy fold placeholder by
 * intersecting the encrypted summary's `delegatedTasks` with currently active run/subsession IDs.
 */
export function resolvePlaceholderDelegated(
    fold: DecryptedSessionFold,
    activeRunIds: readonly string[],
): PlaceholderDelegatedInfo {
    const match = foldHidesRunningDelegatedSummary(fold.summary.delegatedTasks, activeRunIds);
    return {
        label: delegatedLabel(
            match,
            (name, total) => t('message.delegatedMore', { title: name, count: total }),
        ),
        kind: match?.kind,
    };
}

/**
 * Renders an unloaded settled turn's fold line using the decrypted summary metadata
 * without requiring its hidden process messages to be downloaded or decrypted first.
 */
export const FoldPlaceholderRow = React.memo((props: {
    fold: DecryptedSessionFold;
    delegated?: string | null;
    delegatedKind?: FoldDelegatedTaskKind;
    onExpand: (fold: DecryptedSessionFold) => void;
}) => {
    const { fold, delegated, delegatedKind, onExpand } = props;
    const handleToggle = React.useCallback(() => {
        onExpand(fold);
    }, [onExpand, fold]);

    const foldProps = React.useMemo(() => ({
        folded: true,
        steps: fold.summary.steps,
        delegated,
        delegatedKind,
        loading: fold.loadStatus === 'loading',
        errorText: fold.loadStatus === 'error' ? t('common.retry') : undefined,
        onToggle: handleToggle,
    }), [fold.summary.steps, delegated, delegatedKind, fold.loadStatus, handleToggle]);

    return (
        <View style={styles.messageContainer}>
            <View style={styles.messageContent}>
                <View style={styles.turnHeaderRow} {...(Platform.OS === 'web' ? ({ dataSet: { findIgnore: 'true' } } as any) : {})}>
                    <TurnHeader
                        startedAt={fold.summary.startedAt}
                        completedAt={fold.summary.completedAt}
                        fold={foldProps}
                        divide={fold.summary.hasAnswer}
                    />
                </View>
            </View>
        </View>
    );
});

const styles = StyleSheet.create(() => ({
    messageContainer: {
        flexDirection: 'row',
        justifyContent: 'center',
    },
    messageContent: {
        flexDirection: 'column',
        flexGrow: 1,
        flexBasis: 0,
        maxWidth: layout.maxWidth,
    },
    turnHeaderRow: {
        paddingHorizontal: 16,
    },
}));
