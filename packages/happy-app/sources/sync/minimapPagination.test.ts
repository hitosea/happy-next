import { describe, it, expect } from 'vitest';
import type { MinimapMessage, UserTextMessage } from './typesMessage';
import type { NormalizedMessage } from './typesRaw';
import {
    MINIMAP_LOAD_MORE_STEP_MAX,
    MINIMAP_MAX_PROMPTS,
    MINIMAP_MAX_TOTAL_LANDMARKS,
    advanceRemoteCursor,
    appendDiscoveredLandmarks,
    applyHeadLocalScan,
    buildMinimapAppendMessages,
    buildMinimapSeedAndOverflow,
    collectMinimapMessage,
    computeMinimapHasMore,
    createMinimapCollector,
    createMinimapSessionState,
    getVisibleMinimapMessages,
    mergeToolResults,
    popOverflowToOlder,
    shouldRunUnmarkedFullScan,
} from './minimapPagination';

function makeUserNormalized(seq: number, text = `prompt-${seq}`): NormalizedMessage {
    return {
        id: `u-${seq}`,
        localId: null,
        createdAt: seq * 1000,
        role: 'user',
        isSidechain: false,
        content: {
            type: 'text',
            text,
        },
    };
}

function makePrompt(seq: number): UserTextMessage {
    return {
        kind: 'user-text',
        id: `u-${seq}`,
        localId: null,
        createdAt: seq * 1000,
        seq,
        text: `prompt-${seq}`,
    };
}

describe('minimapPagination', () => {
    describe('buildMinimapSeedAndOverflow vs buildMinimapAppendMessages', () => {
        it('caps each kind to 50 during seed and preserves older items in overflow without loss', () => {
            const collector = createMinimapCollector();
            for (let seq = 80; seq >= 1; seq--) {
                collectMinimapMessage(collector, makeUserNormalized(seq), seq, null, null);
            }

            const { seed, overflow } = buildMinimapSeedAndOverflow(collector);
            expect(seed).toHaveLength(MINIMAP_MAX_PROMPTS);
            expect(seed[0].seq).toBe(31);
            expect(seed[seed.length - 1].seq).toBe(80);

            expect(overflow).toHaveLength(30);
            expect(overflow[0].seq).toBe(1);
            expect(overflow[overflow.length - 1].seq).toBe(30);
        });

        it('does not apply per-kind caps during append stage', () => {
            const collector = createMinimapCollector();
            for (let seq = 120; seq >= 1; seq--) {
                collectMinimapMessage(collector, makeUserNormalized(seq), seq, null, null);
            }

            const appended = buildMinimapAppendMessages(collector);
            expect(appended).toHaveLength(120);
            expect(appended[0].seq).toBe(1);
            expect(appended[119].seq).toBe(120);
        });

        it('skips subsession callbacks and generated system envelopes so they do not burn seed prompt slots', () => {
            const collector = createMinimapCollector();
            collectMinimapMessage(
                collector,
                makeUserNormalized(3, '<subsession-callback subsession_id="sub-1" status="completed">\nDone\n</subsession-callback>'),
                3,
                null,
                null,
            );
            collectMinimapMessage(
                collector,
                {
                    ...makeUserNormalized(2, 'Subsession finished'),
                    meta: { subsessionCallback: { subsessionId: 'sub-2', status: 'completed' } },
                },
                2,
                null,
                null,
            );
            collectMinimapMessage(collector, makeUserNormalized(1, 'Real user prompt'), 1, null, null);

            const { seed, overflow } = buildMinimapSeedAndOverflow(collector);
            expect(seed.map((m) => m.seq)).toEqual([1]);
            expect(overflow).toEqual([]);
        });

        it('attaches tool results from earlier newer pages to older AskUserQuestion and preview_html calls', () => {
            const newerCollector = createMinimapCollector();
            collectMinimapMessage(newerCollector, {
                id: 'r-1',
                localId: null,
                createdAt: 20_000,
                role: 'agent',
                isSidechain: false,
                content: [
                    { type: 'tool-result', tool_use_id: 'tu-q', content: { answers: { 'Pick one': 'Option A' } }, is_error: false, uuid: 'u1', parentUUID: null },
                    { type: 'tool-result', tool_use_id: 'tu-p', content: 'ok', is_error: false, uuid: 'u2', parentUUID: null },
                ],
            }, 20, null, null);

            const state = createMinimapSessionState('sig-1');
            mergeToolResults(state.resultsByToolUseId, newerCollector.resultsByToolUseId);

            const olderCollector = createMinimapCollector(state.resultsByToolUseId);
            collectMinimapMessage(olderCollector, {
                id: 'c-1',
                localId: null,
                createdAt: 10_000,
                role: 'agent',
                isSidechain: false,
                content: [
                    {
                        type: 'tool-call',
                        id: 'tu-q',
                        name: 'AskUserQuestion',
                        input: { questions: [{ question: 'Pick one', header: 'Choice', options: [{ label: 'Option A', description: 'A' }], multiSelect: false }] },
                        description: null,
                        uuid: 'u3',
                        parentUUID: null,
                    },
                    {
                        type: 'tool-call',
                        id: 'tu-p',
                        name: 'mcp__happy__preview_html',
                        input: { title: 'Demo Card', html: '<div>hi</div>' },
                        description: null,
                        uuid: 'u4',
                        parentUUID: null,
                    },
                ],
            }, 10, null, null);

            const appended = buildMinimapAppendMessages(olderCollector);
            expect(appended).toHaveLength(2);
            const question = appended.find((m) => m.kind === 'ask-user-question');
            const preview = appended.find((m) => m.kind === 'preview-html');
            expect(question?.kind === 'ask-user-question' && question.answers).toEqual({ 'Pick one': 'Option A' });
            expect(preview?.kind === 'preview-html' && preview.title).toBe('Demo Card');
        });
    });

    describe('popOverflowToOlder', () => {
        it('promotes the newest contiguous slice of overflow first', () => {
            const state = createMinimapSessionState('sig-1');
            state.headMessages = Array.from({ length: 50 }, (_, i) => makePrompt(201 + i));
            state.overflowMessages = Array.from({ length: 150 }, (_, i) => makePrompt(51 + i));

            const added1 = popOverflowToOlder(state, MINIMAP_LOAD_MORE_STEP_MAX);
            expect(added1).toBe(100);
            const visible1 = getVisibleMinimapMessages(state);
            expect(visible1).toHaveLength(150);
            expect(visible1[0].seq).toBe(101);
            expect(visible1[visible1.length - 1].seq).toBe(250);
            expect(state.overflowMessages).toHaveLength(50);

            const added2 = popOverflowToOlder(state, MINIMAP_LOAD_MORE_STEP_MAX);
            expect(added2).toBe(50);
            const visible2 = getVisibleMinimapMessages(state);
            expect(visible2).toHaveLength(200);
            expect(visible2[0].seq).toBe(51);
            expect(state.overflowMessages).toHaveLength(0);
        });
    });

    describe('applyHeadLocalScan', () => {
        it('preserves deeper olderMessages, displaced head items, and local cursor when a new message bumps cache signature', () => {
            const state = createMinimapSessionState('sig-1');
            applyHeadLocalScan(state, {
                signature: 'sig-1',
                seed: Array.from({ length: 50 }, (_, i) => makePrompt(151 + i)),
                overflow: [],
                nextBeforeSeq: 150,
                localExhausted: false,
                resultsByToolUseId: new Map(),
            });
            state.olderMessages = Array.from({ length: 100 }, (_, i) => makePrompt(51 + i));
            state.localNextBeforeSeq = 50;
            state.localExhausted = true;

            applyHeadLocalScan(state, {
                signature: 'sig-2',
                seed: Array.from({ length: 50 }, (_, i) => makePrompt(152 + i)),
                overflow: [makePrompt(151)],
                nextBeforeSeq: 151,
                localExhausted: false,
                resultsByToolUseId: new Map(),
            });

            expect(state.headSignature).toBe('sig-2');
            expect(state.localNextBeforeSeq).toBe(50);
            expect(state.localExhausted).toBe(true);
            const visible = getVisibleMinimapMessages(state);
            expect(visible).toHaveLength(151);
            expect(visible[0].seq).toBe(51);
            expect(visible[visible.length - 1].seq).toBe(201);
            expect(visible.some((m) => m.seq === 151)).toBe(true);
            expect(state.overflowMessages).toHaveLength(0);
        });
    });

    describe('appendDiscoveredLandmarks and total cap', () => {
        it('surfaces up to step budget and stashes remainder in overflow', () => {
            const state = createMinimapSessionState('sig-1');
            state.headMessages = Array.from({ length: 50 }, (_, i) => makePrompt(251 + i));

            const discovered: MinimapMessage[] = Array.from({ length: 140 }, (_, i) => makePrompt(111 + i));
            const surfaced = appendDiscoveredLandmarks(state, discovered, 100);
            expect(surfaced).toBe(100);
            expect(getVisibleMinimapMessages(state)).toHaveLength(150);
            expect(state.overflowMessages).toHaveLength(40);
            expect(state.overflowMessages[0].seq).toBe(111);
            expect(state.overflowMessages[39].seq).toBe(150);
        });

        it('sets hasMore to false once MINIMAP_MAX_TOTAL_LANDMARKS is reached', () => {
            const state = createMinimapSessionState('sig-1');
            state.headMessages = Array.from({ length: 50 }, (_, i) => makePrompt(951 + i));
            state.olderMessages = Array.from({ length: MINIMAP_MAX_TOTAL_LANDMARKS - 50 }, (_, i) => makePrompt(101 + i));
            state.localExhausted = false;
            state.remoteExhausted = false;

            expect(getVisibleMinimapMessages(state)).toHaveLength(MINIMAP_MAX_TOTAL_LANDMARKS);
            expect(computeMinimapHasMore(state)).toBe(false);
        });
    });

    describe('computeMinimapHasMore, cursor advancement & full-scan fallback', () => {
        it('reports hasMore accurately across exhaustion states', () => {
            const state = createMinimapSessionState('sig-1');
            state.headMessages = [makePrompt(10), makePrompt(20)];
            expect(computeMinimapHasMore(state)).toBe(true);

            state.localExhausted = true;
            expect(computeMinimapHasMore(state)).toBe(true);

            state.remoteExhausted = true;
            expect(computeMinimapHasMore(state)).toBe(false);

            state.overflowMessages = [makePrompt(5)];
            expect(computeMinimapHasMore(state)).toBe(true);
        });

        it('skips unmarked full scan when local scan already walked down to oldestSeq', () => {
            const state = createMinimapSessionState('sig-1');
            state.headMessages = [makePrompt(5), makePrompt(10)];
            state.lowestFullLocalSeq = 1;
            state.oldestSeq = 1;
            state.sawFilteredPage = true;
            state.filteredExhausted = true;

            expect(shouldRunUnmarkedFullScan(state)).toBe(false);
        });

        it('requests unmarked full scan when filtered walk stops above oldestSeq', () => {
            const state = createMinimapSessionState('sig-1');
            state.headMessages = [makePrompt(50), makePrompt(60)];
            state.lowestFullLocalSeq = 40;
            state.oldestSeq = 1;
            state.sawFilteredPage = true;
            state.filteredExhausted = true;

            expect(shouldRunUnmarkedFullScan(state)).toBe(true);
        });

        it('advances local cursor downwards when remote skips past it', () => {
            const state = createMinimapSessionState('sig-1');
            state.localNextBeforeSeq = 500;
            state.remoteNextBeforeSeq = 500;

            advanceRemoteCursor(state, 200);
            expect(state.remoteNextBeforeSeq).toBe(200);
            expect(state.localNextBeforeSeq).toBe(200);
        });
    });
});
