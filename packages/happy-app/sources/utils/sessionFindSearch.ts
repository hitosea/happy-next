import { countMessageSubstringMatches, visibleMessageSearchText } from 'happy-wire';
import { shouldHideMessageInChatList } from '@/components/chatListVisibility';
import { userTextPresentation } from '@/components/messageCollapse';
import { resolveUserMessageDisplay } from '@/components/peerMessageDisplay';
import type { CachedMessageSearchMatch } from '@/sync/messagesStore/cachedMessageSearch';
import type { Message, ToolCall } from '@/sync/typesMessage';
import type { SessionFindViewportSnapshot } from './sessionFindTypes';

export interface SessionFindMessageHit {
    messageId: string;
    seq: number | null;
    localId: string | null;
    createdAt: number;
    matchCount: number;
    isLoaded: boolean;
    /** True when the row renders as a single collapsed summary card (>20k chars), so DOM has no inline occurrences. */
    collapsedRowOnly?: boolean;
}

export interface SessionFindOccurrence {
    messageId: string;
    seq: number | null;
    localId: string | null;
    occurrenceInMessage: number;
    isLoaded: boolean;
    collapsedRowOnly?: boolean;
}

export interface SessionFindActiveTarget {
    messageId: string;
    seq?: number | null;
    localId?: string | null;
    occurrenceInMessage: number;
    collapsedRowOnly?: boolean;
}

const TOOL_INPUT_TEXT_KEYS = ['file_path', 'path', 'command', 'pattern', 'query', 'url', 'description'] as const;
// Tool subtitles render with `numberOfLines={1}` (`white-space: nowrap; text-overflow: ellipsis`);
// capping pre-estimated tool text to the visible single-line prefix prevents multiline heredoc scripts
// from producing invisible phantom match counts before a row mounts.
const MAX_TOOL_SINGLE_LINE_CHARS = 110;

function singleLinePreview(raw: string): string {
    const firstLine = raw.split(/\r?\n/, 1)[0]?.replace(/\s+/g, ' ').trim() ?? '';
    if (!firstLine) return '';
    return firstLine.length > MAX_TOOL_SINGLE_LINE_CHARS
        ? firstLine.slice(0, MAX_TOOL_SINGLE_LINE_CHARS)
        : firstLine;
}

function extractToolFindText(tool: ToolCall, headlineOf?: (tool: ToolCall) => string | null): string {
    const parts: string[] = [];
    const rawHeadline = headlineOf?.(tool)?.trim() || tool.name?.trim() || '';
    const headline = singleLinePreview(rawHeadline);
    if (headline) parts.push(headline);
    if (tool.description) {
        const desc = singleLinePreview(tool.description);
        if (desc && !headline.includes(desc)) {
            parts.push(desc);
        }
    }
    const input = tool.input;
    if (input && typeof input === 'object') {
        for (const key of TOOL_INPUT_TEXT_KEYS) {
            const val = (input as Record<string, unknown>)[key];
            if (typeof val === 'string' && val.trim()) {
                const preview = singleLinePreview(val);
                if (preview && !parts.some((existing) => existing.includes(preview))) {
                    parts.push(preview);
                }
            }
        }
    }
    return parts.join('\n');
}

export function extractLoadedMessageFindText(
    message: Message,
    headlineOf?: (tool: ToolCall) => string | null,
): { text: string; collapsedRowOnly: boolean } | null {
    switch (message.kind) {
        case 'user-text': {
            if (message.meta?.isCompactSummary) return null;
            const resolved = resolveUserMessageDisplay(message.text, message.displayText, message.meta);
            const rendered = resolved.text;
            if (!rendered || !rendered.trim()) return null;
            const presentation = userTextPresentation(rendered, message.meta);
            const collapsedRowOnly = presentation.kind === 'collapsed';
            return {
                text: visibleMessageSearchText(rendered),
                collapsedRowOnly,
            };
        }
        case 'agent-text': {
            if (!message.text || !message.text.trim()) return null;
            return {
                text: visibleMessageSearchText(message.text),
                collapsedRowOnly: false,
            };
        }
        case 'tool-call': {
            const text = extractToolFindText(message.tool, headlineOf);
            if (!text) return null;
            return { text, collapsedRowOnly: false };
        }
        case 'agent-event':
            return null;
    }
}

/**
 * Searches in-memory loaded session messages synchronously (`0ms`) and returns hits ordered
 * chronologically (oldest -> newest, matching top-to-bottom visual reading order).
 */
export function searchLoadedSessionMessages(
    messages: readonly Message[],
    rawQuery: string,
    options: {
        showThinkingMessages: boolean;
        caseSensitive: boolean;
        headlineOf?: (tool: ToolCall) => string | null;
    },
): SessionFindMessageHit[] {
    if (!rawQuery || !rawQuery.trim()) return [];
    const visibleMessages = messages.filter((msg) => !shouldHideMessageInChatList(msg, options.showThinkingMessages));
    const hits: SessionFindMessageHit[] = [];

    // `messages` in store is newest-first; walk backwards so `hits` comes out oldest-first.
    for (let i = visibleMessages.length - 1; i >= 0; i--) {
        const msg = visibleMessages[i]!;
        const extracted = extractLoadedMessageFindText(msg, options.headlineOf);
        if (!extracted) continue;
        const count = countMessageSubstringMatches(extracted.text, rawQuery, {
            caseSensitive: options.caseSensitive,
        });
        if (count <= 0) continue;
        hits.push({
            messageId: msg.id,
            seq: msg.seq ?? null,
            localId: 'localId' in msg ? (msg.localId ?? null) : null,
            createdAt: msg.createdAt,
            matchCount: extracted.collapsedRowOnly ? 1 : count,
            isLoaded: true,
            collapsedRowOnly: extracted.collapsedRowOnly,
        });
    }
    return hits;
}

/**
 * Merges authoritative in-memory hits with unloaded historical hits from local encrypted cache and
 * machine archive RPC, reconciles exact visible DOM match counts (including `0` when text was
 * clipped behind `overflow: hidden` ellipsis) for currently mounted unfolded rows, and flattens
 * into step-by-step occurrences ordered oldest -> newest.
 */
export function mergeSessionFindHits(params: {
    loadedHits: readonly SessionFindMessageHit[];
    loadedMessages: readonly Message[];
    externalSources: ReadonlyArray<readonly CachedMessageSearchMatch[]>;
    domMatchCounts?: ReadonlyMap<string, number>;
    showThinkingMessages?: boolean;
    /** False when the entire session history is already loaded in `loadedMessages` — external hits are ignored. */
    hasMore?: boolean;
    /** Authoritative pagination cursor (`sessionMessages[id].oldestSeq`), which may be older than the oldest visible row. */
    oldestLoadedSeqOverride?: number | null;
    /** External message IDs confirmed unreachable/hidden after paging so stepping never stalls on them. */
    unreachableExternalIds?: ReadonlySet<string>;
}): {
    messageHits: SessionFindMessageHit[];
    occurrences: SessionFindOccurrence[];
} {
    const {
        loadedHits,
        loadedMessages,
        externalSources,
        domMatchCounts,
        showThinkingMessages = false,
        hasMore = true,
        oldestLoadedSeqOverride = null,
        unreachableExternalIds,
    } = params;

    const loadedIds = new Set<string>();
    const loadedSeqs = new Set<number>();
    const loadedLocalIds = new Set<string>();
    let oldestLoadedSeq: number | null = oldestLoadedSeqOverride;

    for (const msg of loadedMessages) {
        loadedIds.add(msg.id);
        if (msg.seq != null) {
            loadedSeqs.add(msg.seq);
            if (oldestLoadedSeq === null || msg.seq < oldestLoadedSeq) {
                oldestLoadedSeq = msg.seq;
            }
        }
        if ('localId' in msg && msg.localId) {
            loadedLocalIds.add(msg.localId);
        }
    }

    // Deduplicate unloaded external hits across local cache and machine RPC.
    // When `hasMore === false`, `loadedMessages` already holds the complete session history, so
    // any external entry absent from `loadedHits` is hidden/non-rendered and must not appear.
    const unloadedByKey = new Map<string, SessionFindMessageHit>();
    if (hasMore) {
        for (const source of externalSources) {
            for (const ext of source) {
                if (unreachableExternalIds?.has(ext.messageId)) continue;
                if (loadedIds.has(ext.messageId)) continue;
                if (ext.seq != null && loadedSeqs.has(ext.seq)) continue;
                if (ext.localId && loadedLocalIds.has(ext.localId)) continue;
                // Entries without a valid positive pagination seq cannot be paged via `beforeSeq`.
                if (oldestLoadedSeq !== null && (ext.seq == null || ext.seq <= 0)) continue;
                // Anything within the loaded contiguous seq window is authoritatively decided by `loadedMessages`.
                if (oldestLoadedSeq !== null && ext.seq != null && ext.seq >= oldestLoadedSeq) continue;

                const dedupeKey = ext.seq != null ? `seq:${ext.seq}` : `id:${ext.messageId}`;
                const count = Math.max(1, ext.matchCount ?? 1);
                const existing = unloadedByKey.get(dedupeKey);
                if (existing) {
                    if (count > existing.matchCount) existing.matchCount = count;
                } else {
                    unloadedByKey.set(dedupeKey, {
                        messageId: ext.messageId,
                        seq: ext.seq ?? null,
                        localId: ext.localId ?? null,
                        createdAt: ext.createdAt,
                        matchCount: count,
                        isLoaded: false,
                    });
                }
            }
        }
    }

    const unloadedHits = [...unloadedByKey.values()].sort(
        (a, b) => a.createdAt - b.createdAt || (a.seq ?? 0) - (b.seq ?? 0),
    );

    const preHitById = new Map<string, SessionFindMessageHit>();
    for (const hit of loadedHits) {
        preHitById.set(hit.messageId, hit);
    }

    // Walk loaded messages oldest -> newest so mounted unfolded DOM counts (both 0-reconciled
    // drops and inline tool-view body hits discovered directly in DOM) stay in exact reading order.
    const reconciledLoadedHits: SessionFindMessageHit[] = [];
    if (loadedMessages.length > 0) {
        for (let i = loadedMessages.length - 1; i >= 0; i--) {
            const msg = loadedMessages[i]!;
            if (shouldHideMessageInChatList(msg, showThinkingMessages)) continue;
            const pre = preHitById.get(msg.id);
            const hasDom = domMatchCounts?.has(msg.id) === true;
            const domCount = hasDom ? domMatchCounts!.get(msg.id)! : undefined;

            if (pre) {
                if (pre.collapsedRowOnly) {
                    reconciledLoadedHits.push(pre);
                } else if (domCount !== undefined) {
                    if (domCount > 0) {
                        reconciledLoadedHits.push(
                            domCount === pre.matchCount ? pre : { ...pre, matchCount: domCount },
                        );
                    }
                } else if (pre.matchCount > 0) {
                    reconciledLoadedHits.push(pre);
                }
            } else if (domCount !== undefined && domCount > 0) {
                reconciledLoadedHits.push({
                    messageId: msg.id,
                    seq: msg.seq ?? null,
                    localId: 'localId' in msg ? (msg.localId ?? null) : null,
                    createdAt: msg.createdAt,
                    matchCount: domCount,
                    isLoaded: true,
                    collapsedRowOnly: false,
                });
            }
        }
    } else {
        // Fallback when unit tests pass `loadedHits` with an empty `loadedMessages` array
        for (const hit of loadedHits) {
            if (hit.collapsedRowOnly) {
                reconciledLoadedHits.push(hit);
                continue;
            }
            const domCount = domMatchCounts?.get(hit.messageId);
            if (domCount !== undefined) {
                if (domCount > 0) {
                    reconciledLoadedHits.push(
                        domCount === hit.matchCount ? hit : { ...hit, matchCount: domCount },
                    );
                }
            } else if (hit.matchCount > 0) {
                reconciledLoadedHits.push(hit);
            }
        }
    }

    const messageHits: SessionFindMessageHit[] = [...unloadedHits, ...reconciledLoadedHits];

    const occurrences: SessionFindOccurrence[] = [];
    for (const hit of messageHits) {
        for (let occ = 0; occ < hit.matchCount; occ++) {
            occurrences.push({
                messageId: hit.messageId,
                seq: hit.seq,
                localId: hit.localId,
                occurrenceInMessage: occ,
                isLoaded: hit.isLoaded,
                collapsedRowOnly: hit.collapsedRowOnly,
            });
        }
    }

    return { messageHits, occurrences };
}

/**
 * Picks the initial match to highlight when typing a new query:
 * 1. First match inside the currently visible viewport;
 * 2. Else, newest match immediately above the visible viewport;
 * 3. Else, newest match overall (bottom of conversation).
 */
export function pickInitialSessionFindTarget(
    occurrences: readonly SessionFindOccurrence[],
    viewport: SessionFindViewportSnapshot | null,
    orderedLoadedKeys?: readonly string[],
): SessionFindActiveTarget | null {
    if (occurrences.length === 0) return null;

    if (viewport) {
        if (viewport.visibleIds.length > 0) {
            const visibleSet = new Set(viewport.visibleIds);
            const inViewport = occurrences.find((occ) => visibleSet.has(occ.messageId));
            if (inViewport) {
                return {
                    messageId: inViewport.messageId,
                    seq: inViewport.seq,
                    localId: inViewport.localId,
                    occurrenceInMessage: inViewport.occurrenceInMessage,
                    collapsedRowOnly: inViewport.collapsedRowOnly,
                };
            }
        }

        if (viewport.olderAnchorId && orderedLoadedKeys && orderedLoadedKeys.length > 0) {
            const anchorIdx = orderedLoadedKeys.indexOf(viewport.olderAnchorId);
            if (anchorIdx !== -1) {
                const olderOrAtAnchor = new Set(orderedLoadedKeys.slice(0, anchorIdx + 1));
                for (let i = occurrences.length - 1; i >= 0; i--) {
                    const occ = occurrences[i]!;
                    if (!occ.isLoaded || olderOrAtAnchor.has(occ.messageId)) {
                        return {
                            messageId: occ.messageId,
                            seq: occ.seq,
                            localId: occ.localId,
                            occurrenceInMessage: occ.occurrenceInMessage,
                            collapsedRowOnly: occ.collapsedRowOnly,
                        };
                    }
                }
            }
        }
    }

    const newest = occurrences[occurrences.length - 1]!;
    return {
        messageId: newest.messageId,
        seq: newest.seq,
        localId: newest.localId,
        occurrenceInMessage: newest.occurrenceInMessage,
        collapsedRowOnly: newest.collapsedRowOnly,
    };
}

/**
 * Resolves the flat `0..total-1` index of `activeTarget` in `occurrences`, keeping the reader's
 * active occurrence stable even as older history loads (where an unloaded API message ID transitions
 * to a reducer-generated `Message.id` sharing the same `seq`/`localId`) or new replies arrive.
 */
export function resolveActiveSessionFindIndex(
    occurrences: readonly SessionFindOccurrence[],
    activeTarget: SessionFindActiveTarget | null,
): number {
    if (occurrences.length === 0 || !activeTarget) return -1;
    const exact = occurrences.findIndex(
        (occ) => occ.messageId === activeTarget.messageId && occ.occurrenceInMessage === activeTarget.occurrenceInMessage,
    );
    if (exact !== -1) return exact;

    // If DOM count reconciliation adjusted occurrence count on the same message, clamp to its last occurrence.
    let lastForMessage = -1;
    for (let i = 0; i < occurrences.length; i++) {
        if (occurrences[i]!.messageId === activeTarget.messageId) {
            lastForMessage = i;
        }
    }
    if (lastForMessage !== -1) return lastForMessage;

    // When an unloaded external hit loads into memory, the reducer may assign a different `id`
    // than the server API `id`; re-bind seamlessly via `seq` or `localId`.
    if (activeTarget.seq != null || activeTarget.localId) {
        let lastByFallback = -1;
        for (let i = 0; i < occurrences.length; i++) {
            const occ = occurrences[i]!;
            const sameSeq = activeTarget.seq != null && occ.seq === activeTarget.seq;
            const sameLocalId = Boolean(activeTarget.localId && occ.localId === activeTarget.localId);
            if (!sameSeq && !sameLocalId) continue;
            if (occ.occurrenceInMessage === activeTarget.occurrenceInMessage) return i;
            lastByFallback = i;
        }
        if (lastByFallback !== -1) return lastByFallback;
    }

    return -1;
}
