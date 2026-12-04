import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

vi.mock('./env', () => ({
    env: {
        TTS_BIDI_ENABLED: true,
        VOLC_TTS_APP_ID: 'app',
        VOLC_TTS_TOKEN: 'token',
        VOLC_TTS_CLUSTER: 'cluster',
        VOLC_TTS_VOICE: 'voice',
        VOLC_TTS_BIDI_RESOURCE_ID: 'seed-tts-2.0',
    },
}));
vi.mock('./log', () => ({ logError: vi.fn(), logInfo: vi.fn(), logWarn: vi.fn() }));
vi.mock('./cleanForSpeech', () => ({ cleanForSpeech: vi.fn() }));
vi.mock('./tts', () => ({ synthesize: vi.fn() }));
vi.mock('./ttsBidi', () => {
    class TtsBidiStartupError extends Error {
        logId?: string;

        constructor(message: string, options: { logId?: string } = {}) {
            super(message);
            this.logId = options.logId;
        }
    }
    return {
        TtsBidiStartupError,
        synthesizeBidirectional: vi.fn(),
    };
});

import {
    startTtsStreamPipeline,
    TtsStreamSessionRegistry,
    type TtsAudioSubscriber,
    type TtsStreamPipeline,
    type TtsStreamPipelineHandlers,
} from './ttsStreamSession';
import { cleanForSpeech } from './cleanForSpeech';
import { env } from './env';
import { synthesize } from './tts';
import { synthesizeBidirectional, TtsBidiStartupError } from './ttsBidi';

const mockClean = vi.mocked(cleanForSpeech);
const mockSynthesize = vi.mocked(synthesize);
const mockBidi = vi.mocked(synthesizeBidirectional);

function makeSubscriber() {
    const chunks: Buffer[] = [];
    let ended = 0;
    let destroyed = 0;
    const subscriber: TtsAudioSubscriber = {
        write: (chunk) => { chunks.push(Buffer.from(chunk)); },
        end: () => { ended++; },
        destroy: () => { destroyed++; },
    };
    return {
        subscriber,
        text: () => Buffer.concat(chunks).toString(),
        ended: () => ended,
        destroyed: () => destroyed,
    };
}

function makeBackpressureSubscriber(options: { bufferedBytes?: number } = {}) {
    const events = new EventEmitter();
    const chunks: Buffer[] = [];
    let ended = 0;
    let destroyed = 0;
    let shouldDrain = false;
    const subscriber: TtsAudioSubscriber = {
        write: (chunk) => {
            chunks.push(Buffer.from(chunk));
            if (shouldDrain) {
                shouldDrain = false;
                return false;
            }
            return true;
        },
        end: () => { ended++; },
        destroy: () => { destroyed++; },
        once: (event, listener) => events.once(event, listener),
        off: (event, listener) => events.off(event, listener),
        get bufferedBytes() {
            return options.bufferedBytes ?? 0;
        },
    };
    return {
        subscriber,
        text: () => Buffer.concat(chunks).toString(),
        ended: () => ended,
        destroyed: () => destroyed,
        blockNextWrite: () => { shouldDrain = true; },
        drain: () => events.emit('drain'),
    };
}

async function flushMicrotasks() {
    for (let i = 0; i < 10; i++) await Promise.resolve();
}

function deferredPipeline() {
    let handlers: TtsStreamPipelineHandlers | undefined;
    let signal: AbortSignal | undefined;
    let resolve: (() => void) | undefined;
    let reject: ((error: unknown) => void) | undefined;
    const start: TtsStreamPipeline = vi.fn(async (_input, nextHandlers, nextSignal) => {
        handlers = nextHandlers;
        signal = nextSignal;
        await new Promise<void>((res, rej) => {
            resolve = res;
            reject = rej;
        });
    });
    return {
        start,
        handlers: () => handlers!,
        signal: () => signal!,
        resolve: () => resolve!(),
        reject: (error: unknown) => reject!(error),
    };
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-16T00:00:00.000Z'));
    env.TTS_BIDI_ENABLED = true;
    mockClean.mockReset();
    mockClean.mockImplementation(async (text, onText) => {
        await onText(text);
        return true;
    });
    mockSynthesize.mockReset();
    mockSynthesize.mockResolvedValue({
        audioBase64: Buffer.from('rest-mp3').toString('base64'),
        mimeType: 'audio/mpeg',
    });
    mockBidi.mockReset();
});

afterEach(() => {
    vi.useRealTimers();
});

describe('TtsStreamSessionRegistry', () => {
    it('logs one timing line with milestones relative to prepare', async () => {
        let clock = 1000;
        const lines: string[] = [];
        const pipeline = deferredPipeline();
        const store = new TtsStreamSessionRegistry({
            startPipeline: pipeline.start,
            now: () => clock,
            onTiming: (line) => lines.push(line),
        });
        const prepared = store.prepare({ text: 'hello' })!;
        clock = 1150;
        store.subscribe(prepared.streamId, makeSubscriber().subscriber);
        const { trace } = pipeline.handlers();
        trace?.('path', 'bidi');
        clock = 1400;
        trace?.('bidiReady');
        trace?.('llm', 'full');
        trace?.('llm', 'regex-fallback');
        clock = 1900;
        await pipeline.handlers().onChunk(Buffer.from('one'));
        clock = 2000;
        await pipeline.handlers().onChunk(Buffer.from('two'));
        pipeline.resolve();
        await flushMicrotasks();

        expect(lines).toEqual([
            `id=${prepared.streamId.slice(0, 8)} chars=5 subscribe=+150ms path=bidi bidiReady=+400ms llm=full>regex-fallback firstAudio=+900ms end=+1000ms audio=0.0s outcome=complete`,
        ]);
    });

    it('starts synthesis eagerly on prepare, broadcasts live chunks, and replays from byte zero', async () => {
        const pipeline = deferredPipeline();
        const store = new TtsStreamSessionRegistry({ startPipeline: pipeline.start });
        const prepared = store.prepare({ text: 'hello' })!;
        expect(pipeline.start).toHaveBeenCalledOnce();
        const first = makeSubscriber();
        const second = makeSubscriber();

        expect(store.subscribe(prepared.streamId, first.subscriber).status).toBe('ok');
        expect(pipeline.start).toHaveBeenCalledOnce();
        await pipeline.handlers().onChunk(Buffer.from('one'));
        await flushMicrotasks();

        expect(store.subscribe(prepared.streamId, second.subscriber).status).toBe('ok');
        await flushMicrotasks();
        expect(second.text()).toBe('one');
        await pipeline.handlers().onChunk(Buffer.from('two'));
        await flushMicrotasks();
        expect(first.text()).toBe('onetwo');
        expect(second.text()).toBe('onetwo');

        pipeline.resolve();
        await flushMicrotasks();
        expect(first.ended()).toBe(1);
        expect(second.ended()).toBe(1);
        expect(store.activeCount()).toBe(0);

        const replay = makeSubscriber();
        expect(store.subscribe(prepared.streamId, replay.subscriber).status).toBe('ok');
        await vi.waitFor(() => {
            expect(replay.text()).toBe('onetwo');
            expect(replay.ended()).toBe(1);
        });
        expect(pipeline.start).toHaveBeenCalledOnce();
    });

    it('resumes a dropped listener at the frame playing at the requested time and reports status', async () => {
        // MPEG2 Layer III 32 kbps 24 kHz: 96-byte frames of 24 ms, numbered by fill byte.
        const frame = (n: number) => {
            const buf = Buffer.alloc(96, n);
            buf.set([0xff, 0xf3, 0x44, 0xc4]);
            return buf;
        };
        const pipeline = deferredPipeline();
        const store = new TtsStreamSessionRegistry({ startPipeline: pipeline.start });
        const prepared = store.prepare({ text: 'hello' })!;
        const first = makeSubscriber();
        const subscription = store.subscribe(prepared.streamId, first.subscriber);
        await pipeline.handlers().onChunk(Buffer.concat([frame(1), frame(2)]));
        await pipeline.handlers().onChunk(Buffer.concat([frame(3), frame(4)]));
        await flushMicrotasks();
        if (subscription.status === 'ok') subscription.unsubscribe();

        const status = store.status(prepared.streamId)!;
        expect(status.state).toBe('running');
        expect(status.replayable).toBe(true);
        expect(status.durationSeconds).toBeCloseTo(0.096);

        const chunks: Buffer[] = [];
        const resumed = { ...makeSubscriber().subscriber, write: (chunk: Buffer) => { chunks.push(Buffer.from(chunk)); } };
        expect(store.subscribe(prepared.streamId, resumed, { fromSeconds: 0.03 }).status).toBe('ok');
        await pipeline.handlers().onChunk(frame(5));
        await flushMicrotasks();
        expect(Buffer.concat(chunks)).toEqual(Buffer.concat([frame(2), frame(3), frame(4), frame(5)]));

        pipeline.resolve();
        await flushMicrotasks();
        expect(store.status(prepared.streamId)!.state).toBe('complete');
        expect(store.status(prepared.streamId)!.durationSeconds).toBeCloseTo(0.12);
        expect(store.status('missing')).toBeNull();
    });

    it('allows reconnect during the 15 second grace period', () => {
        const pipeline = deferredPipeline();
        const store = new TtsStreamSessionRegistry({
            startPipeline: pipeline.start,
            disconnectGraceMs: 15_000,
        });
        const prepared = store.prepare({ text: 'hello' })!;
        const first = makeSubscriber();
        const subscription = store.subscribe(prepared.streamId, first.subscriber);
        expect(subscription.status).toBe('ok');
        if (subscription.status === 'ok') subscription.unsubscribe();

        vi.advanceTimersByTime(14_999);
        expect(store.has(prepared.streamId)).toBe(true);
        const second = makeSubscriber();
        expect(store.subscribe(prepared.streamId, second.subscriber).status).toBe('ok');
        vi.advanceTimersByTime(1);
        expect(store.has(prepared.streamId)).toBe(true);
        expect(pipeline.signal().aborted).toBe(false);
    });

    it('cancels and releases a running stream after the disconnect grace period', () => {
        const pipeline = deferredPipeline();
        const store = new TtsStreamSessionRegistry({
            startPipeline: pipeline.start,
            disconnectGraceMs: 15_000,
        });
        const prepared = store.prepare({ text: 'hello' })!;
        const target = makeSubscriber();
        const subscription = store.subscribe(prepared.streamId, target.subscriber);
        expect(subscription.status).toBe('ok');
        if (subscription.status === 'ok') subscription.unsubscribe();

        vi.advanceTimersByTime(15_000);
        expect(pipeline.signal().aborted).toBe(true);
        expect(store.has(prepared.streamId)).toBe(false);
        expect(store.size()).toBe(0);
    });

    it('keeps completed audio until the fixed prepare TTL, then expires it', async () => {
        const start: TtsStreamPipeline = async (_input, handlers) => {
            handlers.onChunk(Buffer.from('mp3'));
        };
        const store = new TtsStreamSessionRegistry({ startPipeline: start, ttlMs: 60_000 });
        const prepared = store.prepare({ text: 'hello' })!;
        expect(store.subscribe(prepared.streamId, makeSubscriber().subscriber).status).toBe('ok');
        await flushMicrotasks();

        vi.advanceTimersByTime(59_999);
        expect(store.has(prepared.streamId)).toBe(true);
        vi.advanceTimersByTime(1);
        expect(store.has(prepared.streamId)).toBe(false);
    });

    it('returns no reservation when the active prepare limit is reached', () => {
        const pipeline = deferredPipeline();
        const store = new TtsStreamSessionRegistry({ startPipeline: pipeline.start, maxActive: 1 });
        const prepared = store.prepare({ text: 'first' });
        expect(prepared).not.toBeNull();
        expect(Buffer.from(prepared!.streamId, 'base64url')).toHaveLength(32);
        expect(store.prepare({ text: 'second' })).toBeNull();
    });

    it('treats unknown and synchronously expired tokens as missing', () => {
        const pipeline = deferredPipeline();
        const store = new TtsStreamSessionRegistry({ startPipeline: pipeline.start, ttlMs: 1000 });
        const prepared = store.prepare({ text: 'hello' })!;
        expect(store.has('unknown')).toBe(false);
        vi.setSystemTime(new Date('2026-07-16T00:00:01.000Z'));
        expect(store.has(prepared.streamId)).toBe(false);
    });

    it('marks oversized replay buffers as non-replayable and rejects later GETs with gone', async () => {
        const start: TtsStreamPipeline = async (_input, handlers) => {
            await handlers.onChunk(Buffer.from('1234'));
            await handlers.onChunk(Buffer.from('5'));
        };
        const store = new TtsStreamSessionRegistry({
            startPipeline: start,
            replayBufferLimitBytes: 4,
        });
        const prepared = store.prepare({ text: 'hello' })!;
        const live = makeSubscriber();
        expect(store.subscribe(prepared.streamId, live.subscriber).status).toBe('ok');
        await vi.waitFor(() => expect(live.text()).toBe('12345'));
        expect(store.subscribe(prepared.streamId, makeSubscriber().subscriber).status).toBe('gone');
    });

    it('keeps completed audio replayable until the stream expires', async () => {
        const start: TtsStreamPipeline = async (_input, handlers) => {
            await handlers.onChunk(Buffer.from('mp3'));
        };
        const store = new TtsStreamSessionRegistry({ startPipeline: start, ttlMs: 600_000 });
        const prepared = store.prepare({ text: 'hello' })!;
        const first = makeSubscriber();
        expect(store.subscribe(prepared.streamId, first.subscriber).status).toBe('ok');
        await vi.waitFor(() => expect(first.ended()).toBe(1));
        // A player re-requesting mid-playback, long after the first download ended.
        vi.advanceTimersByTime(540_000);
        const again = makeSubscriber();
        expect(store.subscribe(prepared.streamId, again.subscriber).status).toBe('ok');
        await vi.waitFor(() => expect(again.text()).toBe('mp3'));
        expect(store.status(prepared.streamId)?.replayable).toBe(true);
        vi.advanceTimersByTime(600_000);
        expect(store.subscribe(prepared.streamId, makeSubscriber().subscriber).status).toBe('not_found');
    });

    it('serves byte ranges of finished audio and ignores them while synthesizing', async () => {
        const pipeline = deferredPipeline();
        const store = new TtsStreamSessionRegistry({ startPipeline: pipeline.start });
        const prepared = store.prepare({ text: 'hello' })!;
        const live = makeSubscriber();
        expect(store.subscribe(prepared.streamId, live.subscriber)).toMatchObject({ status: 'ok', length: undefined });
        await pipeline.handlers().onChunk(Buffer.from('abcde'));

        // No length yet, so a range can't be honored: the whole stream is served.
        const early = makeSubscriber();
        const earlyResult = store.subscribe(prepared.streamId, early.subscriber, { range: { start: 3 } });
        expect(earlyResult).toMatchObject({ status: 'ok', length: undefined, range: undefined });
        await pipeline.handlers().onChunk(Buffer.from('fghij'));
        pipeline.resolve();
        await vi.waitFor(() => expect(early.ended()).toBe(1));
        expect(early.text()).toBe('abcdefghij');

        const whole = makeSubscriber();
        expect(store.subscribe(prepared.streamId, whole.subscriber)).toMatchObject({ status: 'ok', length: 10, range: undefined });
        await vi.waitFor(() => expect(whole.ended()).toBe(1));
        expect(whole.text()).toBe('abcdefghij');

        // A player re-requesting mid-playback gets what it asked for, across chunks.
        const middle = makeSubscriber();
        expect(store.subscribe(prepared.streamId, middle.subscriber, { range: { start: 3, end: 7 } }))
            .toMatchObject({ status: 'ok', length: 10, range: { start: 3, end: 7 } });
        await vi.waitFor(() => expect(middle.ended()).toBe(1));
        expect(middle.text()).toBe('defgh');

        const open = makeSubscriber();
        expect(store.subscribe(prepared.streamId, open.subscriber, { range: { start: 6, end: 99 } }))
            .toMatchObject({ range: { start: 6, end: 9 } });
        await vi.waitFor(() => expect(open.ended()).toBe(1));
        expect(open.text()).toBe('ghij');

        const suffix = makeSubscriber();
        expect(store.subscribe(prepared.streamId, suffix.subscriber, { range: { suffix: 2 } }))
            .toMatchObject({ range: { start: 8, end: 9 } });
        await vi.waitFor(() => expect(suffix.ended()).toBe(1));
        expect(suffix.text()).toBe('ij');

        expect(store.subscribe(prepared.streamId, makeSubscriber().subscriber, { range: { start: 10 } }))
            .toEqual({ status: 'range_not_satisfiable', length: 10 });
    });

    it('measures ranges from the resume point when both are given', async () => {
        // 96-byte frames of 24 ms, as above: 0.03 s resumes at frame 2.
        const frame = (n: number) => {
            const buf = Buffer.alloc(96, n);
            buf.set([0xff, 0xf3, 0x44, 0xc4]);
            return buf;
        };
        const start: TtsStreamPipeline = async (_input, handlers) => {
            await handlers.onChunk(Buffer.concat([frame(1), frame(2), frame(3)]));
        };
        const store = new TtsStreamSessionRegistry({ startPipeline: start });
        const prepared = store.prepare({ text: 'hello' })!;
        const first = makeSubscriber();
        store.subscribe(prepared.streamId, first.subscriber);
        await vi.waitFor(() => expect(first.ended()).toBe(1));

        const chunks: Buffer[] = [];
        let ended = 0;
        const resumed = { ...makeSubscriber().subscriber, write: (chunk: Buffer) => { chunks.push(Buffer.from(chunk)); }, end: () => { ended++; } };
        expect(store.subscribe(prepared.streamId, resumed, { fromSeconds: 0.03, range: { start: 96 } }))
            .toMatchObject({ status: 'ok', length: 192, range: { start: 96, end: 191 } });
        await vi.waitFor(() => expect(ended).toBe(1));
        expect(Buffer.concat(chunks)).toEqual(frame(3));
    });

    it('waits for drain when a subscriber applies backpressure', async () => {
        const pipeline = deferredPipeline();
        const store = new TtsStreamSessionRegistry({ startPipeline: pipeline.start });
        const slow = makeBackpressureSubscriber();
        expect(store.subscribe(store.prepare({ text: 'hello' })!.streamId, slow.subscriber).status).toBe('ok');
        slow.blockNextWrite();
        const publish = pipeline.handlers().onChunk(Buffer.from('one'));
        await flushMicrotasks();
        let settled = false;
        publish.then(() => { settled = true; });
        await flushMicrotasks();
        expect(settled).toBe(false);
        slow.drain();
        await publish;
        expect(slow.text()).toBe('one');
    });

    it('destroys a subscriber whose pending write buffer exceeds 4MB', async () => {
        const pipeline = deferredPipeline();
        const store = new TtsStreamSessionRegistry({
            startPipeline: pipeline.start,
            subscriberBackpressureLimitBytes: 4,
        });
        const slow = makeBackpressureSubscriber({ bufferedBytes: 5 });
        expect(store.subscribe(store.prepare({ text: 'hello' })!.streamId, slow.subscriber).status).toBe('ok');
        slow.blockNextWrite();
        await pipeline.handlers().onChunk(Buffer.from('one'));
        expect(slow.destroyed()).toBe(1);
    });

    it('destroys subscribers instead of ending cleanly when synthesis fails mid-stream', async () => {
        const pipeline = deferredPipeline();
        const store = new TtsStreamSessionRegistry({ startPipeline: pipeline.start });
        const prepared = store.prepare({ text: 'hello' })!;
        const subscriber = makeSubscriber();
        expect(store.subscribe(prepared.streamId, subscriber.subscriber).status).toBe('ok');
        await pipeline.handlers().onChunk(Buffer.from('partial'));
        pipeline.reject(new Error('socket closed mid-stream'));
        await vi.waitFor(() => expect(subscriber.destroyed()).toBe(1));
        expect(subscriber.ended()).toBe(0);
    });

    it('limits one stream to four concurrent subscribers', () => {
        const pipeline = deferredPipeline();
        const store = new TtsStreamSessionRegistry({ startPipeline: pipeline.start, maxSubscribersPerStream: 4 });
        const prepared = store.prepare({ text: 'hello' })!;
        for (let i = 0; i < 4; i++) {
            expect(store.subscribe(prepared.streamId, makeSubscriber().subscriber).status).toBe('ok');
        }
        expect(store.subscribe(prepared.streamId, makeSubscriber().subscriber).status).toBe('capacity');
    });

    it('slides expiry while a subscriber is online but enforces the absolute cap', () => {
        const pipeline = deferredPipeline();
        const store = new TtsStreamSessionRegistry({
            startPipeline: pipeline.start,
            ttlMs: 1000,
            absoluteTtlMs: 3000,
        });
        const prepared = store.prepare({ text: 'hello' })!;
        expect(store.subscribe(prepared.streamId, makeSubscriber().subscriber).status).toBe('ok');
        vi.advanceTimersByTime(1000);
        expect(store.has(prepared.streamId)).toBe(true);
        vi.advanceTimersByTime(1000);
        expect(store.has(prepared.streamId)).toBe(true);
        vi.advanceTimersByTime(1000);
        expect(store.has(prepared.streamId)).toBe(false);
    });

    it('releases and aborts unclaimed prepared streams after 60 seconds', () => {
        const pipeline = deferredPipeline();
        const store = new TtsStreamSessionRegistry({
            startPipeline: pipeline.start,
            pendingClaimTimeoutMs: 60_000,
        });
        const prepared = store.prepare({ text: 'hello' })!;
        expect(pipeline.start).toHaveBeenCalledOnce();
        const signal = pipeline.signal();
        expect(signal.aborted).toBe(false);
        vi.advanceTimersByTime(59_999);
        expect(store.has(prepared.streamId)).toBe(true);
        vi.advanceTimersByTime(1);
        expect(store.has(prepared.streamId)).toBe(false);
        expect(signal.aborted).toBe(true);
    });

    it('limits active prepared streams per authenticated user to two', () => {
        const pipeline = deferredPipeline();
        const store = new TtsStreamSessionRegistry({ startPipeline: pipeline.start, maxActivePerUser: 2 });
        expect(store.prepare({ text: 'first' }, 'user-1')).not.toBeNull();
        expect(store.prepare({ text: 'second' }, 'user-1')).not.toBeNull();
        expect(store.prepare({ text: 'third' }, 'user-1')).toBeNull();
        expect(store.prepare({ text: 'other' }, 'user-2')).not.toBeNull();
        expect(store.prepare({ text: 'anonymous' })).not.toBeNull();
    });

    it('serves an HLS Event playlist, waits for the first segment, and packages clean MP3 segments', async () => {
        const frame = (n: number) => {
            const buf = Buffer.alloc(96, n);
            buf.set([0xff, 0xf3, 0x44, 0xc4]);
            return buf;
        };
        const id3 = Buffer.alloc(20);
        id3.write('ID3', 0, 'ascii');
        id3[3] = 4;
        id3[9] = 10;

        const pipeline = deferredPipeline();
        const store = new TtsStreamSessionRegistry({
            startPipeline: pipeline.start,
            hlsFirstSegmentMaxSeconds: 0.05, // 2 frames = 48ms
            hlsSegmentMaxSeconds: 0.08, // 3 frames = 72ms
        });
        const prepared = store.prepare({ text: 'hello' })!;

        // First playlist request starts synthesis and waits until segment 0 seals.
        const firstPromise = store.waitForHlsPlaylist(prepared.streamId);
        expect(pipeline.start).toHaveBeenCalledOnce();
        await pipeline.handlers().onChunk(Buffer.concat([id3, frame(1), frame(2)]));
        await flushMicrotasks();

        // Still waiting (2 frames = 48ms < 50ms); 3rd frame seals segment 0.
        await pipeline.handlers().onChunk(Buffer.concat([id3, frame(3)]));
        const first = await firstPromise;
        expect(first.status).toBe('ok');
        if (first.status !== 'ok') return;
        expect(first.firstRequest).toBe(true);
        expect(first.ended).toBe(false);
        expect(first.segmentCount).toBe(1);
        expect(first.playlist).toContain('seg/0.mp3');
        expect(first.playlist).not.toContain('#EXT-X-ENDLIST');

        // Segment 0 starts with the 73-byte ID3 PRIV timestamp (PTS=0) followed by pure frames 1..2 (ID3 stripped).
        const seg0 = store.getHlsSegment(prepared.streamId, 0);
        expect(seg0.status).toBe('ok');
        if (seg0.status !== 'ok') return;
        expect(seg0.body.length).toBe(73 + 2 * 96);
        expect(seg0.body.readBigUInt64BE(65)).toBe(0n);
        expect(seg0.body.subarray(73)).toEqual(Buffer.concat([frame(1), frame(2)]));

        // Byte range requests on segments work (206 / 416).
        const ranged = store.getHlsSegment(prepared.streamId, 0, { range: { start: 0, end: 9 } });
        expect(ranged.status).toBe('ok');
        if (ranged.status === 'ok') {
            expect(ranged.range).toEqual({ start: 0, end: 9 });
            expect(ranged.body.subarray(0, 3).toString('ascii')).toBe('ID3');
        }
        expect(store.getHlsSegment(prepared.streamId, 0, { range: { start: 9999 } })).toEqual({
            status: 'range_not_satisfiable',
            length: 73 + 2 * 96,
        });

        // Finish synthesis: remaining frame(3) seals into seg/1.mp3 and playlist gets #EXT-X-ENDLIST.
        pipeline.resolve();
        await flushMicrotasks();
        const finalPl = await store.waitForHlsPlaylist(prepared.streamId);
        expect(finalPl.status).toBe('ok');
        if (finalPl.status !== 'ok') return;
        expect(finalPl.firstRequest).toBe(false);
        expect(finalPl.ended).toBe(true);
        expect(finalPl.segmentCount).toBe(2);
        expect(finalPl.playlist).toContain('seg/1.mp3');
        expect(finalPl.playlist).toContain('#EXT-X-ENDLIST');

        // Segment 1 PTS = 0.048s * 90000 = 4320.
        const seg1 = store.getHlsSegment(prepared.streamId, 1);
        expect(seg1.status).toBe('ok');
        if (seg1.status === 'ok') {
            expect(seg1.body.readBigUInt64BE(65)).toBe(4320n);
            expect(seg1.body.subarray(73)).toEqual(frame(3));
        }

        // Resume with ?from=0.03s clips seg 0 to frame 1 and zeroes PTS via originFrame=1.
        const resumed = await store.waitForHlsPlaylist(prepared.streamId, { fromSeconds: 0.03 });
        expect(resumed.status).toBe('ok');
        if (resumed.status === 'ok') {
            expect(resumed.playlist).toContain('seg/0.mp3?fromFrame=1&originFrame=1');
            expect(resumed.playlist).toContain('seg/1.mp3?originFrame=1');
        }
        const clippedSeg0 = store.getHlsSegment(prepared.streamId, 0, { fromFrame: 1, originFrame: 1 });
        expect(clippedSeg0.status).toBe('ok');
        if (clippedSeg0.status === 'ok') {
            expect(clippedSeg0.body.readBigUInt64BE(65)).toBe(0n);
            expect(clippedSeg0.body.subarray(73)).toEqual(frame(2));
        }
        const shiftedSeg1 = store.getHlsSegment(prepared.streamId, 1, { originFrame: 1 });
        expect(shiftedSeg1.status).toBe('ok');
        if (shiftedSeg1.status === 'ok') {
            expect(shiftedSeg1.body.readBigUInt64BE(65)).toBe(2160n); // 0.024s * 90000
        }
    });

    it('keeps synthesis alive across HLS polls beyond disconnectGraceMs and cancels once polling stops', async () => {
        const frame = (n: number) => {
            const buf = Buffer.alloc(96, n);
            buf.set([0xff, 0xf3, 0x44, 0xc4]);
            return buf;
        };
        const pipeline = deferredPipeline();
        const store = new TtsStreamSessionRegistry({
            startPipeline: pipeline.start,
            disconnectGraceMs: 10_000,
            hlsFirstSegmentMaxSeconds: 0.02,
            hlsSegmentMaxSeconds: 0.02,
        });
        const prepared = store.prepare({ text: 'long message' })!;

        const pl = store.waitForHlsPlaylist(prepared.streamId);
        await pipeline.handlers().onChunk(Buffer.concat([frame(1), frame(2)]));
        expect((await pl).status).toBe('ok');

        // Poll every 8s past the 10s grace period: synthesis stays alive.
        vi.advanceTimersByTime(8_000);
        expect((await store.waitForHlsPlaylist(prepared.streamId)).status).toBe('ok');
        vi.advanceTimersByTime(8_000);
        expect(store.getHlsSegment(prepared.streamId, 0).status).toBe('ok');
        expect(pipeline.signal().aborted).toBe(false);

        // Once the client stops polling, synthesis cancels after disconnectGraceMs.
        vi.advanceTimersByTime(10_000);
        expect(pipeline.signal().aborted).toBe(true);
        expect(store.has(prepared.streamId)).toBe(false);
    });

    it('aborts a waiting HLS playlist request cleanly when the client disconnects', async () => {
        const pipeline = deferredPipeline();
        const store = new TtsStreamSessionRegistry({
            startPipeline: pipeline.start,
            disconnectGraceMs: 5_000,
        });
        const prepared = store.prepare({ text: 'hello' })!;
        const ac = new AbortController();
        const pending = store.waitForHlsPlaylist(prepared.streamId, {}, ac.signal);
        ac.abort();
        expect(await pending).toEqual({ status: 'aborted' });

        vi.advanceTimersByTime(5_000);
        expect(pipeline.signal().aborted).toBe(true);
    });
});

describe('startTtsStreamPipeline fallback boundary', () => {
    it('falls back to sentence REST synthesis when bidi session startup fails', async () => {
        mockBidi.mockRejectedValue(new TtsBidiStartupError('startup failed', { logId: 'log-id' }));
        const chunks: Buffer[] = [];
        await startTtsStreamPipeline({ text: '第一句。第二句。' }, {
            onChunk: async (chunk) => { chunks.push(chunk); },
        }, new AbortController().signal);

        expect(mockBidi).toHaveBeenCalledOnce();
        expect(mockSynthesize).toHaveBeenCalledTimes(2);
        expect(Buffer.concat(chunks).toString()).toBe('rest-mp3rest-mp3');
    });

    it('does not restart with REST after a post-start bidi failure', async () => {
        mockBidi.mockRejectedValue(new Error('socket closed mid-stream'));
        await expect(startTtsStreamPipeline({ text: 'hello' }, {
            onChunk: async () => undefined,
        }, new AbortController().signal)).rejects.toThrow('socket closed mid-stream');
        expect(mockSynthesize).not.toHaveBeenCalled();
    });

    it('uses REST directly when the operations switch is disabled', async () => {
        env.TTS_BIDI_ENABLED = false;
        const chunks: Buffer[] = [];
        await startTtsStreamPipeline({ text: 'hello' }, {
            onChunk: async (chunk) => { chunks.push(chunk); },
        }, new AbortController().signal);
        expect(mockBidi).not.toHaveBeenCalled();
        expect(mockSynthesize).toHaveBeenCalledOnce();
        expect(Buffer.concat(chunks).toString()).toBe('rest-mp3');
    });
});
