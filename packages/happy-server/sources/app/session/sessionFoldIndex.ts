import { db } from "@/storage/db";
import {
    FOLD_INDEX_SCHEMA_VERSION,
    foldIndexEntryId,
    isSeqHiddenByFold,
    validateFoldIndexEntries,
    type FoldLocateResponse,
    type PutFoldIndexEntry,
    type SessionFoldIndexEntry,
} from "happy-wire";

const FOLD_INDEX_SELECT = {
    fromSeq: true,
    toSeq: true,
    anchorSeq: true,
    visibleSeqs: true,
    schemaVersion: true,
    summaryCiphertext: true,
} as const;

export const SESSION_MESSAGE_SELECT = {
    id: true,
    seq: true,
    content: true,
    localId: true,
    sentBy: true,
    sentByName: true,
    landmark: true,
    deliveryIssue: {
        select: {
            status: true,
            reason: true,
        },
    },
    createdAt: true,
    updatedAt: true,
} as const;

/** Caps candidate fold indexes fetched per page to avoid huge OR gap queries and over-fetching visible rows. */
const MAX_CANDIDATE_FOLDS_PER_PAGE = 50;

export type FoldIndexRow = {
    id: string;
    sessionId: string;
    fromSeq: number;
    toSeq: number;
    anchorSeq: number;
    visibleSeqs: number[];
    schemaVersion: number;
    summaryCiphertext: string;
};

export function toFoldIndexEntry(row: Pick<FoldIndexRow, "fromSeq" | "toSeq" | "anchorSeq" | "visibleSeqs" | "schemaVersion" | "summaryCiphertext">): SessionFoldIndexEntry {
    return {
        id: foldIndexEntryId(row.fromSeq, row.toSeq),
        fromSeq: row.fromSeq,
        toSeq: row.toSeq,
        anchorSeq: row.anchorSeq,
        visibleSeqs: row.visibleSeqs,
        schemaVersion: row.schemaVersion,
        summaryCiphertext: row.summaryCiphertext,
    };
}

/**
 * Parses a deterministic fold id (`"${fromSeq}-${toSeq}"`) into its inclusive seq bounds,
 * or returns null when the string is not in that format (e.g. a database cuid).
 */
export function parseFoldIndexId(foldId: string): { fromSeq: number; toSeq: number } | null {
    const match = /^(\d+)-(\d+)$/.exec(foldId);
    if (!match) return null;
    const fromSeq = Number(match[1]);
    const toSeq = Number(match[2]);
    if (!Number.isSafeInteger(fromSeq) || !Number.isSafeInteger(toSeq) || fromSeq > toSeq) {
        return null;
    }
    return { fromSeq, toSeq };
}

/**
 * Atomically replaces any overlapping fold index entries for `sessionId` with the validated batch.
 */
export async function upsertSessionFoldIndexes(
    sessionId: string,
    rawEntries: readonly PutFoldIndexEntry[],
): Promise<{ ok: true; entries: SessionFoldIndexEntry[] } | { ok: false; error: string }> {
    const validated = validateFoldIndexEntries(rawEntries);
    if (!validated.ok) {
        return validated;
    }

    const saved = await db.$transaction(async (tx) => {
        await tx.sessionFoldIndex.deleteMany({
            where: {
                sessionId,
                OR: validated.entries.map((entry) => ({
                    fromSeq: { lte: entry.toSeq },
                    toSeq: { gte: entry.fromSeq },
                })),
            },
        });

        const created: SessionFoldIndexEntry[] = [];
        for (const entry of validated.entries) {
            const row = await tx.sessionFoldIndex.create({
                data: {
                    sessionId,
                    fromSeq: entry.fromSeq,
                    toSeq: entry.toSeq,
                    anchorSeq: entry.anchorSeq,
                    visibleSeqs: entry.visibleSeqs,
                    schemaVersion: entry.schemaVersion,
                    summaryCiphertext: entry.summaryCiphertext,
                },
                select: FOLD_INDEX_SELECT,
            });
            created.push(toFoldIndexEntry(row));
        }
        return created;
    });

    return { ok: true, entries: saved };
}

export async function findSessionFoldById(sessionId: string, foldId: string): Promise<SessionFoldIndexEntry | null> {
    const parsed = parseFoldIndexId(foldId);
    const row = await db.sessionFoldIndex.findFirst({
        where: parsed
            ? { sessionId, fromSeq: parsed.fromSeq, toSeq: parsed.toSeq }
            : { sessionId, id: foldId },
        select: FOLD_INDEX_SELECT,
    });

    return row ? toFoldIndexEntry(row) : null;
}

export async function locateSessionFold(params: {
    sessionId: string;
    seq?: number;
    messageId?: string;
    schemaVersion?: number;
}): Promise<FoldLocateResponse> {
    const { sessionId, messageId } = params;
    const schemaVersion = params.schemaVersion ?? FOLD_INDEX_SCHEMA_VERSION;
    let targetSeq = params.seq ?? null;

    if (targetSeq === null && messageId) {
        const message = await db.sessionMessage.findFirst({
            where: { sessionId, id: messageId },
            select: { seq: true },
        });
        targetSeq = message?.seq ?? null;
    }

    if (targetSeq === null) {
        return { fold: null, targetSeq: null, isHidden: false };
    }

    const row = await db.sessionFoldIndex.findFirst({
        where: {
            sessionId,
            schemaVersion,
            fromSeq: { lte: targetSeq },
            toSeq: { gte: targetSeq },
        },
        select: FOLD_INDEX_SELECT,
    });

    if (!row) {
        return { fold: null, targetSeq, isHidden: false };
    }

    const fold = toFoldIndexEntry(row);
    return {
        fold,
        targetSeq,
        isHidden: isSeqHiddenByFold(fold, targetSeq),
    };
}

export type FoldedPageMessage = {
    id: string;
    seq: number;
    content: unknown;
    localId: string | null;
    sentBy: string | null;
    sentByName: string | null;
    landmark: string | null;
    deliveryIssue?: {
        status: "waiting" | "error";
        reason: string | null;
    } | null;
    createdAt: Date;
    updatedAt: Date;
};

export type FoldedMessagesPageResult = {
    messages: FoldedPageMessage[];
    folds: SessionFoldIndexEntry[];
    hasMore: boolean;
    oldestSeq: number | null;
    /** Lower seq bound covered by this page (next `before_seq` cursor for older paging). */
    nextBeforeSeq: number | null;
};

/**
 * Fetches one backward page in collapsed view (`view=folded`):
 * - Only folds completely below `beforeSeq` (`toSeq < beforeSeq`) are collapsed so a turn
 *   straddling the cursor boundary is never split into half-loaded / half-folded rows.
 * - Gaps outside folds (prompts, unindexed legacy history, straddling turns) are fetched in one
 *   batched query; visible rows inside selected folds are fetched in one batched `seq IN (...)` query.
 * - Budgets `limit` by rendered display units (visible messages + fold placeholders) so a single
 *   heavy turn with hundreds of hidden tool rows never exhausts the page.
 */
export async function fetchFoldedMessagesPage(params: {
    sessionId: string;
    beforeSeq?: number;
    limit: number;
    schemaVersion?: number;
}): Promise<FoldedMessagesPageResult> {
    const { sessionId, beforeSeq, limit } = params;
    const schemaVersion = params.schemaVersion ?? FOLD_INDEX_SCHEMA_VERSION;

    const candidateTake = Math.min(limit, MAX_CANDIDATE_FOLDS_PER_PAGE);
    const [candidateFoldRows, oldestMessage] = await Promise.all([
        db.sessionFoldIndex.findMany({
            where: {
                sessionId,
                schemaVersion,
                ...(beforeSeq !== undefined ? { toSeq: { lt: beforeSeq } } : {}),
            },
            orderBy: { toSeq: "desc" },
            take: candidateTake,
            select: FOLD_INDEX_SELECT,
        }),
        db.sessionMessage.findFirst({
            where: { sessionId },
            orderBy: { seq: "asc" },
            select: { seq: true },
        }),
    ]);

    const oldestSeq = oldestMessage?.seq ?? null;

    // No fold indexes below the cursor: fall back to standard full backward pagination.
    if (candidateFoldRows.length === 0) {
        const rows = await db.sessionMessage.findMany({
            where: {
                sessionId,
                ...(beforeSeq !== undefined ? { seq: { lt: beforeSeq } } : {}),
            },
            orderBy: { seq: "desc" },
            take: limit + 1,
            select: SESSION_MESSAGE_SELECT,
        });
        const hasMore = rows.length > limit;
        const page = hasMore ? rows.slice(0, limit) : rows;
        const nextBeforeSeq = page.length > 0 ? page[page.length - 1].seq : null;
        return {
            messages: page,
            folds: [],
            hasMore,
            oldestSeq,
            nextBeforeSeq,
        };
    }

    const candidateFolds = candidateFoldRows.map(toFoldIndexEntry);

    // Build gap filters between consecutive candidate folds (descending order).
    // Any fold crossing `beforeSeq` was excluded above, so the top gap naturally includes it in full.
    const gapRanges: Array<{ gt: number; lt?: number }> = [];
    let upperBound = beforeSeq;
    const allVisibleSeqs = new Set<number>();

    for (const fold of candidateFolds) {
        if (upperBound === undefined || fold.toSeq + 1 < upperBound) {
            gapRanges.push({
                gt: fold.toSeq,
                ...(upperBound !== undefined ? { lt: upperBound } : {}),
            });
        }
        for (const seq of fold.visibleSeqs) {
            allVisibleSeqs.add(seq);
        }
        upperBound = fold.fromSeq;
    }

    const [gapMessages, visibleMessages] = await Promise.all([
        gapRanges.length > 0
            ? db.sessionMessage.findMany({
                where: {
                    sessionId,
                    OR: gapRanges.map((range) => ({
                        seq: {
                            gt: range.gt,
                            ...(range.lt !== undefined ? { lt: range.lt } : {}),
                        },
                    })),
                },
                orderBy: { seq: "desc" },
                take: limit + 1,
                select: SESSION_MESSAGE_SELECT,
            })
            : Promise.resolve([] as FoldedPageMessage[]),
        allVisibleSeqs.size > 0
            ? db.sessionMessage.findMany({
                where: {
                    sessionId,
                    seq: { in: Array.from(allVisibleSeqs) },
                },
                orderBy: { seq: "desc" },
                select: SESSION_MESSAGE_SELECT,
            })
            : Promise.resolve([] as FoldedPageMessage[]),
    ]);

    const visibleBySeq = new Map<number, FoldedPageMessage>();
    for (const msg of visibleMessages) {
        visibleBySeq.set(msg.seq, msg);
    }

    const selectedMessages: FoldedPageMessage[] = [];
    const selectedFolds: SessionFoldIndexEntry[] = [];
    let gapCursor = 0;
    let usedUnits = 0;
    let truncated = false;
    let floorSeq: number | null = null;

    const pushFloor = (seq: number) => {
        floorSeq = floorSeq === null ? seq : Math.min(floorSeq, seq);
    };

    for (const fold of candidateFolds) {
        // 1. Drain gap messages strictly newer than this fold (`seq > fold.toSeq`).
        while (gapCursor < gapMessages.length && gapMessages[gapCursor].seq > fold.toSeq) {
            if (usedUnits >= limit) {
                truncated = true;
                break;
            }
            const msg = gapMessages[gapCursor++];
            selectedMessages.push(msg);
            pushFloor(msg.seq);
            usedUnits += 1;
        }
        if (truncated) break;

        // 2. Include this fold and its visible messages if budget allows (or always if page is empty).
        const foldVisibleMsgs: FoldedPageMessage[] = [];
        for (let i = fold.visibleSeqs.length - 1; i >= 0; i--) {
            const msg = visibleBySeq.get(fold.visibleSeqs[i]);
            if (msg) foldVisibleMsgs.push(msg);
        }
        const foldCost = 1 + foldVisibleMsgs.length;
        if (usedUnits > 0 && usedUnits + foldCost > limit) {
            truncated = true;
            break;
        }

        selectedFolds.push(fold);
        for (const msg of foldVisibleMsgs) {
            selectedMessages.push(msg);
        }
        pushFloor(fold.fromSeq);
        usedUnits += foldCost;
    }

    // 3. If all candidate folds fit with budget left, fetch older unindexed tail messages below floorSeq.
    if (!truncated && usedUnits < limit && floorSeq !== null) {
        const remaining = limit - usedUnits;
        const tailRows = await db.sessionMessage.findMany({
            where: {
                sessionId,
                seq: { lt: floorSeq },
            },
            orderBy: { seq: "desc" },
            take: remaining + 1,
            select: SESSION_MESSAGE_SELECT,
        });
        if (tailRows.length > remaining) {
            truncated = true;
        }
        const keptTail = tailRows.length > remaining ? tailRows.slice(0, remaining) : tailRows;
        for (const msg of keptTail) {
            selectedMessages.push(msg);
            pushFloor(msg.seq);
        }
    }

    selectedMessages.sort((a, b) => b.seq - a.seq);

    const hasMore = truncated || (oldestSeq !== null && floorSeq !== null && floorSeq > oldestSeq);

    return {
        messages: selectedMessages,
        folds: selectedFolds,
        hasMore,
        oldestSeq,
        nextBeforeSeq: floorSeq,
    };
}
