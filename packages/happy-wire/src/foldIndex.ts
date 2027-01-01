import { z } from 'zod';

/**
 * Current schema version of fold index entries and encrypted fold summaries.
 * When folding rules change incompatibly, bump this version so older entries
 * safely fall back to full loading and get rebuilt.
 */
export const FOLD_INDEX_SCHEMA_VERSION = 1;

export const FoldDelegatedTaskKindSchema = z.enum(['exec', 'transfer', 'subsession', 'orchestrator']);
export type FoldDelegatedTaskKind = z.infer<typeof FoldDelegatedTaskKindSchema>;

export const FoldDelegatedTaskSchema = z.object({
    id: z.string().min(1),
    title: z.string().nullable(),
    kind: FoldDelegatedTaskKindSchema.optional(),
});
export type FoldDelegatedTask = z.infer<typeof FoldDelegatedTaskSchema>;

/**
 * Decrypted payload carried inside `SessionFoldIndexEntry.summaryCiphertext`.
 * Encrypted end-to-end with the session key so the server never sees step counts,
 * tool metadata, durations, or delegated task titles.
 */
export const FoldSummaryPayloadSchema = z.object({
    v: z.literal(FOLD_INDEX_SCHEMA_VERSION),
    steps: z.number().int().min(1),
    startedAt: z.number().int().nonnegative(),
    completedAt: z.number().int().nonnegative(),
    /** Timestamp of the oldest row in the folded turn, used to place the placeholder chronologically. */
    anchorCreatedAt: z.number().int().nonnegative(),
    /** Whether the folded turn keeps a visible answer/conclusion row below the fold line. */
    hasAnswer: z.boolean(),
    /** Whether any row inside [fromSeq, toSeq] remains visible while folded. */
    hasVisibleRows: z.boolean(),
    /** Delegated runs or subsessions spawned within this folded span, for live activity matching. */
    delegatedTasks: z.array(FoldDelegatedTaskSchema).optional(),
});
export type FoldSummaryPayload = z.infer<typeof FoldSummaryPayloadSchema>;

export const PutFoldIndexEntrySchema = z.object({
    fromSeq: z.number().int().min(0),
    toSeq: z.number().int().min(0),
    anchorSeq: z.number().int().min(0),
    visibleSeqs: z.array(z.number().int().min(0)).max(500),
    schemaVersion: z.number().int().min(1),
    summaryCiphertext: z.string().min(1).max(32_768),
});
export type PutFoldIndexEntry = z.infer<typeof PutFoldIndexEntrySchema>;

export const SessionFoldIndexEntrySchema = PutFoldIndexEntrySchema.extend({
    id: z.string().min(1),
});
export type SessionFoldIndexEntry = z.infer<typeof SessionFoldIndexEntrySchema>;

export const PutFoldIndexBodySchema = z.object({
    entries: z.array(PutFoldIndexEntrySchema).min(1).max(200),
});
export type PutFoldIndexBody = z.infer<typeof PutFoldIndexBodySchema>;

export const FoldLocateResponseSchema = z.object({
    fold: SessionFoldIndexEntrySchema.nullable(),
    targetSeq: z.number().int().min(0).nullable(),
    isHidden: z.boolean(),
});
export type FoldLocateResponse = z.infer<typeof FoldLocateResponseSchema>;

export const MessageViewModeSchema = z.enum(['full', 'folded']);
export type MessageViewMode = z.infer<typeof MessageViewModeSchema>;

/** Deterministic fold identifier derived from its inclusive seq bounds. */
export function foldIndexEntryId(fromSeq: number, toSeq: number): string {
    return `${fromSeq}-${toSeq}`;
}

/** Filters seqs to [fromSeq, toSeq], deduplicates, and sorts ascending. */
export function normalizeVisibleSeqs(fromSeq: number, toSeq: number, seqs: readonly number[]): number[] {
    const unique = new Set<number>();
    for (const seq of seqs) {
        if (Number.isInteger(seq) && seq >= fromSeq && seq <= toSeq) {
            unique.add(seq);
        }
    }
    return Array.from(unique).sort((a, b) => a - b);
}

/**
 * Validates that every entry has valid bounds (`fromSeq <= anchorSeq <= toSeq`),
 * that all `visibleSeqs` lie within `[fromSeq, toSeq]`, and that no two entries overlap.
 * Returns normalized entries sorted ascending by `fromSeq`, or an error string.
 */
export function validateFoldIndexEntries(
    entries: readonly PutFoldIndexEntry[],
): { ok: true; entries: PutFoldIndexEntry[] } | { ok: false; error: string } {
    if (entries.length === 0) {
        return { ok: false, error: 'entries must not be empty' };
    }

    const normalized: PutFoldIndexEntry[] = [];
    for (const entry of entries) {
        if (entry.fromSeq > entry.toSeq) {
            return { ok: false, error: `Invalid range: fromSeq (${entry.fromSeq}) > toSeq (${entry.toSeq})` };
        }
        if (entry.anchorSeq < entry.fromSeq || entry.anchorSeq > entry.toSeq) {
            return { ok: false, error: `anchorSeq (${entry.anchorSeq}) outside [${entry.fromSeq}, ${entry.toSeq}]` };
        }
        for (const seq of entry.visibleSeqs) {
            if (seq < entry.fromSeq || seq > entry.toSeq) {
                return { ok: false, error: `visibleSeq (${seq}) outside [${entry.fromSeq}, ${entry.toSeq}]` };
            }
        }
        normalized.push({
            ...entry,
            visibleSeqs: normalizeVisibleSeqs(entry.fromSeq, entry.toSeq, entry.visibleSeqs),
        });
    }

    normalized.sort((a, b) => a.fromSeq - b.fromSeq || a.toSeq - b.toSeq);
    for (let i = 1; i < normalized.length; i++) {
        const prev = normalized[i - 1];
        const curr = normalized[i];
        if (curr.fromSeq <= prev.toSeq) {
            return {
                ok: false,
                error: `Overlapping fold ranges: [${prev.fromSeq}, ${prev.toSeq}] and [${curr.fromSeq}, ${curr.toSeq}]`,
            };
        }
    }

    return { ok: true, entries: normalized };
}

/** Whether `seq` is hidden when rendering `fold` in collapsed view. */
export function isSeqHiddenByFold(fold: Pick<SessionFoldIndexEntry, 'fromSeq' | 'toSeq' | 'visibleSeqs'>, seq: number): boolean {
    if (seq < fold.fromSeq || seq > fold.toSeq) return false;
    return !fold.visibleSeqs.includes(seq);
}
