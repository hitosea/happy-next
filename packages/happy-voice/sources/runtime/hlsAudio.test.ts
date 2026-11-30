import { describe, expect, it } from 'vitest';
import {
    buildId3TimestampTag,
    HLS_TARGET_DURATION_SECONDS,
    HlsSegmenter,
    renderHlsPlaylist,
    sliceChunks,
} from './hlsAudio';
import { Mp3FrameIndex } from './mp3FrameIndex';

// MPEG2 Layer III, 32 kbps, 24 kHz, no padding: 96-byte frames of 24 ms.
const FRAME_BYTES = 96;
const FRAME_SECONDS = 576 / 24000;

function mp3Frame(fill: number): Buffer {
    const buf = Buffer.alloc(FRAME_BYTES, fill);
    buf[0] = 0xff;
    buf[1] = 0xf3;
    buf[2] = 0x44;
    buf[3] = 0xc4;
    return buf;
}

function id3Tag(bodyBytes: number): Buffer {
    const buf = Buffer.alloc(10 + bodyBytes, 0xaa);
    buf.write('ID3', 0, 'ascii');
    buf[3] = 4;
    buf[4] = 0;
    buf[5] = 0;
    buf[6] = 0;
    buf[7] = 0;
    buf[8] = 0;
    buf[9] = bodyBytes;
    return buf;
}

describe('buildId3TimestampTag', () => {
    it('emits a 73-byte RFC 8216 ID3v2.4 PRIV transportStreamTimestamp header', () => {
        const tag = buildId3TimestampTag(1.5);
        expect(tag.length).toBe(73);
        expect(tag.subarray(0, 3).toString('ascii')).toBe('ID3');
        expect(tag[3]).toBe(4);
        expect(tag[9]).toBe(63);
        expect(tag.subarray(10, 14).toString('ascii')).toBe('PRIV');
        expect(tag[17]).toBe(53);
        expect(tag.subarray(20, 65).toString('ascii')).toBe('com.apple.streaming.transportStreamTimestamp\0');
        expect(tag.readBigUInt64BE(65)).toBe(135_000n);
    });

    it('masks PTS to 33 bits and clamps negative values to 0', () => {
        expect(buildId3TimestampTag(-1).readBigUInt64BE(65)).toBe(0n);
        const wrapSeconds = Number(1n << 33n) / 90_000 + 2;
        expect(buildId3TimestampTag(wrapSeconds).readBigUInt64BE(65)).toBe(180_000n);
    });
});

describe('HlsSegmenter and renderHlsPlaylist', () => {
    it('seals immutable segments incrementally and terminates on ENDLIST', () => {
        const index = new Mp3FrameIndex();
        // First segment <= 0.05s (2 frames = 48ms), subsequent <= 0.08s (3 frames = 72ms).
        const seg = new HlsSegmenter(0.05, 0.08);

        index.push(Buffer.concat([mp3Frame(1), mp3Frame(2)]));
        expect(seg.sealReady(index)).toBe(0); // 48ms < 50ms, waiting for next frame to cross

        index.push(mp3Frame(3)); // 72ms > 50ms -> seals [0, 2)
        expect(seg.sealReady(index)).toBe(1);
        expect(seg.all()).toEqual([
            { index: 0, startFrame: 0, endFrame: 2, startSeconds: 0, durationSeconds: expect.closeTo(2 * FRAME_SECONDS, 6) },
        ]);

        const live = renderHlsPlaylist(seg.all(), index, { ended: false });
        expect(live.segmentCount).toBe(1);
        expect(live.body).toContain('#EXTM3U');
        expect(live.body).toContain(`#EXT-X-TARGETDURATION:${HLS_TARGET_DURATION_SECONDS}`);
        expect(live.body).toContain('#EXT-X-PLAYLIST-TYPE:EVENT');
        expect(live.body).toContain('#EXT-X-START:TIME-OFFSET=0,PRECISE=YES');
        expect(live.body).toContain('#EXTINF:0.048,\nseg/0.mp3');
        expect(live.body).not.toContain('#EXT-X-ENDLIST');

        // Push 4 more frames (total 7 frames): [2, 5) sealed at 72ms, [5, 7) sealed as tail on finish.
        index.push(Buffer.concat([mp3Frame(4), mp3Frame(5), mp3Frame(6), mp3Frame(7)]));
        expect(seg.sealReady(index)).toBe(1);
        expect(seg.sealRemaining(index)).toBe(1);
        expect(seg.count).toBe(3);
        expect(seg.getSegment(0)).toMatchObject({ startFrame: 0, endFrame: 2 });
        expect(seg.getSegment(1)).toMatchObject({ startFrame: 2, endFrame: 5 });
        expect(seg.getSegment(2)).toMatchObject({ startFrame: 5, endFrame: 7 });

        const done = renderHlsPlaylist(seg.all(), index, { ended: true });
        expect(done.segmentCount).toBe(3);
        expect(done.body).toContain('seg/0.mp3');
        expect(done.body).toContain('seg/1.mp3');
        expect(done.body).toContain('seg/2.mp3');
        expect(done.body).toContain('#EXT-X-ENDLIST');
    });

    it('clips the starting segment to the exact frame when fromSeconds > 0', () => {
        const index = new Mp3FrameIndex();
        const seg = new HlsSegmenter(0.05, 0.08);
        index.push(Buffer.concat([mp3Frame(1), mp3Frame(2), mp3Frame(3), mp3Frame(4), mp3Frame(5), mp3Frame(6)]));
        seg.sealRemaining(index);
        // Segments: [0,2) 0..0.048s, [2,5) 0.048..0.120s, [5,6) 0.120..0.144s
        // Resume at 0.08s -> frame 3 (0.072s), mid seg 1
        const resumed = renderHlsPlaylist(seg.all(), index, { ended: true, fromSeconds: 0.08 });
        expect(resumed.segmentCount).toBe(2);
        expect(resumed.body).not.toContain('seg/0.mp3');
        expect(resumed.body).toContain('#EXTINF:0.048,\nseg/1.mp3?fromFrame=3&originFrame=3');
        expect(resumed.body).toContain('#EXTINF:0.024,\nseg/2.mp3?originFrame=3');
    });
});

describe('sliceChunks with Mp3FrameIndex.byteSpans', () => {
    it('strips interleaved ID3 tags and extracts clean frames across chunk boundaries', () => {
        const tag = id3Tag(16);
        const f1 = mp3Frame(1);
        const f2 = mp3Frame(2);
        const f3 = mp3Frame(3);
        const raw = Buffer.concat([tag, f1, f2, tag, f3]);
        const chunks = [raw.subarray(0, 40), raw.subarray(40, 180), raw.subarray(180)];
        const index = new Mp3FrameIndex();
        for (const c of chunks) index.push(c);

        const spans = index.byteSpans(0, 3);
        expect(spans).toEqual([
            { start: tag.length, end: tag.length + 2 * FRAME_BYTES },
            { start: 2 * tag.length + 2 * FRAME_BYTES, end: 2 * tag.length + 3 * FRAME_BYTES },
        ]);
        expect(sliceChunks(chunks, spans)).toEqual(Buffer.concat([f1, f2, f3]));
    });
});
