import { getSendFileSharedFiles, isSendFileToolName, userPromptText } from 'happy-wire';
import {
    ASK_USER_QUESTION_TOOL,
    AskUserQuestionMessage,
    buildAskUserQuestionMessage,
    buildPreviewHtmlMessage,
    buildSentFilesMessage,
    MinimapMessage,
    normalizeAskUserQuestionAnswers,
    normalizePreviewHtmlToolName,
    PREVIEW_HTML_TOOL,
    PreviewHtmlMessage,
    SentFilesMessage,
    UserTextMessage,
} from './typesMessage';
import type { NormalizedMessage } from './typesRaw';

/** Initial seed caps per kind so first open stays fast and guarantees every kind is represented. */
export const MINIMAP_MAX_PROMPTS = 50;
export const MINIMAP_MAX_QUESTIONS = 50;
export const MINIMAP_MAX_PREVIEWS = 50;
export const MINIMAP_MAX_SENT_FILES = 50;

/** Scan budgets for initial seed (local offline cache and remote server). */
export const MINIMAP_MAX_LOCAL_SCAN = 5000;
export const MINIMAP_MAX_REMOTE_SCAN = 1500;
/** Largest page the v3 messages route serves. */
export const MINIMAP_REMOTE_PAGE = 500;

/** Scan budgets and caps for incremental "load older" pagination. */
export const MINIMAP_LOAD_MORE_LOCAL_SCAN = 1000;
export const MINIMAP_LOAD_MORE_REMOTE_SCAN = 1500;
export const MINIMAP_MAX_TOTAL_LANDMARKS = 900;
/** Minimum new landmarks to collect in one load-more step before stopping early. */
export const MINIMAP_LOAD_MORE_TARGET = 50;
/** Maximum landmarks surfaced in a single load-more step so growth stays smooth. */
export const MINIMAP_LOAD_MORE_STEP_MAX = 100;

export type MinimapMessagesResult = {
    messages: MinimapMessage[];
    hasMore: boolean;
};

/** A question or preview call seen while scanning, waiting for the scan so its answer can attach. */
export type MinimapPendingLandmark = {
    id: string;
    localId: string | null;
    createdAt: number;
    seq?: number | null;
    input: unknown;
    toolUseId: string | null;
};

/** Pruned tool-result entry: keeps only AskUserQuestion `answers` or a lightweight completion sentinel. */
export type MinimapToolResult = { answers: Record<string, string> } | true;

/**
 * Strip raw tool outputs (Bash/Read/Grep payloads) down to only what minimap builders read:
 * `{ answers }` for AskUserQuestion results, or `true` as a completion sentinel for `preview_html`.
 */
export function pruneMinimapToolResult(rawResult: unknown): MinimapToolResult {
    if (rawResult !== null && typeof rawResult === 'object' && !Array.isArray(rawResult) && 'answers' in rawResult) {
        const answers = normalizeAskUserQuestionAnswers((rawResult as { answers?: unknown }).answers);
        if (answers !== null) {
            return { answers };
        }
    }
    return true;
}

export type MinimapCollector = {
    prompts: UserTextMessage[];
    questions: MinimapPendingLandmark[];
    previews: MinimapPendingLandmark[];
    sentFiles: SentFilesMessage[];
    /** Newly discovered pruned tool results from this pass (delta only). */
    resultsByToolUseId: Map<string, MinimapToolResult>;
    /** Read-only fallback map of tool results carried over from earlier newer pages. */
    existingResults?: ReadonlyMap<string, MinimapToolResult>;
    /** Rows already collected in this pass, so duplicates add nothing. */
    seen: Set<string>;
};

export type MinimapKindCounts = {
    prompts: number;
    questions: number;
    previews: number;
    sentFiles: number;
};

/** Persistent per-session traversal state for the minimap (seed + incremental older pagination). */
export type MinimapSessionState = {
    headSignature: string;
    headMessages: MinimapMessage[];
    olderMessages: MinimapMessage[];
    overflowMessages: MinimapMessage[];
    resultsByToolUseId: Map<string, MinimapToolResult>;
    localNextBeforeSeq: number | null;
    localExhausted: boolean;
    lowestFullLocalSeq: number | null;
    remoteNextBeforeSeq: number | null;
    oldestSeq: number | null;
    sawFilteredPage: boolean;
    filteredExhausted: boolean;
    fullScanActive: boolean;
    fullScanNextBeforeSeq: number | null;
    fullScanDone: boolean;
    initialRemoteDone: boolean;
    remoteExhausted: boolean;
};

export function createMinimapCollector(
    existingResults?: ReadonlyMap<string, MinimapToolResult>,
): MinimapCollector {
    return {
        prompts: [],
        questions: [],
        previews: [],
        sentFiles: [],
        resultsByToolUseId: new Map(),
        existingResults,
        seen: new Set(),
    };
}

export function createMinimapSessionState(headSignature: string): MinimapSessionState {
    return {
        headSignature,
        headMessages: [],
        olderMessages: [],
        overflowMessages: [],
        resultsByToolUseId: new Map(),
        localNextBeforeSeq: null,
        localExhausted: false,
        lowestFullLocalSeq: null,
        remoteNextBeforeSeq: null,
        oldestSeq: null,
        sawFilteredPage: false,
        filteredExhausted: false,
        fullScanActive: false,
        fullScanNextBeforeSeq: null,
        fullScanDone: false,
        initialRemoteDone: false,
        remoteExhausted: false,
    };
}

export function minimapKindsFilled(collector: MinimapCollector): boolean {
    return collector.prompts.length >= MINIMAP_MAX_PROMPTS
        && collector.questions.length >= MINIMAP_MAX_QUESTIONS
        && collector.previews.length >= MINIMAP_MAX_PREVIEWS
        && collector.sentFiles.length >= MINIMAP_MAX_SENT_FILES;
}

export function minimapCounts(messages: readonly MinimapMessage[]): MinimapKindCounts {
    const counts: MinimapKindCounts = { prompts: 0, questions: 0, previews: 0, sentFiles: 0 };
    for (const message of messages) {
        if (message.kind === 'user-text') {
            counts.prompts += 1;
        } else if (message.kind === 'ask-user-question') {
            counts.questions += 1;
        } else if (message.kind === 'preview-html') {
            counts.previews += 1;
        } else {
            counts.sentFiles += 1;
        }
    }
    return counts;
}

export function minimapFilled(...groups: readonly (readonly MinimapMessage[])[]): boolean {
    let prompts = 0;
    let questions = 0;
    let previews = 0;
    let sentFiles = 0;
    for (const messages of groups) {
        const counts = minimapCounts(messages);
        prompts += counts.prompts;
        questions += counts.questions;
        previews += counts.previews;
        sentFiles += counts.sentFiles;
    }
    return prompts >= MINIMAP_MAX_PROMPTS
        && questions >= MINIMAP_MAX_QUESTIONS
        && previews >= MINIMAP_MAX_PREVIEWS
        && sentFiles >= MINIMAP_MAX_SENT_FILES;
}

export function collectMinimapMessage(
    collector: MinimapCollector,
    normalized: NormalizedMessage,
    seq: number | null,
    sentBy: string | null | undefined,
    sentByName: string | null | undefined,
): void {
    if (normalized.isSidechain || collector.seen.has(normalized.id)) {
        return;
    }
    collector.seen.add(normalized.id);
    if (normalized.role === 'user') {
        if (normalized.meta?.isCompactSummary || normalized.meta?.subsessionCallback) {
            return;
        }
        const hasImages = normalized.content.type === 'mixed' && (normalized.content.images?.length ?? 0) > 0;
        const hasAttachments = (normalized.meta?.attachments?.length ?? 0) > 0;
        const promptText = normalized.meta?.displayText ?? normalized.content.text;
        if (!hasImages && !hasAttachments && userPromptText(promptText) === null) {
            return;
        }
        collector.prompts.push({
            kind: 'user-text',
            id: normalized.id,
            localId: normalized.localId,
            createdAt: normalized.createdAt,
            seq,
            text: normalized.content.text,
            ...(normalized.meta?.displayText ? { displayText: normalized.meta.displayText } : {}),
            ...(normalized.content.type === 'mixed' ? { images: normalized.content.images } : {}),
            meta: normalized.meta,
            sentBy,
            sentByName,
        });
        return;
    }
    if (normalized.role !== 'agent') {
        return;
    }
    for (const content of normalized.content) {
        if (content.type === 'tool-call' && content.name === ASK_USER_QUESTION_TOOL) {
            collector.questions.push({
                id: normalized.id,
                localId: normalized.localId,
                createdAt: normalized.createdAt,
                seq,
                input: content.input,
                toolUseId: content.id ?? null,
            });
        } else if (content.type === 'tool-call' && normalizePreviewHtmlToolName(content.name) === PREVIEW_HTML_TOOL) {
            collector.previews.push({
                id: normalized.id,
                localId: normalized.localId,
                createdAt: normalized.createdAt,
                seq,
                input: content.input,
                toolUseId: content.id ?? null,
            });
        } else if (content.type === 'tool-call' && isSendFileToolName(content.name) && getSendFileSharedFiles(content.input).length > 0) {
            const built = buildSentFilesMessage({
                id: normalized.id,
                localId: normalized.localId,
                createdAt: normalized.createdAt,
                seq,
                input: content.input,
            });
            if (built) {
                collector.sentFiles.push(built);
            }
        } else if (content.type === 'tool-result' && content.tool_use_id) {
            collector.resultsByToolUseId.set(content.tool_use_id, pruneMinimapToolResult(content.content));
        }
    }
}

const bySeqThenCreatedAt = (a: MinimapMessage, b: MinimapMessage) =>
    (a.seq ?? 0) - (b.seq ?? 0) || a.createdAt - b.createdAt;

const byCreatedAtThenSeq = (a: MinimapMessage, b: MinimapMessage) =>
    a.createdAt - b.createdAt || (a.seq ?? 0) - (b.seq ?? 0);

function getCollectorToolResult(collector: MinimapCollector, toolUseId: string): MinimapToolResult | undefined {
    const local = collector.resultsByToolUseId.get(toolUseId);
    if (local !== undefined) {
        return local;
    }
    return collector.existingResults?.get(toolUseId);
}

function hasCollectorToolResult(collector: MinimapCollector, toolUseId: string): boolean {
    return collector.resultsByToolUseId.has(toolUseId)
        || (collector.existingResults?.has(toolUseId) ?? false);
}

function materializeCollectorKinds(collector: MinimapCollector): {
    prompts: UserTextMessage[];
    questions: AskUserQuestionMessage[];
    previews: PreviewHtmlMessage[];
    sentFiles: SentFilesMessage[];
} {
    const questions = collector.questions
        .map((pending) => buildAskUserQuestionMessage({
            id: pending.id,
            localId: pending.localId,
            createdAt: pending.createdAt,
            seq: pending.seq,
            input: pending.input,
            result: pending.toolUseId !== null ? getCollectorToolResult(collector, pending.toolUseId) : undefined,
        }))
        .filter((message): message is AskUserQuestionMessage => message !== null);

    const previews = collector.previews
        .map((pending) => buildPreviewHtmlMessage({
            id: pending.id,
            localId: pending.localId,
            createdAt: pending.createdAt,
            seq: pending.seq,
            input: pending.input,
            completed: pending.toolUseId !== null && hasCollectorToolResult(collector, pending.toolUseId),
        }))
        .filter((message): message is PreviewHtmlMessage => message !== null);

    return {
        prompts: [...collector.prompts],
        questions,
        previews,
        sentFiles: [...collector.sentFiles],
    };
}

/**
 * Seed-stage builder: keeps up to the remaining per-kind seed cap (default 50 each) in `seed`
 * and preserves all older landmarks in `overflow` (both oldest->newest) so nothing decrypted
 * during seeding is lost when the user later loads older landmarks.
 */
export function buildMinimapSeedAndOverflow(
    collector: MinimapCollector,
    existingCounts: MinimapKindCounts = { prompts: 0, questions: 0, previews: 0, sentFiles: 0 },
): { seed: MinimapMessage[]; overflow: MinimapMessage[] } {
    const { prompts, questions, previews, sentFiles } = materializeCollectorKinds(collector);

    const splitNewest = (items: MinimapMessage[], cap: number) => {
        const sorted = items.sort(bySeqThenCreatedAt);
        const keep = Math.max(0, cap);
        if (keep === 0) {
            return { kept: [] as MinimapMessage[], dropped: sorted };
        }
        if (sorted.length <= keep) {
            return { kept: sorted, dropped: [] as MinimapMessage[] };
        }
        const cut = sorted.length - keep;
        return {
            kept: sorted.slice(cut),
            dropped: sorted.slice(0, cut),
        };
    };

    const p = splitNewest(prompts, MINIMAP_MAX_PROMPTS - existingCounts.prompts);
    const q = splitNewest(questions, MINIMAP_MAX_QUESTIONS - existingCounts.questions);
    const v = splitNewest(previews, MINIMAP_MAX_PREVIEWS - existingCounts.previews);
    const f = splitNewest(sentFiles, MINIMAP_MAX_SENT_FILES - existingCounts.sentFiles);

    const seed = [...p.kept, ...q.kept, ...v.kept, ...f.kept].sort(bySeqThenCreatedAt);
    const overflow = [...p.dropped, ...q.dropped, ...v.dropped, ...f.dropped].sort(bySeqThenCreatedAt);
    return { seed, overflow };
}

/** Append-stage builder: keeps all landmarks without per-kind trimming so no category develops gaps. */
export function buildMinimapAppendMessages(collector: MinimapCollector): MinimapMessage[] {
    const { prompts, questions, previews, sentFiles } = materializeCollectorKinds(collector);
    return [...prompts, ...questions, ...previews, ...sentFiles].sort(bySeqThenCreatedAt);
}

/** Merge two landmark lists (first copy of each id wins), ordered oldest->newest. */
export function mergeMinimapMessages(
    primary: readonly MinimapMessage[],
    extra: readonly MinimapMessage[],
): MinimapMessage[] {
    const seen = new Set<string>();
    const merged: MinimapMessage[] = [];
    for (const message of primary) {
        if (seen.has(message.id)) continue;
        seen.add(message.id);
        merged.push(message);
    }
    for (const message of extra) {
        if (seen.has(message.id)) continue;
        seen.add(message.id);
        merged.push(message);
    }
    return merged.sort(byCreatedAtThenSeq);
}

/** Keep at most `maxTotal` newest landmarks (expects oldest->newest input). */
export function capMinimapMessagesTotal(
    messages: readonly MinimapMessage[],
    maxTotal: number = MINIMAP_MAX_TOTAL_LANDMARKS,
): MinimapMessage[] {
    if (messages.length <= maxTotal) {
        return [...messages];
    }
    return messages.slice(messages.length - maxTotal);
}

/** Current visible minimap landmarks for a session, capped at the total limit. */
export function getVisibleMinimapMessages(
    state: MinimapSessionState,
    maxTotal: number = MINIMAP_MAX_TOTAL_LANDMARKS,
): MinimapMessage[] {
    return capMinimapMessagesTotal(
        mergeMinimapMessages(state.headMessages, state.olderMessages),
        maxTotal,
    );
}

/** Merge new pruned tool-result entries into the session state's map. */
export function mergeToolResults(
    target: Map<string, MinimapToolResult>,
    source: ReadonlyMap<string, MinimapToolResult>,
): void {
    for (const [key, value] of source.entries()) {
        if (!target.has(key)) {
            target.set(key, value);
        }
    }
}

/**
 * Apply a fresh head local scan to an existing session state without regressing already-loaded
 * pagination depth when a new message bumps the local cache signature.
 */
export function applyHeadLocalScan(
    state: MinimapSessionState,
    params: {
        signature: string;
        seed: MinimapMessage[];
        overflow: MinimapMessage[];
        nextBeforeSeq: number | null;
        localExhausted: boolean;
        resultsByToolUseId: ReadonlyMap<string, MinimapToolResult>;
    },
): void {
    const prevHeadMessages = state.headMessages;
    state.headSignature = params.signature;
    state.headMessages = params.seed;
    mergeToolResults(state.resultsByToolUseId, params.resultsByToolUseId);

    if (state.olderMessages.length > 0 && prevHeadMessages.length > 0) {
        const newHeadIds = new Set(params.seed.map((m) => m.id));
        const displaced = prevHeadMessages.filter((m) => !newHeadIds.has(m.id));
        if (displaced.length > 0) {
            state.olderMessages = mergeMinimapMessages(state.olderMessages, displaced);
        }
    }

    const remoteAlreadyPastLocalHead = state.remoteExhausted
        || (state.remoteNextBeforeSeq !== null
            && params.nextBeforeSeq !== null
            && state.remoteNextBeforeSeq <= params.nextBeforeSeq);

    if (remoteAlreadyPastLocalHead) {
        const cursorCandidates: number[] = [];
        if (state.localNextBeforeSeq !== null) cursorCandidates.push(state.localNextBeforeSeq);
        if (state.remoteNextBeforeSeq !== null) cursorCandidates.push(state.remoteNextBeforeSeq);
        if (params.nextBeforeSeq !== null) cursorCandidates.push(params.nextBeforeSeq);
        if (cursorCandidates.length > 0) {
            state.localNextBeforeSeq = Math.min(...cursorCandidates);
        }
        state.localExhausted = true;
    } else if (state.localNextBeforeSeq === null) {
        state.localNextBeforeSeq = params.nextBeforeSeq;
        state.localExhausted = params.localExhausted;
    } else if (params.nextBeforeSeq !== null && params.nextBeforeSeq < state.localNextBeforeSeq) {
        state.localNextBeforeSeq = params.nextBeforeSeq;
        state.localExhausted = params.localExhausted;
    }

    if (params.nextBeforeSeq !== null) {
        if (state.lowestFullLocalSeq === null || params.nextBeforeSeq < state.lowestFullLocalSeq) {
            state.lowestFullLocalSeq = params.nextBeforeSeq;
        }
    }

    const visibleIds = new Set<string>();
    for (const m of state.headMessages) visibleIds.add(m.id);
    for (const m of state.olderMessages) visibleIds.add(m.id);
    state.overflowMessages = mergeMinimapMessages(state.overflowMessages, params.overflow)
        .filter((m) => !visibleIds.has(m.id));
}

/**
 * Release up to `maxCount` newest landmarks from `state.overflowMessages` into `state.olderMessages`
 * so pagination stays contiguous going backwards in time.
 */
export function popOverflowToOlder(
    state: MinimapSessionState,
    maxCount: number = MINIMAP_LOAD_MORE_STEP_MAX,
    maxTotal: number = MINIMAP_MAX_TOTAL_LANDMARKS,
): number {
    if (state.overflowMessages.length === 0 || maxCount <= 0) {
        return 0;
    }
    const visible = getVisibleMinimapMessages(state, maxTotal);
    const remainingCapacity = Math.max(0, maxTotal - visible.length);
    const take = Math.min(state.overflowMessages.length, maxCount, remainingCapacity);
    if (take <= 0) {
        return 0;
    }
    const cut = state.overflowMessages.length - take;
    const promoted = state.overflowMessages.slice(cut);
    state.overflowMessages = state.overflowMessages.slice(0, cut);
    state.olderMessages = mergeMinimapMessages(state.olderMessages, promoted);
    return promoted.length;
}

/**
 * Add newly discovered older landmarks from a load-more scan step: up to `remainingStepBudget`
 * newest landmarks go directly into `state.olderMessages` (respecting `maxTotal`), and any
 * remaining older landmarks from that page are stashed in `state.overflowMessages`.
 */
export function appendDiscoveredLandmarks(
    state: MinimapSessionState,
    discovered: readonly MinimapMessage[],
    remainingStepBudget: number,
    maxTotal: number = MINIMAP_MAX_TOTAL_LANDMARKS,
): number {
    if (discovered.length === 0) {
        return 0;
    }
    const existingIds = new Set<string>();
    for (const m of state.headMessages) existingIds.add(m.id);
    for (const m of state.olderMessages) existingIds.add(m.id);
    for (const m of state.overflowMessages) existingIds.add(m.id);

    const fresh = discovered
        .filter((m) => !existingIds.has(m.id))
        .sort(bySeqThenCreatedAt);
    if (fresh.length === 0) {
        return 0;
    }

    const visibleCount = getVisibleMinimapMessages(state, maxTotal).length;
    const remainingCapacity = Math.max(0, maxTotal - visibleCount);
    const surfaceCount = Math.min(fresh.length, Math.max(0, remainingStepBudget), remainingCapacity);

    if (surfaceCount > 0) {
        const cut = fresh.length - surfaceCount;
        const surfaced = fresh.slice(cut);
        const stashed = fresh.slice(0, cut);
        state.olderMessages = mergeMinimapMessages(state.olderMessages, surfaced);
        if (stashed.length > 0) {
            state.overflowMessages = mergeMinimapMessages(state.overflowMessages, stashed);
        }
        return surfaced.length;
    }

    if (remainingCapacity > 0) {
        state.overflowMessages = mergeMinimapMessages(state.overflowMessages, fresh);
    }
    return 0;
}

function getOldestMarkSeq(state: MinimapSessionState): number | null {
    let oldestMarkSeq: number | null = null;
    for (const group of [state.headMessages, state.olderMessages, state.overflowMessages]) {
        for (const message of group) {
            if (message.seq != null && (oldestMarkSeq === null || message.seq < oldestMarkSeq)) {
                oldestMarkSeq = message.seq;
            }
        }
    }
    return oldestMarkSeq;
}

/** Whether a legacy unmarked full scan is needed after the filtered `landmark=any` walk ends. */
export function shouldRunUnmarkedFullScan(state: MinimapSessionState): boolean {
    if (!state.sawFilteredPage || !state.filteredExhausted || state.fullScanDone) {
        return false;
    }
    if (state.oldestSeq === null) {
        return false;
    }
    if (state.lowestFullLocalSeq !== null && state.lowestFullLocalSeq <= state.oldestSeq) {
        return false;
    }
    if (state.remoteNextBeforeSeq !== null && state.remoteNextBeforeSeq <= state.oldestSeq) {
        return false;
    }
    const oldestMarkSeq = getOldestMarkSeq(state);
    return oldestMarkSeq === null || oldestMarkSeq > state.oldestSeq;
}

/**
 * Compute the starting `before_seq` cursor for the unmarked full-scan fallback so it starts
 * below the already-covered range (local full-scan coverage and `landmark=any` marked coverage)
 * instead of re-scanning from the newest message.
 */
export function getInitialFullScanBeforeSeq(state: MinimapSessionState): number | null {
    const candidates: number[] = [];
    const oldestMarkSeq = getOldestMarkSeq(state);
    if (oldestMarkSeq !== null) candidates.push(oldestMarkSeq);
    if (state.lowestFullLocalSeq !== null) candidates.push(state.lowestFullLocalSeq);
    if (state.remoteNextBeforeSeq !== null) candidates.push(state.remoteNextBeforeSeq);
    return candidates.length > 0 ? Math.min(...candidates) : null;
}

/** Synchronize local cursor downwards when remote scanning has already moved past it. */
export function advanceRemoteCursor(state: MinimapSessionState, pageMinSeq: number): void {
    state.remoteNextBeforeSeq = state.remoteNextBeforeSeq === null
        ? pageMinSeq
        : Math.min(state.remoteNextBeforeSeq, pageMinSeq);
    if (state.localNextBeforeSeq !== null && pageMinSeq <= state.localNextBeforeSeq) {
        state.localNextBeforeSeq = pageMinSeq;
    }
}

/** Whether more older landmarks may still exist and can be loaded. */
export function computeMinimapHasMore(
    state: MinimapSessionState,
    maxTotal: number = MINIMAP_MAX_TOTAL_LANDMARKS,
): boolean {
    const visibleCount = getVisibleMinimapMessages(state, maxTotal).length;
    if (visibleCount >= maxTotal) {
        return false;
    }
    return state.overflowMessages.length > 0 || !state.localExhausted || !state.remoteExhausted;
}
