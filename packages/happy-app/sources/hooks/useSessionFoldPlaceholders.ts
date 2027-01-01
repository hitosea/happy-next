import * as React from 'react';
import type { FoldLocateResponse } from 'happy-wire';
import { storage, useSessionFolds } from '@/sync/storage';
import { sync } from '@/sync/sync';
import type { DecryptedSessionFold, Message, MessageJumpTarget } from '@/sync/typesMessage';
import type { TurnProcess } from '@/components/messageTurnTiming';
import { mergeFoldPlaceholdersIntoMessages, type ChatListEntry } from '@/components/chatListFoldEntries';

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

export type SessionFoldPlaceholdersState = {
    displayEntries: ChatListEntry[];
    coveredByPlaceholderIds: ReadonlySet<string>;
    /**
     * Header IDs belonging to remote folds that the user tapped to expand.
     * Passed straight into `useTurnFolding({ autoOpenHeaderIds })` so the turn opens in the
     * exact same render frame that its hydrated messages arrive (zero double-commit jump).
     */
    autoOpenHeaderIds: ReadonlySet<string>;
    handleExpandRemoteFold: (fold: DecryptedSessionFold) => void;
};

/**
 * Shared hook for Web and Native chat lists:
 * - Interleaves unloaded fold placeholders into `visibleMessages`
 * - Tracks user-tapped remote folds synchronously so hydrated turns open in a single commit
 * - Hydrates all unloaded folds automatically when `foldTurnProcess` is disabled
 */
export function useSessionFoldPlaceholders(params: {
    sessionId: string;
    visibleMessages: readonly Message[];
    messageById: ReadonlyMap<string, Message>;
    foldById: ReadonlyMap<string, TurnProcess>;
    foldTurnProcess: boolean;
    /** Optional callback invoked immediately when the user taps a remote fold placeholder (e.g. to capture scroll anchor). */
    onBeforeExpandRemoteFold?: (fold: DecryptedSessionFold) => void;
    /** Optional callback invoked when a remote fold expand request fails so callers can clear pending anchors. */
    onExpandRemoteFoldFailed?: (fold: DecryptedSessionFold) => void;
}): SessionFoldPlaceholdersState {
    const {
        sessionId,
        visibleMessages,
        messageById,
        foldById,
        foldTurnProcess,
        onBeforeExpandRemoteFold,
        onExpandRemoteFoldFailed,
    } = params;
    const sessionFolds = useSessionFolds(sessionId);

    const merged = React.useMemo(
        () => mergeFoldPlaceholdersIntoMessages(visibleMessages, sessionFolds),
        [visibleMessages, sessionFolds],
    );

    const [openedRemoteRanges, setOpenedRemoteRanges] = React.useState<ReadonlyArray<{ id: string; fromSeq: number; toSeq: number }>>([]);

    const callbacksRef = React.useRef({ onBeforeExpandRemoteFold, onExpandRemoteFoldFailed });
    callbacksRef.current = { onBeforeExpandRemoteFold, onExpandRemoteFoldFailed };

    const handleExpandRemoteFold = React.useCallback((fold: DecryptedSessionFold) => {
        callbacksRef.current.onBeforeExpandRemoteFold?.(fold);
        setOpenedRemoteRanges((prev) => (
            prev.some((r) => r.id === fold.id)
                ? prev
                : [...prev, { id: fold.id, fromSeq: fold.fromSeq, toSeq: fold.toSeq }]
        ));
        void sync.expandFold(sessionId, fold.id).then((ok) => {
            if (!ok) {
                callbacksRef.current.onExpandRemoteFoldFailed?.(fold);
                setOpenedRemoteRanges((prev) => prev.filter((r) => r.id !== fold.id));
            }
        });
    }, [sessionId]);

    // Synchronously compute which loaded turns correspond to remote folds the user tapped open,
    // so `useTurnFolding` resolves them as open in the SAME commit their messages land.
    const autoOpenHeaderIds = React.useMemo<ReadonlySet<string>>(() => {
        if (openedRemoteRanges.length === 0 || foldById.size === 0) return EMPTY_STRING_SET;
        let matched: Set<string> | null = null;
        for (const headerId of foldById.keys()) {
            const msg = messageById.get(headerId);
            if (!msg || typeof msg.seq !== 'number') continue;
            for (const range of openedRemoteRanges) {
                if (msg.seq >= range.fromSeq && msg.seq <= range.toSeq) {
                    matched ??= new Set<string>();
                    matched.add(headerId);
                    break;
                }
            }
        }
        return matched ?? EMPTY_STRING_SET;
    }, [openedRemoteRanges, foldById, messageById]);

    React.useEffect(() => {
        if (foldTurnProcess) return;
        const hasPending = Object.values(sessionFolds).some((fold) => fold.loadStatus !== 'loaded');
        if (hasPending) {
            void sync.expandAllPendingFolds(sessionId);
        }
    }, [foldTurnProcess, sessionFolds, sessionId]);

    return {
        displayEntries: merged.entries,
        coveredByPlaceholderIds: merged.coveredByPlaceholderIds,
        autoOpenHeaderIds,
        handleExpandRemoteFold,
    };
}

/**
 * Checks whether `target` sits inside an unloaded fold in the current session state (using either
 * a server `locateMessageFold` response or `target.seq` bounds) and hydrates only that fold.
 * Returns true if a fold was hydrated.
 */
export async function hydrateCoveringFoldForJump(
    sessionId: string,
    target: MessageJumpTarget,
    locatedFold: FoldLocateResponse | null,
): Promise<boolean> {
    const state = storage.getState().sessionMessages[sessionId];
    const folds = state?.folds;
    if (!folds) return false;

    let targetFold: DecryptedSessionFold | undefined;
    if (locatedFold?.fold && locatedFold.isHidden) {
        const candidate = folds[locatedFold.fold.id];
        if (candidate && candidate.loadStatus !== 'loaded') {
            targetFold = candidate;
        }
    }

    if (!targetFold && typeof target.seq === 'number') {
        targetFold = Object.values(folds).find(
            (f) => f.loadStatus !== 'loaded' && target.seq! >= f.fromSeq && target.seq! <= f.toSeq,
        );
    }

    if (!targetFold) return false;
    await sync.expandFold(sessionId, targetFold.id);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    return true;
}
