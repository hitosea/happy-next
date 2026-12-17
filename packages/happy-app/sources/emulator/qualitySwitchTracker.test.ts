import { describe, expect, it } from 'vitest';
import {
    QUALITY_SWITCH_H264_SAME_CONFIG_DELAY_MS,
    QUALITY_SWITCH_MJPEG_SAME_SIZE_DELAY_MS,
    QualitySwitchRenderTracker,
} from './qualitySwitchTracker';

describe('QualitySwitchRenderTracker', () => {
    it('H.264 -> H.264 (SPS/PPS changed): waits until the new IDR frame actually renders on canvas', () => {
        const tracker = new QualitySwitchRenderTracker();
        tracker.begin(1, {
            codec: 'h264',
            configSignature: 'sps-720p',
            width: 360,
            height: 720,
        });

        // Old in-flight periodic IDR with old SPS/PPS must NOT settle the switch.
        tracker.onH264ConfigPacket('sps-720p', 1000);
        tracker.onH264KeyFrameSubmitted(1_000_000);
        expect(tracker.onH264FrameRendered(1_000_000, 360, 720)).toBeNull();

        // New encoder emits changed SPS/PPS and submits a new IDR at t=2_000_000us.
        tracker.onH264ConfigPacket('sps-1440p', 1200);
        tracker.onH264KeyFrameSubmitted(2_000_000);

        // Older frames still draining out of VideoDecoder's GPU queue must NOT settle.
        expect(tracker.onH264FrameRendered(1_500_000, 360, 720)).toBeNull();

        // Exact new-quality IDR paints to canvas -> settles immediately!
        expect(tracker.onH264FrameRendered(2_000_000, 720, 1440)).toBe(1);
        expect(tracker.getActiveSeq()).toBeNull();
    });

    it('H.264 -> H.264 (same SPS/PPS): ignores early periodic IDR and settles after post-RPC delay', () => {
        const tracker = new QualitySwitchRenderTracker();
        tracker.begin(2, {
            codec: 'h264',
            configSignature: 'sps-same',
            width: 720,
            height: 1280,
        });
        tracker.onStatePacket('reconnecting');
        tracker.markRpcCompleted(2, 5000);

        // Periodic IDR arriving 50ms after RPC (likely old encoder) is ignored.
        tracker.onH264ConfigPacket('sps-same', 5050);
        tracker.onH264KeyFrameSubmitted(5_050_000);
        expect(tracker.onH264FrameRendered(5_050_000, 720, 1280)).toBeNull();

        // Fresh SPS/PPS + IDR arriving >= 250ms after RPC settles once rendered.
        tracker.onH264ConfigPacket('sps-same', 5000 + QUALITY_SWITCH_H264_SAME_CONFIG_DELAY_MS);
        tracker.onH264KeyFrameSubmitted(5_300_000);
        expect(tracker.onH264FrameRendered(5_300_000, 720, 1280)).toBe(2);
    });

    it('H.264 <-> MJPEG codec switches settle as soon as the new codec first frame paints', () => {
        const tracker = new QualitySwitchRenderTracker();

        // iOS Simulator H.264 -> direct MJPEG ('native')
        tracker.begin(3, {
            codec: 'h264',
            configSignature: 'sps-1080p',
            width: 500,
            height: 1080,
        });
        expect(tracker.onMjpegFrameRendered(1206, 2622, 2000)).toBe(3);

        // iOS Simulator direct MJPEG ('native') -> ffmpeg H.264 ('smooth')
        tracker.begin(4, {
            codec: 'mjpeg',
            configSignature: null,
            width: 1206,
            height: 2622,
        });
        // Residual MJPEG frame of the same size before RPC completes must NOT settle.
        expect(tracker.onMjpegFrameRendered(1206, 2622, 2100)).toBeNull();
        // First decoded H.264 frame settles immediately.
        tracker.onH264ConfigPacket('sps-720p', 2300);
        tracker.onH264KeyFrameSubmitted(2_300_000);
        expect(tracker.onH264FrameRendered(2_300_000, 332, 720)).toBe(4);
    });

    it('MJPEG -> MJPEG (Wi-Fi WDA): settles immediately on dimension change or after 600ms for equal-scale presets', () => {
        const tracker = new QualitySwitchRenderTracker();

        // smooth (30%) -> hd (65%): dimension changes
        tracker.begin(5, {
            codec: 'mjpeg',
            configSignature: null,
            width: 480,
            height: 640,
        });
        tracker.markRpcCompleted(5, 1000);
        // Same-size frame right after RPC must not settle yet.
        expect(tracker.onMjpegFrameRendered(480, 640, 1100)).toBeNull();
        // Resized frame settles immediately!
        expect(tracker.onMjpegFrameRendered(1040, 1386, 1250)).toBe(5);

        // standard (45%) -> hd60 (45%): same dimensions, settles after post-RPC settle window
        tracker.begin(6, {
            codec: 'mjpeg',
            configSignature: null,
            width: 720,
            height: 960,
        });
        tracker.markRpcCompleted(6, 2000);
        expect(
            tracker.onMjpegFrameRendered(720, 960, 2000 + QUALITY_SWITCH_MJPEG_SAME_SIZE_DELAY_MS - 1),
        ).toBeNull();
        expect(
            tracker.onMjpegFrameRendered(720, 960, 2000 + QUALITY_SWITCH_MJPEG_SAME_SIZE_DELAY_MS),
        ).toBe(6);
    });

    it('fallback RPC polling waits for RPC completion and then settles on the next rendered frame', () => {
        const tracker = new QualitySwitchRenderTracker();
        tracker.begin(7, { codec: null, configSignature: null, width: 0, height: 0 });
        expect(tracker.onFallbackPollingFrameRendered()).toBeNull();
        tracker.markRpcCompleted(7, 3000);
        expect(tracker.onFallbackPollingFrameRendered()).toBe(7);
    });

    it('supersedes older switch sequences cleanly and ignores stale markRpcCompleted', () => {
        const tracker = new QualitySwitchRenderTracker();
        tracker.begin(10, {
            codec: 'mjpeg',
            configSignature: null,
            width: 720,
            height: 960,
        });
        tracker.begin(11, {
            codec: 'mjpeg',
            configSignature: null,
            width: 720,
            height: 960,
        });
        // Stale RPC completion for seq 10 must be ignored.
        tracker.markRpcCompleted(10, 1000);
        expect(tracker.onMjpegFrameRendered(720, 960, 5000)).toBeNull();
        // Completion for seq 11 settles with seq 11.
        tracker.markRpcCompleted(11, 5100);
        expect(tracker.onMjpegFrameRendered(720, 960, 5100 + QUALITY_SWITCH_MJPEG_SAME_SIZE_DELAY_MS)).toBe(11);
    });
});
