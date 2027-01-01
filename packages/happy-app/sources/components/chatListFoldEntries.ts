import type { DecryptedSessionFold, Message } from '@/sync/typesMessage';

export type FoldPlaceholderItem = {
    kind: 'fold-placeholder';
    /** Stable list key (`fold:${fold.id}`). */
    id: string;
    fold: DecryptedSessionFold;
    createdAt: number;
    seq: number;
};

export type ChatListEntry = Message | FoldPlaceholderItem;

export function isFoldPlaceholderItem(entry: ChatListEntry): entry is FoldPlaceholderItem {
    return entry.kind === 'fold-placeholder';
}

export function foldPlaceholderKey(foldId: string): string {
    return `fold:${foldId}`;
}

export type MergedFoldEntriesResult = {
    /** Unified newest-first display entries (messages interleaved with unloaded fold placeholders). */
    entries: ChatListEntry[];
    /**
     * IDs of real visible messages whose seq falls inside an unloaded fold placeholder's
     * `[fromSeq, toSeq]` span. Their own `TurnHeader` should be suppressed because the
     * placeholder above them already renders the turn's header and fold line.
     */
    coveredByPlaceholderIds: ReadonlySet<string>;
};

/**
 * Merges unloaded `DecryptedSessionFold` placeholders into a newest-first `visibleMessages` array.
 *
 * Placement rule (visual top-to-bottom = oldest-to-newest, array order = newest-to-oldest):
 * - A fold placeholder always sits immediately ABOVE (older than) every visible message belonging
 *   to its `[fromSeq, toSeq]` span, and immediately BELOW (newer than) the user prompt that opened
 *   the turn.
 * - A tool-only turn with no visible messages inside `[fromSeq, toSeq]` is placed chronologically
 *   by `(anchorSeq, anchorCreatedAt)`.
 */
export function mergeFoldPlaceholdersIntoMessages(
    visibleMessages: readonly Message[],
    sessionFolds: Record<string, DecryptedSessionFold> | undefined,
): MergedFoldEntriesResult {
    const activeFolds = sessionFolds
        ? Object.values(sessionFolds).filter((fold) => fold.loadStatus !== 'loaded')
        : [];

    if (activeFolds.length === 0) {
        return {
            entries: visibleMessages as ChatListEntry[],
            coveredByPlaceholderIds: new Set<string>(),
        };
    }

    // Sort active folds newest-first by toSeq.
    activeFolds.sort((a, b) => b.toSeq - a.toSeq || b.fromSeq - a.fromSeq);

    const coveredByPlaceholderIds = new Set<string>();
    const placeholders: FoldPlaceholderItem[] = activeFolds.map((fold) => ({
        kind: 'fold-placeholder',
        id: foldPlaceholderKey(fold.id),
        fold,
        createdAt: fold.summary.anchorCreatedAt,
        seq: fold.anchorSeq,
    }));

    // Track which messages belong to an active fold so we can suppress duplicate TurnHeaders.
    for (const msg of visibleMessages) {
        if (typeof msg.seq !== 'number') continue;
        for (const fold of activeFolds) {
            if (msg.seq >= fold.fromSeq && msg.seq <= fold.toSeq) {
                coveredByPlaceholderIds.add(msg.id);
                break;
            }
        }
    }

    // Merge newest-first: emit each message, and emit any placeholder whose entire span is newer
    // than the next message (`msg.seq < placeholder.fold.fromSeq`, or fallback by createdAt when seq is null).
    const entries: ChatListEntry[] = [];
    let foldIdx = 0;

    for (let i = 0; i < visibleMessages.length; i++) {
        const msg = visibleMessages[i];
        while (foldIdx < placeholders.length) {
            const ph = placeholders[foldIdx];
            const msgIsOlderThanFold = typeof msg.seq === 'number'
                ? msg.seq < ph.fold.fromSeq
                : msg.createdAt < ph.createdAt;
            if (!msgIsOlderThanFold) break;
            entries.push(ph);
            foldIdx++;
        }
        entries.push(msg);
    }

    while (foldIdx < placeholders.length) {
        entries.push(placeholders[foldIdx++]);
    }

    return { entries, coveredByPlaceholderIds };
}
