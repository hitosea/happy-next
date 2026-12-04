import { randomBytes } from 'node:crypto';
import { cleanForSpeech } from './cleanForSpeech';
import { env } from './env';
import { buildId3TimestampTag, HlsSegmenter, renderHlsPlaylist, sliceChunks } from './hlsAudio';
import { logError, logInfo, logWarn } from './log';
import { Mp3FrameIndex } from './mp3FrameIndex';
import { synthesize } from './tts';
import { synthesizeBidirectional, TtsBidiStartupError } from './ttsBidi';

// Finished audio lives as long as its stream: players download far faster than
// they play and iOS re-requests the URL mid-playback, so the audio must outlast
// the download by the whole listening time.
const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_ABSOLUTE_TTL_MS = 60 * 60 * 1000;
// Long enough for a client on a flaky network to reconnect and resume.
const DEFAULT_DISCONNECT_GRACE_MS = 60_000;
const DEFAULT_MAX_ACTIVE = 8;
const DEFAULT_MAX_ACTIVE_PER_USER = 2;
const DEFAULT_PENDING_CLAIM_TIMEOUT_MS = 60_000;
const DEFAULT_REPLAY_BUFFER_LIMIT_BYTES = 16 * 1024 * 1024;
const DEFAULT_SUBSCRIBER_BACKPRESSURE_LIMIT_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_SUBSCRIBERS_PER_STREAM = 4;
const SENTENCE_BOUNDARY = /[。！？!?；;\n]/;
const MAX_SENTENCE = 60;

export interface TtsStreamInput {
    text: string;
    voiceType?: string;
    speechRate?: number;
}

export interface PreparedTtsStream {
    streamId: string;
    expiresAt: string;
}

export interface TtsAudioSubscriber {
    write(chunk: Buffer): boolean | void;
    end(): unknown;
    destroy(error?: Error): unknown;
    once?(event: 'drain', listener: () => void): unknown;
    off?(event: 'drain', listener: () => void): unknown;
    readonly bufferedBytes?: number;
}

export interface TtsStreamPipelineHandlers {
    onChunk: (chunk: Buffer) => Promise<void>;
    /** Latency tracing: no value = timestamp a milestone (first call wins); a value = record a label. */
    trace?: (key: string, value?: string) => void;
}

export type TtsStreamPipeline = (
    input: TtsStreamInput,
    handlers: TtsStreamPipelineHandlers,
    signal: AbortSignal,
) => Promise<void>;

type TtsStreamState = 'pending' | 'running' | 'complete' | 'failed';

interface TtsSubscriberState {
    subscriber: TtsAudioSubscriber;
    live: boolean;
    closed: boolean;
    queuedBytes: number;
    tail: Promise<void>;
    drainWaiters: Array<() => void>;
}

interface TtsStreamRecord extends PreparedTtsStream {
    input: TtsStreamInput;
    userId?: string;
    createdAtMs: number;
    expiresAtMs: number;
    absoluteExpiresAtMs: number;
    state: TtsStreamState;
    chunks: Buffer[];
    chunkBytes: number;
    nonReplayable: boolean;
    frames: Mp3FrameIndex;
    hls: HlsSegmenter;
    hlsWaiters: Set<() => void>;
    hlsActive: boolean;
    /** True once a client has subscribed or requested the HLS playlist. */
    claimed: boolean;
    /** Milestones ("+123ms" since prepare) and labels, in insertion order, for the timing log line. */
    timing: Record<string, string>;
    subscribers: Map<TtsAudioSubscriber, TtsSubscriberState>;
    controller: AbortController;
    expiryTimer?: ReturnType<typeof setTimeout>;
    pendingTimer?: ReturnType<typeof setTimeout>;
    disconnectTimer?: ReturnType<typeof setTimeout>;
}

export interface TtsStreamSessionRegistryOptions {
    startPipeline: TtsStreamPipeline;
    ttlMs?: number;
    absoluteTtlMs?: number;
    disconnectGraceMs?: number;
    maxActive?: number;
    maxActivePerUser?: number;
    pendingClaimTimeoutMs?: number;
    replayBufferLimitBytes?: number;
    subscriberBackpressureLimitBytes?: number;
    maxSubscribersPerStream?: number;
    hlsFirstSegmentMaxSeconds?: number;
    hlsSegmentMaxSeconds?: number;
    now?: () => number;
    onPipelineError?: (error: unknown, streamId: string) => void;
    /** One summary line per stream once synthesis ends, for first-audio latency analysis. */
    onTiming?: (line: string) => void;
}

export interface TtsStreamStatus {
    state: TtsStreamState;
    /** Seconds of audio synthesized so far (the total once complete/failed). */
    durationSeconds: number;
    /** Whether a new subscriber can still replay or resume this stream. */
    replayable: boolean;
}

/** A single HTTP byte range: `bytes=start-end`, `bytes=start-` or the suffix `bytes=-length`. */
export type TtsByteRangeRequest = { start: number; end?: number } | { suffix: number };

export interface TtsSubscribeOptions {
    /** Resume a dropped listener at the frame playing then (the app's `?from=`). */
    fromSeconds?: number;
    /** Byte range of the audio served from `fromSeconds`; honored once synthesis is complete. */
    range?: TtsByteRangeRequest;
}

export type TtsStreamSubscribeResult =
    | {
        status: 'ok';
        unsubscribe: () => void;
        /** Total bytes served from `fromSeconds`, known once synthesis is complete. */
        length?: number;
        /** The range being served (inclusive), when one was requested and honored. */
        range?: { start: number; end: number };
    }
    | { status: 'not_found' }
    | { status: 'gone' }
    | { status: 'capacity' }
    | { status: 'range_not_satisfiable'; length: number };

export interface TtsHlsPlaylistOptions {
    fromSeconds?: number;
}

export type TtsHlsPlaylistResult =
    | { status: 'ok'; playlist: string; segmentCount: number; ended: boolean; firstRequest: boolean }
    | { status: 'not_found' }
    | { status: 'gone' }
    | { status: 'failed' }
    | { status: 'aborted' };

export interface TtsHlsSegmentOptions {
    fromFrame?: number;
    originFrame?: number;
    range?: TtsByteRangeRequest;
}

export type TtsHlsSegmentResult =
    | { status: 'ok'; body: Buffer; length: number; range?: { start: number; end: number } }
    | { status: 'not_found' }
    | { status: 'gone' }
    | { status: 'range_not_satisfiable'; length: number };

/** Inclusive byte bounds of `range` within `length` bytes, or null when it is not satisfiable. */
function resolveByteRange(range: TtsByteRangeRequest, length: number): { start: number; end: number } | null {
    if ('suffix' in range) {
        if (range.suffix <= 0 || length === 0) return null;
        return { start: Math.max(0, length - range.suffix), end: length - 1 };
    }
    if (range.start >= length) return null;
    return { start: range.start, end: Math.min(range.end ?? length - 1, length - 1) };
}

/** Log-safe prefix of a stream id (the full id is a capability token). */
export function shortStreamId(streamId: string): string {
    return streamId.slice(0, 8);
}

function unrefTimer(timer: ReturnType<typeof setTimeout>) {
    timer.unref?.();
    return timer;
}

export class TtsStreamSessionRegistry {
    private readonly sessions = new Map<string, TtsStreamRecord>();
    private readonly ttlMs: number;
    private readonly absoluteTtlMs: number;
    private readonly disconnectGraceMs: number;
    private readonly maxActive: number;
    private readonly maxActivePerUser: number;
    private readonly pendingClaimTimeoutMs: number;
    private readonly replayBufferLimitBytes: number;
    private readonly subscriberBackpressureLimitBytes: number;
    private readonly maxSubscribersPerStream: number;
    private readonly now: () => number;

    // Capability-token streams keep replay buffers bounded and respect HTTP backpressure.
    constructor(private readonly options: TtsStreamSessionRegistryOptions) {
        this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
        this.absoluteTtlMs = options.absoluteTtlMs ?? DEFAULT_ABSOLUTE_TTL_MS;
        this.disconnectGraceMs = options.disconnectGraceMs ?? DEFAULT_DISCONNECT_GRACE_MS;
        this.maxActive = options.maxActive ?? DEFAULT_MAX_ACTIVE;
        this.maxActivePerUser = options.maxActivePerUser ?? DEFAULT_MAX_ACTIVE_PER_USER;
        this.pendingClaimTimeoutMs = options.pendingClaimTimeoutMs ?? DEFAULT_PENDING_CLAIM_TIMEOUT_MS;
        this.replayBufferLimitBytes = options.replayBufferLimitBytes ?? DEFAULT_REPLAY_BUFFER_LIMIT_BYTES;
        this.subscriberBackpressureLimitBytes = options.subscriberBackpressureLimitBytes ?? DEFAULT_SUBSCRIBER_BACKPRESSURE_LIMIT_BYTES;
        this.maxSubscribersPerStream = options.maxSubscribersPerStream ?? DEFAULT_MAX_SUBSCRIBERS_PER_STREAM;
        this.now = options.now ?? Date.now;
    }

    prepare(input: TtsStreamInput, userId?: string): PreparedTtsStream | null {
        if (this.activeCount() >= this.maxActive) return null;
        if (userId && this.activeCount(userId) >= this.maxActivePerUser) return null;

        const streamId = randomBytes(32).toString('base64url');
        const createdAtMs = this.now();
        const expiresAtMs = createdAtMs + this.ttlMs;
        const record: TtsStreamRecord = {
            streamId,
            input,
            userId,
            createdAtMs,
            expiresAt: new Date(expiresAtMs).toISOString(),
            expiresAtMs,
            absoluteExpiresAtMs: createdAtMs + this.absoluteTtlMs,
            state: 'pending',
            chunks: [],
            chunkBytes: 0,
            nonReplayable: false,
            frames: new Mp3FrameIndex(),
            hls: new HlsSegmenter(this.options.hlsFirstSegmentMaxSeconds, this.options.hlsSegmentMaxSeconds),
            hlsWaiters: new Set(),
            hlsActive: false,
            claimed: false,
            timing: { chars: String(input.text.length) },
            subscribers: new Map(),
            controller: new AbortController(),
        };
        this.sessions.set(streamId, record);
        this.rescheduleExpiry(record);
        record.pendingTimer = unrefTimer(setTimeout(() => {
            if (!record.claimed) this.release(record);
        }, this.pendingClaimTimeoutMs));
        // Start LLM cleaning and TTS handshake immediately while the client
        // receives the prepare response and opens the audio/HLS stream.
        this.start(record);
        return { streamId, expiresAt: record.expiresAt };
    }

    has(streamId: string): boolean {
        return !!this.getLive(streamId);
    }

    status(streamId: string): TtsStreamStatus | null {
        const record = this.getLive(streamId);
        if (!record) return null;
        return {
            state: record.state,
            durationSeconds: record.frames.durationSeconds,
            replayable: !record.nonReplayable,
        };
    }

    subscribe(streamId: string, subscriber: TtsAudioSubscriber, options: TtsSubscribeOptions = {}): TtsStreamSubscribeResult {
        const record = this.getLive(streamId);
        if (!record) return { status: 'not_found' };
        if (record.nonReplayable) return { status: 'gone' };
        if (record.subscribers.size >= this.maxSubscribersPerStream) return { status: 'capacity' };

        const fromByte = record.frames.byteOffsetAt(options.fromSeconds ?? 0);
        // Length and ranges only exist once the audio is final. Players re-request
        // a finished stream mid-playback (iOS does) with the range they still need;
        // answering from byte zero would restart the speech.
        const length = record.state === 'complete' ? record.chunkBytes - fromByte : undefined;
        let range: { start: number; end: number } | undefined;
        if (length !== undefined && options.range) {
            range = resolveByteRange(options.range, length) ?? undefined;
            if (!range) return { status: 'range_not_satisfiable', length };
        }

        record.claimed = true;
        if (record.disconnectTimer) {
            clearTimeout(record.disconnectTimer);
            record.disconnectTimer = undefined;
        }
        if (record.pendingTimer) {
            clearTimeout(record.pendingTimer);
            record.pendingTimer = undefined;
        }
        this.extendExpiryForActiveSubscribers(record);

        const state: TtsSubscriberState = {
            subscriber,
            live: false,
            closed: false,
            queuedBytes: 0,
            tail: Promise.resolve(),
            drainWaiters: [],
        };
        record.subscribers.set(subscriber, state);
        this.trace(record, 'subscribe');
        void this.attachSubscriber(
            record,
            state,
            fromByte + (range?.start ?? 0),
            range ? fromByte + range.end + 1 : Infinity,
        );
        if (record.state === 'pending') this.start(record);

        let detached = false;
        return { status: 'ok', length, range, unsubscribe: () => {
            if (detached) return;
            detached = true;
            state.closed = true;
            record.subscribers.delete(subscriber);
            if (record.subscribers.size === 0 && record.hlsWaiters.size === 0) this.extendExpiryWithoutSubscribers(record);
            if (record.state === 'running' && record.subscribers.size === 0 && record.hlsWaiters.size === 0) {
                this.scheduleDisconnectRelease(record);
            }
        } };
    }

    activeCount(userId?: string): number {
        let count = 0;
        for (const record of this.sessions.values()) {
            if (userId && record.userId !== userId) continue;
            if (record.state === 'pending' || record.state === 'running') count++;
        }
        return count;
    }

    /**
     * Serve an HLS Event playlist (`playlist.m3u8`). Starts synthesis on the
     * first request and waits until at least one segment covering `fromSeconds`
     * is sealed (or synthesis ends) so AVPlayer never sees an empty live list.
     */
    async waitForHlsPlaylist(
        streamId: string,
        options: TtsHlsPlaylistOptions = {},
        signal?: AbortSignal,
    ): Promise<TtsHlsPlaylistResult> {
        const record = this.getLive(streamId);
        if (!record) return { status: 'not_found' };
        if (record.nonReplayable) return { status: 'gone' };

        const firstRequest = !record.hlsActive;
        record.hlsActive = true;
        record.claimed = true;
        if (record.pendingTimer) {
            clearTimeout(record.pendingTimer);
            record.pendingTimer = undefined;
        }
        this.trace(record, 'subscribe');
        if (record.state === 'pending') this.start(record);
        this.touchHls(record);

        const tryBuild = (): TtsHlsPlaylistResult | null => {
            if (this.sessions.get(streamId) !== record) return { status: 'not_found' };
            if (record.nonReplayable) return { status: 'gone' };
            const ended = record.state === 'complete' || record.state === 'failed';
            const rendered = renderHlsPlaylist(record.hls.all(), record.frames, {
                ended,
                fromSeconds: options.fromSeconds,
            });
            if (rendered.segmentCount > 0) {
                return { status: 'ok', playlist: rendered.body, segmentCount: rendered.segmentCount, ended, firstRequest };
            }
            if (record.state === 'failed') return { status: 'failed' };
            if (record.state === 'complete') {
                return { status: 'ok', playlist: rendered.body, segmentCount: 0, ended: true, firstRequest };
            }
            return null;
        };

        const immediate = tryBuild();
        if (immediate) return immediate;
        if (signal?.aborted) return { status: 'aborted' };

        return await new Promise<TtsHlsPlaylistResult>((resolve) => {
            const cleanup = () => {
                record.hlsWaiters.delete(onUpdate);
                signal?.removeEventListener('abort', onAbort);
            };
            const finishWait = (result: TtsHlsPlaylistResult) => {
                cleanup();
                if (this.sessions.get(streamId) === record) {
                    if (result.status === 'aborted') {
                        if (record.state === 'running' && record.subscribers.size === 0 && record.hlsWaiters.size === 0) {
                            this.scheduleDisconnectRelease(record);
                        }
                    } else {
                        this.touchHls(record);
                    }
                }
                resolve(result);
            };
            const onUpdate = () => {
                const next = tryBuild();
                if (next) finishWait(next);
            };
            const onAbort = () => finishWait({ status: 'aborted' });

            record.hlsWaiters.add(onUpdate);
            if (record.disconnectTimer) {
                clearTimeout(record.disconnectTimer);
                record.disconnectTimer = undefined;
            }
            signal?.addEventListener('abort', onAbort, { once: true });
        });
    }

    /** Serve one immutable Packed Audio MP3 segment with its ID3 PRIV timestamp header. */
    getHlsSegment(streamId: string, index: number, options: TtsHlsSegmentOptions = {}): TtsHlsSegmentResult {
        const record = this.getLive(streamId);
        if (!record) return { status: 'not_found' };
        if (record.nonReplayable) return { status: 'gone' };
        this.touchHls(record);

        const seg = record.hls.getSegment(index);
        if (!seg) return { status: 'not_found' };

        const startFrame = options.fromFrame ?? seg.startFrame;
        if (!Number.isInteger(startFrame) || startFrame < seg.startFrame || startFrame >= seg.endFrame) {
            return { status: 'not_found' };
        }
        const originFrame = options.originFrame ?? 0;
        if (!Number.isInteger(originFrame) || originFrame < 0 || originFrame > startFrame || originFrame >= record.frames.frameCount) {
            return { status: 'not_found' };
        }

        const ptsSeconds = record.frames.frameTime(startFrame) - record.frames.frameTime(originFrame);
        const spans = record.frames.byteSpans(startFrame, seg.endFrame);
        const fullBody = Buffer.concat([buildId3TimestampTag(ptsSeconds), sliceChunks(record.chunks, spans)]);
        if (options.range) {
            const resolved = resolveByteRange(options.range, fullBody.length);
            if (!resolved) return { status: 'range_not_satisfiable', length: fullBody.length };
            return {
                status: 'ok',
                body: fullBody.subarray(resolved.start, resolved.end + 1),
                length: fullBody.length,
                range: resolved,
            };
        }
        return { status: 'ok', body: fullBody, length: fullBody.length };
    }

    size(): number {
        return this.sessions.size;
    }

    private getLive(streamId: string): TtsStreamRecord | undefined {
        const record = this.sessions.get(streamId);
        if (!record) return undefined;
        if (this.now() >= record.absoluteExpiresAtMs
            || (record.subscribers.size === 0 && record.hlsWaiters.size === 0 && record.expiresAtMs <= this.now())) {
            this.expire(streamId);
            return undefined;
        }
        return record;
    }

    private touchHls(record: TtsStreamRecord) {
        if (this.sessions.get(record.streamId) !== record) return;
        if (record.pendingTimer) {
            clearTimeout(record.pendingTimer);
            record.pendingTimer = undefined;
        }
        this.extendExpiryForActiveSubscribers(record);
        if (record.state === 'running') {
            if (record.disconnectTimer) {
                clearTimeout(record.disconnectTimer);
                record.disconnectTimer = undefined;
            }
            if (record.subscribers.size === 0 && record.hlsWaiters.size === 0) {
                this.scheduleDisconnectRelease(record);
            }
        }
    }

    private notifyHlsWaiters(record: TtsStreamRecord) {
        for (const wake of Array.from(record.hlsWaiters)) wake();
    }

    private start(record: TtsStreamRecord) {
        record.state = 'running';
        void this.options.startPipeline(record.input, {
            onChunk: (chunk) => this.publish(record, chunk),
            trace: (key, value) => this.trace(record, key, value),
        }, record.controller.signal).then(() => {
            this.logTiming(record, 'complete');
            if (this.sessions.get(record.streamId) !== record) return;
            record.state = 'complete';
            if (!record.nonReplayable) record.hls.sealRemaining(record.frames);
            this.notifyHlsWaiters(record);
            this.endSubscribers(record);
        }).catch((error) => {
            this.logTiming(record, record.controller.signal.aborted ? 'aborted' : 'failed');
            if (this.sessions.get(record.streamId) !== record) return;
            record.state = 'failed';
            if (!record.nonReplayable) record.hls.sealRemaining(record.frames);
            this.notifyHlsWaiters(record);
            this.destroySubscribers(record, error instanceof Error ? error : undefined);
            if (!record.controller.signal.aborted) {
                this.options.onPipelineError?.(error, record.streamId);
            }
        });
    }

    private trace(record: TtsStreamRecord, key: string, value?: string) {
        if (value !== undefined) {
            const prev = record.timing[key];
            record.timing[key] = prev ? `${prev}>${value}` : value;
        } else if (!(key in record.timing)) {
            record.timing[key] = `+${this.now() - record.createdAtMs}ms`;
        }
    }

    private logTiming(record: TtsStreamRecord, outcome: 'complete' | 'failed' | 'aborted') {
        if (!this.options.onTiming) return;
        const fields = [`id=${shortStreamId(record.streamId)}`, ...Object.entries(record.timing).map(([key, value]) => `${key}=${value}`)];
        fields.push(`end=+${this.now() - record.createdAtMs}ms`, `audio=${record.frames.durationSeconds.toFixed(1)}s`, `outcome=${outcome}`);
        this.options.onTiming(fields.join(' '));
    }

    private async publish(record: TtsStreamRecord, chunk: Buffer) {
        if (this.sessions.get(record.streamId) !== record || record.state !== 'running' || chunk.length === 0) return;
        this.trace(record, 'firstAudio');
        const stored = Buffer.from(chunk);
        record.frames.push(stored);
        if (!record.nonReplayable && record.chunkBytes + stored.length <= this.replayBufferLimitBytes) {
            record.chunks.push(stored);
            record.chunkBytes += stored.length;
            if (record.hls.sealReady(record.frames) > 0) this.notifyHlsWaiters(record);
        } else if (!record.nonReplayable) {
            const prevChunkBytes = record.chunkBytes;
            record.chunks = [];
            record.chunkBytes = 0;
            record.nonReplayable = true;
            // Promote any subscriber that already queued all stored bytes so it
            // transitions cleanly to live delivery without missing this chunk.
            for (const sub of record.subscribers.values()) {
                if (!sub.live && !sub.closed && sub.queuedBytes >= prevChunkBytes) {
                    sub.live = true;
                }
            }
            this.notifyHlsWaiters(record);
        }
        const targets = Array.from(record.subscribers.values())
            .filter((state) => state.live);
        await Promise.all(targets.map((state) => this.enqueueWrite(record, state, stored)));
        if (record.claimed && record.subscribers.size === 0 && record.hlsWaiters.size === 0) {
            this.scheduleDisconnectRelease(record);
        }
    }

    /** Replays stored chunks over [startByte, endByte), then follows live audio. */
    private async attachSubscriber(record: TtsStreamRecord, state: TtsSubscriberState, startByte: number, endByte: number) {
        let index = 0;
        let offset = 0;
        try {
            while (!state.closed && !state.live && !record.nonReplayable && index < record.chunks.length && offset < endByte) {
                const chunk = record.chunks[index];
                const nextOffset = offset + chunk.length;
                index++;
                if (nextOffset > startByte) {
                    const slice = chunk.subarray(Math.max(0, startByte - offset), endByte - offset);
                    offset = nextOffset;
                    state.queuedBytes = offset;
                    await this.enqueueWrite(record, state, slice);
                } else {
                    offset = nextOffset;
                    state.queuedBytes = offset;
                }
            }
            if (state.closed || state.live || this.sessions.get(record.streamId) !== record) return;
            if (record.nonReplayable) {
                this.dropSubscriber(record, state, 'destroy', new Error('TTS stream is no longer replayable'));
                return;
            }
            if (record.state === 'complete') {
                await state.tail;
                this.dropSubscriber(record, state, 'end');
                return;
            }
            if (record.state === 'failed') {
                await state.tail;
                this.dropSubscriber(record, state, 'destroy', new Error('TTS stream synthesis failed'));
                return;
            }
            state.live = true;
        } catch (error) {
            this.dropSubscriber(record, state, 'destroy', error instanceof Error ? error : undefined);
        }
    }

    private enqueueWrite(record: TtsStreamRecord, state: TtsSubscriberState, chunk: Buffer): Promise<void> {
        state.tail = state.tail.then(() => this.writeWithBackpressure(record, state, chunk));
        state.tail.catch(() => undefined);
        return state.tail;
    }

    private async writeWithBackpressure(record: TtsStreamRecord, state: TtsSubscriberState, chunk: Buffer) {
        if (state.closed) return;
        let drained = true;
        try {
            drained = state.subscriber.write(chunk) !== false;
        } catch (error) {
            this.dropSubscriber(record, state, 'destroy', error instanceof Error ? error : undefined);
            return;
        }
        if (drained || state.closed) return;
        if ((state.subscriber.bufferedBytes ?? 0) > this.subscriberBackpressureLimitBytes) {
            this.dropSubscriber(record, state, 'destroy', new Error('TTS subscriber backpressure limit exceeded'));
            return;
        }
        await new Promise<void>((resolve, reject) => {
            if (state.closed) {
                resolve();
                return;
            }
            const onDrain = () => {
                cleanup();
                resolve();
            };
            const cleanup = () => {
                state.subscriber.off?.('drain', onDrain);
                const index = state.drainWaiters.indexOf(onDrain);
                if (index >= 0) state.drainWaiters.splice(index, 1);
            };
            if (!state.subscriber.once) {
                resolve();
                return;
            }
            state.drainWaiters.push(onDrain);
            state.subscriber.once('drain', onDrain);
            state.tail.catch((error) => {
                cleanup();
                reject(error);
            });
        });
    }

    private endSubscribers(record: TtsStreamRecord) {
        if (record.disconnectTimer) {
            clearTimeout(record.disconnectTimer);
            record.disconnectTimer = undefined;
        }
        for (const state of Array.from(record.subscribers.values())) {
            this.dropSubscriber(record, state, 'end');
        }
    }

    private destroySubscribers(record: TtsStreamRecord, error?: Error) {
        if (record.disconnectTimer) {
            clearTimeout(record.disconnectTimer);
            record.disconnectTimer = undefined;
        }
        for (const state of Array.from(record.subscribers.values())) {
            this.dropSubscriber(record, state, 'destroy', error);
        }
    }

    private dropSubscriber(record: TtsStreamRecord, state: TtsSubscriberState, mode: 'end' | 'destroy', error?: Error) {
        if (state.closed) return;
        state.closed = true;
        for (const waiter of state.drainWaiters.splice(0)) waiter();
        record.subscribers.delete(state.subscriber);
        try {
            if (mode === 'end') state.subscriber.end();
            else state.subscriber.destroy(error);
        } catch {
        }
        if (record.subscribers.size === 0) this.extendExpiryWithoutSubscribers(record);
    }

    private scheduleDisconnectRelease(record: TtsStreamRecord) {
        if (record.disconnectTimer || record.state !== 'running') return;
        record.disconnectTimer = unrefTimer(setTimeout(() => {
            record.disconnectTimer = undefined;
            if (record.state === 'running' && record.subscribers.size === 0 && record.hlsWaiters.size === 0) {
                this.release(record);
            }
        }, this.disconnectGraceMs));
    }

    private extendExpiryForActiveSubscribers(record: TtsStreamRecord) {
        if (this.sessions.get(record.streamId) !== record) return;
        record.expiresAtMs = Math.min(this.now() + this.ttlMs, record.absoluteExpiresAtMs);
        this.rescheduleExpiry(record);
    }

    private extendExpiryWithoutSubscribers(record: TtsStreamRecord) {
        if (this.sessions.get(record.streamId) !== record || record.subscribers.size > 0) return;
        record.expiresAtMs = Math.min(this.now() + this.ttlMs, record.absoluteExpiresAtMs);
        this.rescheduleExpiry(record);
    }

    private rescheduleExpiry(record: TtsStreamRecord) {
        if (record.expiryTimer) clearTimeout(record.expiryTimer);
        const dueAt = Math.min(record.expiresAtMs, record.absoluteExpiresAtMs);
        record.expiryTimer = unrefTimer(setTimeout(() => this.handleExpiry(record.streamId), Math.max(0, dueAt - this.now())));
    }

    private handleExpiry(streamId: string) {
        const record = this.sessions.get(streamId);
        if (!record) return;
        if (this.now() >= record.absoluteExpiresAtMs) {
            this.release(record);
            return;
        }
        if (record.subscribers.size > 0 || record.hlsWaiters.size > 0) {
            this.extendExpiryForActiveSubscribers(record);
            return;
        }
        if (this.now() >= record.expiresAtMs) this.release(record);
        else this.rescheduleExpiry(record);
    }

    private expire(streamId: string) {
        const record = this.sessions.get(streamId);
        if (!record) return;
        this.release(record);
    }

    private release(record: TtsStreamRecord) {
        if (this.sessions.get(record.streamId) !== record) return;
        this.sessions.delete(record.streamId);
        record.state = 'failed';
        if (record.expiryTimer) clearTimeout(record.expiryTimer);
        if (record.pendingTimer) clearTimeout(record.pendingTimer);
        if (record.disconnectTimer) clearTimeout(record.disconnectTimer);
        record.controller.abort();
        this.notifyHlsWaiters(record);
        this.destroySubscribers(record, new Error('TTS stream expired'));
    }
}

async function cleanIntoBidi(
    input: TtsStreamInput,
    signal: AbortSignal,
    sendText: (delta: string) => Promise<void>,
    trace?: TtsStreamPipelineHandlers['trace'],
) {
    const complete = await cleanForSpeech(input.text, (delta) => {
        trace?.('textFirst');
        return sendText(delta);
    }, signal, (mode) => trace?.('llm', mode));
    if (!complete && !signal.aborted) {
        logWarn('TTS bidi text cleaning ended after partial output', { chars: input.text.length });
        throw new Error('TTS bidi text cleaning ended after partial output');
    }
}

async function streamRestFallback(
    input: TtsStreamInput,
    handlers: TtsStreamPipelineHandlers,
    signal: AbortSignal,
) {
    let buffer = '';

    const sendSentence = async (raw: string) => {
        const sentence = raw.trim();
        if (!sentence || signal.aborted) return;
        handlers.trace?.('textFirst');
        const result = await synthesize(sentence, {
            voiceType: input.voiceType,
            speechRate: input.speechRate,
            signal,
        });
        if (!signal.aborted) await handlers.onChunk(Buffer.from(result.audioBase64, 'base64'));
    };

    const drain = async (final: boolean) => {
        for (;;) {
            const match = buffer.match(SENTENCE_BOUNDARY);
            if (match?.index !== undefined) {
                const cut = match.index + 1;
                await sendSentence(buffer.slice(0, cut));
                buffer = buffer.slice(cut);
                continue;
            }
            if (buffer.length > MAX_SENTENCE) {
                await sendSentence(buffer.slice(0, MAX_SENTENCE));
                buffer = buffer.slice(MAX_SENTENCE);
                continue;
            }
            break;
        }
        if (final && buffer.trim()) {
            await sendSentence(buffer);
            buffer = '';
        }
    };

    const complete = await cleanForSpeech(input.text, async (piece) => {
        buffer += piece;
        await drain(false);
    }, signal, (mode) => handlers.trace?.('llm', mode));
    await drain(true);
    if (!complete && !signal.aborted) {
        logWarn('TTS REST fallback text cleaning ended after partial output', { chars: input.text.length });
        throw new Error('TTS REST fallback text cleaning ended after partial output');
    }
}

export const startTtsStreamPipeline: TtsStreamPipeline = async (input, handlers, signal) => {
    if (env.TTS_BIDI_ENABLED) {
        handlers.trace?.('path', 'bidi');
        try {
            await synthesizeBidirectional({
                voiceType: input.voiceType,
                speechRate: input.speechRate,
                signal,
                onAudio: handlers.onChunk,
                onSessionStarted: () => handlers.trace?.('bidiReady'),
                produceText: (sendText, producerSignal) => cleanIntoBidi(input, producerSignal, sendText, handlers.trace),
            });
            return;
        } catch (error) {
            if (!(error instanceof TtsBidiStartupError) || signal.aborted) throw error;
            logWarn('TTS bidi startup failed; using REST fallback', {
                error: error.message,
                logId: error.logId,
            });
        }
    }

    handlers.trace?.('path', 'rest');
    await streamRestFallback(input, handlers, signal);
};

export const ttsStreamSessionStore = new TtsStreamSessionRegistry({
    startPipeline: startTtsStreamPipeline,
    onPipelineError: (error) => {
        logError('TTS stream synthesis ended early', { error });
    },
    onTiming: (line) => logInfo(`TTS stream timing ${line}`),
});
