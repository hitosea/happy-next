import type { ByteSpan, Mp3FrameIndex } from './mp3FrameIndex';

// RFC 8216 Section 3.4 Packed Audio (raw MP3 segments with ID3 PRIV timestamp)
// for iOS AVPlayer. Event playlists grow as synthesis runs and terminate with
// #EXT-X-ENDLIST; each sealed segment is immutable and has a fixed byte length,
// so AVPlayer never restarts from byte zero mid-playback.

/** Shorter first segment minimizes time-to-first-audio (~0.7s audio before first playlist seals). */
export const HLS_FIRST_SEGMENT_MAX_SECONDS = 0.7;
/** Every segment stays <= 2.0s so EXT-X-TARGETDURATION:2 is always valid and refreshes stay snappy. */
export const HLS_SEGMENT_MAX_SECONDS = 2.0;
export const HLS_TARGET_DURATION_SECONDS = 2;

const ID3_TIMESTAMP_OWNER = Buffer.from('com.apple.streaming.transportStreamTimestamp\0', 'ascii'); // 45 bytes
const ID3_PRIV_BODY_SIZE = ID3_TIMESTAMP_OWNER.length + 8; // 53 bytes (0x35)
const ID3_TAG_BODY_SIZE = 10 + ID3_PRIV_BODY_SIZE; // 63 bytes (0x3f)
const PTS_MASK_33BIT = (1n << 33n) - 1n;

export interface HlsSegment {
    index: number;
    startFrame: number;
    /** Exclusive frame index in Mp3FrameIndex. */
    endFrame: number;
    startSeconds: number;
    durationSeconds: number;
}

/**
 * 73-byte ID3v2.4 tag carrying the RFC 8216 Section 3.4 PRIV frame
 * `com.apple.streaming.transportStreamTimestamp` at 90 kHz clock resolution.
 */
export function buildId3TimestampTag(ptsSeconds: number): Buffer {
    const tag = Buffer.alloc(10 + ID3_TAG_BODY_SIZE);
    // ID3v2.4 header (10 bytes)
    tag.write('ID3', 0, 'ascii');
    tag[3] = 4; // major version 4
    tag[4] = 0; // revision 0
    tag[5] = 0; // flags
    tag[6] = 0;
    tag[7] = 0;
    tag[8] = 0;
    tag[9] = ID3_TAG_BODY_SIZE; // synchsafe (< 128)
    // PRIV frame header (10 bytes)
    tag.write('PRIV', 10, 'ascii');
    tag[14] = 0;
    tag[15] = 0;
    tag[16] = 0;
    tag[17] = ID3_PRIV_BODY_SIZE; // synchsafe & big-endian (< 128)
    tag[18] = 0;
    tag[19] = 0;
    // PRIV body: owner\0 + 64-bit big-endian 90kHz PTS (upper 31 bits zero)
    ID3_TIMESTAMP_OWNER.copy(tag, 20);
    const pts90k = BigInt(Math.max(0, Math.round(ptsSeconds * 90_000))) & PTS_MASK_33BIT;
    tag.writeBigUInt64BE(pts90k, 20 + ID3_TIMESTAMP_OWNER.length);
    return tag;
}

/**
 * Incrementally seals immutable MP3 frame ranges into HLS segments without
 * copying audio bytes. Once sealed, a segment's frame bounds and duration never change.
 */
export class HlsSegmenter {
    private readonly segments: HlsSegment[] = [];
    private sealedFrames = 0;

    constructor(
        private readonly firstSegmentMaxSeconds = HLS_FIRST_SEGMENT_MAX_SECONDS,
        private readonly segmentMaxSeconds = HLS_SEGMENT_MAX_SECONDS,
    ) {}

    get count(): number {
        return this.segments.length;
    }

    getSegment(index: number): HlsSegment | undefined {
        return this.segments[index];
    }

    all(): readonly HlsSegment[] {
        return this.segments;
    }

    /** Seal any full segments ready in `frames`. Returns how many new segments were sealed. */
    sealReady(frames: Mp3FrameIndex): number {
        let added = 0;
        const totalFrames = frames.frameCount;
        while (this.sealedFrames < totalFrames) {
            const maxDuration = this.segments.length === 0 ? this.firstSegmentMaxSeconds : this.segmentMaxSeconds;
            const startFrame = this.sealedFrames;
            const startSeconds = frames.frameTime(startFrame);
            let endFrame = startFrame;
            let duration = 0;
            let reachedLimit = false;
            while (endFrame < totalFrames) {
                const frameDur = frames.frameDuration(endFrame);
                if (endFrame > startFrame && duration + frameDur > maxDuration) {
                    reachedLimit = true;
                    break;
                }
                duration += frameDur;
                endFrame++;
                if (duration >= maxDuration) {
                    reachedLimit = true;
                    break;
                }
            }
            if (!reachedLimit) break;
            this.segments.push({
                index: this.segments.length,
                startFrame,
                endFrame,
                startSeconds,
                durationSeconds: duration,
            });
            this.sealedFrames = endFrame;
            added++;
        }
        return added;
    }

    /** Seal any remaining trailing frames once synthesis has ended. */
    sealRemaining(frames: Mp3FrameIndex): number {
        let added = this.sealReady(frames);
        const totalFrames = frames.frameCount;
        if (this.sealedFrames < totalFrames) {
            const startFrame = this.sealedFrames;
            const startSeconds = frames.frameTime(startFrame);
            const duration = frames.durationSeconds - startSeconds;
            this.segments.push({
                index: this.segments.length,
                startFrame,
                endFrame: totalFrames,
                startSeconds,
                durationSeconds: duration,
            });
            this.sealedFrames = totalFrames;
            added++;
        }
        return added;
    }
}

export interface RenderHlsPlaylistOptions {
    ended: boolean;
    fromSeconds?: number;
}

export interface RenderedHlsPlaylist {
    body: string;
    segmentCount: number;
}

/**
 * Render an RFC 8216 Event Media Playlist from sealed segments.
 * When `fromSeconds > 0`, segments are sliced from the exact MPEG frame at
 * `fromSeconds` and segment URIs carry `originFrame` so PTS restarts at 0.
 */
export function renderHlsPlaylist(
    segments: readonly HlsSegment[],
    frames: Mp3FrameIndex,
    options: RenderHlsPlaylistOptions,
): RenderedHlsPlaylist {
    const startFrame = options.fromSeconds && options.fromSeconds > 0
        ? frames.frameIndexAt(options.fromSeconds)
        : 0;
    const lines = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        `#EXT-X-TARGETDURATION:${HLS_TARGET_DURATION_SECONDS}`,
        '#EXT-X-MEDIA-SEQUENCE:0',
        '#EXT-X-PLAYLIST-TYPE:EVENT',
        '#EXT-X-START:TIME-OFFSET=0,PRECISE=YES',
    ];
    let included = 0;
    for (const seg of segments) {
        if (seg.endFrame <= startFrame) continue;
        if (seg.startFrame < startFrame) {
            const clippedStart = frames.frameTime(startFrame);
            const segEnd = seg.startSeconds + seg.durationSeconds;
            const clippedDuration = Math.max(0.001, segEnd - clippedStart);
            lines.push(`#EXTINF:${clippedDuration.toFixed(3)},`);
            lines.push(`seg/${seg.index}.mp3?fromFrame=${startFrame}&originFrame=${startFrame}`);
        } else {
            lines.push(`#EXTINF:${seg.durationSeconds.toFixed(3)},`);
            lines.push(startFrame > 0 ? `seg/${seg.index}.mp3?originFrame=${startFrame}` : `seg/${seg.index}.mp3`);
        }
        included++;
    }
    if (options.ended) {
        lines.push('#EXT-X-ENDLIST');
    }
    return { body: `${lines.join('\n')}\n`, segmentCount: included };
}

/** Extract and concatenate byte spans `[start, end)` from chunked buffers. */
export function sliceChunks(chunks: readonly Buffer[], spans: readonly ByteSpan[]): Buffer {
    if (spans.length === 0) return Buffer.alloc(0);
    const parts: Buffer[] = [];
    let spanIdx = 0;
    let offset = 0;
    for (let i = 0; i < chunks.length && spanIdx < spans.length; i++) {
        const chunk = chunks[i];
        const chunkEnd = offset + chunk.length;
        while (spanIdx < spans.length && spans[spanIdx].end <= offset) {
            spanIdx++;
        }
        while (spanIdx < spans.length && spans[spanIdx].start < chunkEnd) {
            const span = spans[spanIdx];
            const sliceStart = Math.max(0, span.start - offset);
            const sliceEnd = Math.min(chunk.length, span.end - offset);
            if (sliceEnd > sliceStart) {
                parts.push(chunk.subarray(sliceStart, sliceEnd));
            }
            if (span.end <= chunkEnd) {
                spanIdx++;
            } else {
                break;
            }
        }
        offset = chunkEnd;
    }
    return parts.length === 1 ? Buffer.from(parts[0]) : Buffer.concat(parts);
}
