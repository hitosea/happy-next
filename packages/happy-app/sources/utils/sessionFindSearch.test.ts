import { describe, expect, it } from 'vitest';
import type { Message } from '@/sync/typesMessage';
import {
    mergeSessionFindHits,
    pickInitialSessionFindTarget,
    resolveActiveSessionFindIndex,
    searchLoadedSessionMessages,
} from './sessionFindSearch';

const userMsg = (id: string, seq: number, text: string): Message => ({
    kind: 'user-text',
    id,
    localId: `local-${id}`,
    seq,
    createdAt: 1000 + seq * 10,
    text,
});

const agentMsg = (id: string, seq: number, text: string, isThinking = false): Message => ({
    kind: 'agent-text',
    id,
    localId: null,
    seq,
    createdAt: 1000 + seq * 10,
    text,
    isThinking,
});

const toolMsg = (
    id: string,
    seq: number,
    name: string,
    input: Record<string, unknown>,
    description: string | null = null,
): Message => ({
    kind: 'tool-call',
    id,
    localId: null,
    seq,
    createdAt: 1000 + seq * 10,
    tool: {
        name,
        state: 'completed',
        input,
        createdAt: 1000 + seq * 10,
        startedAt: 1000 + seq * 10,
        completedAt: 1005 + seq * 10,
        description,
    },
    children: [],
});

describe('sessionFindSearch', () => {
    it('searches loaded user, agent and tool-call rows in chronological order while respecting thinking visibility', () => {
        // Store holds newest-first
        const messages: Message[] = [
            agentMsg('m4', 14, 'Updated authToken and getAuthToken()', false),
            agentMsg('m3-think', 13, 'thinking about authToken', true),
            toolMsg('m2-tool', 12, 'Read', { file_path: '/repo/src/authToken.ts' }),
            userMsg('m1', 11, 'Please check authToken'),
        ];

        const hitsHiddenThinking = searchLoadedSessionMessages(messages, 'authToken', {
            showThinkingMessages: false,
            caseSensitive: false,
        });
        expect(hitsHiddenThinking.map((h) => [h.messageId, h.matchCount])).toEqual([
            ['m1', 1],
            ['m2-tool', 1],
            ['m4', 2],
        ]);

        const hitsCaseSensitive = searchLoadedSessionMessages(messages, 'AuthToken', {
            showThinkingMessages: false,
            caseSensitive: true,
        });
        expect(hitsCaseSensitive.map((h) => [h.messageId, h.matchCount])).toEqual([
            ['m4', 1],
        ]);
    });

    it('does not index hidden multiline heredoc bodies on single-line tool cards', () => {
        const multilinePrCmd = [
            'gh pr create \\',
            '  --repo hitosea/happy-next \\',
            "  --body-file - <<'EOF'",
            'Extended sessionId and ConversationMinimap with 80 unit tests.',
            'EOF',
        ].join('\n');

        const messages: Message[] = [
            toolMsg('m-pr', 21, 'Bash', { command: multilinePrCmd }, 'Create pull request to hitosea/main'),
        ];

        // "ni" appears 3 times inside line 4 of the heredoc ("sessionId", "ConversationMinimap", "unit"),
        // which is never visible in the single-line tool subtitle preview.
        const phantomHits = searchLoadedSessionMessages(messages, 'ni', {
            showThinkingMessages: false,
            caseSensitive: false,
        });
        expect(phantomHits).toEqual([]);

        // Visible first-line headline and command prefix still match normally
        const visibleHits = searchLoadedSessionMessages(messages, 'hitosea/main', {
            showThinkingMessages: false,
            caseSensitive: false,
        });
        expect(visibleHits.map((h) => [h.messageId, h.matchCount])).toEqual([['m-pr', 1]]);
    });

    it('reconciles mounted unfolded rows with 0 visible DOM matches out of occurrences while keeping folded/collapsed rows', () => {
        const longCollapsedText = `${'ni '.repeat(8000)}end`;
        const loadedMessages: Message[] = [
            agentMsg('m-clipped', 30, 'ni inside unrendered markdown artifact'),
            toolMsg('m-inline-diff', 29, 'Edit', { file_path: '/repo/a.ts' }),
            agentMsg('m-folded', 28, 'ni inside folded turn step'),
            userMsg('m-collapsed', 27, longCollapsedText),
        ];

        const loadedHits = searchLoadedSessionMessages(loadedMessages, 'ni', {
            showThinkingMessages: false,
            caseSensitive: false,
        });

        // - `m-clipped` mounted unfolded with 0 visible rects -> must be dropped
        // - `m-inline-diff` had 0 pre-estimated hits, but mounted inline diff rendered 2 visible "ni" rects -> must be included
        // - `m-folded` has `data-message-folded="true"`, so it is absent from `domMatchCounts` -> keeps pre-estimated 1
        // - `m-collapsed` is `collapsedRowOnly: true` (>20k chars) -> keeps 1 card-level hit even if DOM has 0 inline matches
        const merged = mergeSessionFindHits({
            loadedHits,
            loadedMessages,
            externalSources: [],
            domMatchCounts: new Map([
                ['m-clipped', 0],
                ['m-inline-diff', 2],
                ['m-collapsed', 0],
            ]),
        });

        expect(merged.messageHits.map((h) => [h.messageId, h.matchCount, Boolean(h.collapsedRowOnly)])).toEqual([
            ['m-collapsed', 1, true],
            ['m-folded', 1, false],
            ['m-inline-diff', 2, false],
        ]);
        expect(merged.occurrences).toHaveLength(4);
    });

    it('merges unloaded cache/archive hits before loaded messages without duplicating loaded seq range', () => {
        const loadedMessages: Message[] = [
            agentMsg('m20', 20, 'authToken here and authToken there'),
            userMsg('m15', 15, 'no hit in this loaded prompt'),
        ];
        const loadedHits = searchLoadedSessionMessages(loadedMessages, 'authToken', {
            showThinkingMessages: false,
            caseSensitive: false,
        });

        const merged = mergeSessionFindHits({
            loadedHits,
            loadedMessages,
            externalSources: [
                [
                    // Duplicate of already-loaded seq 20 (possibly with different throwaway id): must be ignored
                    { sessionId: 's1', messageId: 'raw-20', seq: 20, role: 'agent', snippet: '...', createdAt: 1200, matchCount: 2 },
                    // Unloaded historical hit at seq 5
                    { sessionId: 's1', messageId: 'old-5', seq: 5, role: 'user', snippet: '...', createdAt: 1050, matchCount: 1 },
                ],
                [
                    // Same unloaded seq 5 from machine RPC with higher count
                    { sessionId: 's1', messageId: 'old-5', seq: 5, role: 'user', snippet: '...', createdAt: 1050, matchCount: 2 },
                ],
            ],
            domMatchCounts: new Map([['m20', 3]]),
        });

        expect(merged.messageHits.map((h) => [h.messageId, h.isLoaded, h.matchCount])).toEqual([
            ['old-5', false, 2],
            ['m20', true, 3],
        ]);
        expect(merged.occurrences).toHaveLength(5);
    });

    it('anchors initial match to visible viewport first, then above viewport, and keeps active target stable on prepend', () => {
        const occurrences = [
            { messageId: 'old-1', seq: 1, localId: null, occurrenceInMessage: 0, isLoaded: false },
            { messageId: 'm10', seq: 10, localId: null, occurrenceInMessage: 0, isLoaded: true },
            { messageId: 'm12', seq: 12, localId: null, occurrenceInMessage: 0, isLoaded: true },
            { messageId: 'm12', seq: 12, localId: null, occurrenceInMessage: 1, isLoaded: true },
            { messageId: 'm18', seq: 18, localId: null, occurrenceInMessage: 0, isLoaded: true },
        ];

        const inView = pickInitialSessionFindTarget(
            occurrences,
            { visibleIds: ['m12', 'm15'], olderAnchorId: 'm11' },
            ['m10', 'm11', 'm12', 'm15', 'm18'],
        );
        expect(inView).toEqual({
            messageId: 'm12',
            seq: 12,
            localId: null,
            occurrenceInMessage: 0,
            collapsedRowOnly: undefined,
        });

        const aboveView = pickInitialSessionFindTarget(
            occurrences,
            { visibleIds: ['m15'], olderAnchorId: 'm14' },
            ['m10', 'm12', 'm14', 'm15', 'm18'],
        );
        expect(aboveView).toEqual({
            messageId: 'm12',
            seq: 12,
            localId: null,
            occurrenceInMessage: 1,
            collapsedRowOnly: undefined,
        });

        expect(resolveActiveSessionFindIndex(occurrences, aboveView)).toBe(3);
    });

    it('drops phantom external hits when hasMore=false, within oldestSeq cursor, seq<=0, or marked unreachable', () => {
        const loadedMessages: Message[] = [
            agentMsg('m20', 20, 'needle here'),
        ];
        const loadedHits = searchLoadedSessionMessages(loadedMessages, 'needle', {
            showThinkingMessages: false,
            caseSensitive: false,
        });
        const externalSources = [[
            { sessionId: 's1', messageId: 'ext-zero', seq: 0, role: 'agent' as const, snippet: '...', createdAt: 900, matchCount: 1 },
            { sessionId: 's1', messageId: 'ext-hidden-in-window', seq: 12, role: 'agent' as const, snippet: '...', createdAt: 1120, matchCount: 2 },
            { sessionId: 's1', messageId: 'ext-unreachable', seq: 4, role: 'agent' as const, snippet: '...', createdAt: 1040, matchCount: 1 },
            { sessionId: 's1', messageId: 'ext-real-old', seq: 2, role: 'user' as const, snippet: '...', createdAt: 1020, matchCount: 1 },
        ]];

        // When hasMore=false, entire session is already in memory -> zero external hits survive.
        const fullyLoaded = mergeSessionFindHits({
            loadedHits,
            loadedMessages,
            externalSources,
            hasMore: false,
        });
        expect(fullyLoaded.messageHits.map((h) => h.messageId)).toEqual(['m20']);

        // When hasMore=true with pagination cursor oldestSeq=10, seq 12 (>=10), seq 0 (<=0),
        // and unreachable IDs are all excluded; only real older seq 2 remains.
        const paged = mergeSessionFindHits({
            loadedHits,
            loadedMessages,
            externalSources,
            hasMore: true,
            oldestLoadedSeqOverride: 10,
            unreachableExternalIds: new Set(['ext-unreachable']),
        });
        expect(paged.messageHits.map((h) => [h.messageId, h.isLoaded])).toEqual([
            ['ext-real-old', false],
            ['m20', true],
        ]);
    });

    it('re-binds active target via seq/localId when an unloaded API-id hit loads under a new reducer message id', () => {
        const loadedOccurrences = [
            { messageId: 'reducer-msg-5', seq: 5, localId: 'loc-5', occurrenceInMessage: 0, isLoaded: true },
            { messageId: 'reducer-msg-5', seq: 5, localId: 'loc-5', occurrenceInMessage: 1, isLoaded: true },
            { messageId: 'reducer-msg-20', seq: 20, localId: 'loc-20', occurrenceInMessage: 0, isLoaded: true },
        ];

        // Previously active target was the unloaded external hit with server API id `api-id-5`
        expect(
            resolveActiveSessionFindIndex(loadedOccurrences, {
                messageId: 'api-id-5',
                seq: 5,
                localId: 'loc-5',
                occurrenceInMessage: 1,
            }),
        ).toBe(1);
    });
});
