export type EmulatorLiveStreamCodec = 'h264' | 'mjpeg';

export interface EmulatorLiveStreamSnapshot {
    codec: EmulatorLiveStreamCodec | null;
    configSignature: string | null;
    width: number;
    height: number;
}

/**
 * Fallback wait time (ms) after RPC completion for same-resolution MJPEG switches
 * (e.g. Wi-Fi WDA `standard` 45% <-> `hd60` 45%, where width/height do not change).
 */
export const QUALITY_SWITCH_MJPEG_SAME_SIZE_DELAY_MS = 600;

/**
 * Fallback wait time (ms) after RPC completion before accepting an unchanged
 * H.264 SPS/PPS config packet (protects against pre-switch periodic IDRs still
 * in flight right when `reconnecting` fires).
 */
export const QUALITY_SWITCH_H264_SAME_CONFIG_DELAY_MS = 250;

interface ActiveQualitySwitchState {
    seq: number;
    baselineCodec: EmulatorLiveStreamCodec | null;
    baselineConfigSignature: string | null;
    baselineWidth: number;
    baselineHeight: number;
    rpcCompleted: boolean;
    rpcCompletedAtMs: number | null;
    seenReconnecting: boolean;
    /** Armed once a new-quality H.264 SPS/PPS config has arrived and we await its IDR. */
    awaitingNewH264Idr: boolean;
    /** Armed once the new-quality H.264 IDR chunk is submitted to VideoDecoder. */
    pendingH264TimestampUs: number | null;
}

/**
 * Pure frontend state tracker that detects when a newly requested quality preset
 * has actually rendered its first frame onto the `<canvas>`.
 *
 * Covers all streaming paths without requiring wire protocol changes:
 * - H.264 -> H.264 (Android scrcpy, iOS ffmpeg, USB CoreMediaIO): waits for a new
 *   SPS/PPS config, tracks its submitted IDR chunk timestamp, and settles only once
 *   `VideoDecoder.output` has painted that frame onto the canvas.
 * - Codec switch (e.g. iOS Simulator direct H.264 <-> MJPEG `native`): settles as soon
 *   as the first frame of the new codec is painted onto the canvas.
 * - MJPEG -> MJPEG (Wi-Fi iOS WDA): settles immediately when frame dimensions change,
 *   or after a short post-RPC settle window when switching between equal-scale presets.
 * - Fallback RPC polling: settles on the first polled screenshot painted after RPC completes.
 */
export class QualitySwitchRenderTracker {
    private active: ActiveQualitySwitchState | null = null;

    getActiveSeq(): number | null {
        return this.active?.seq ?? null;
    }

    begin(seq: number, baseline: EmulatorLiveStreamSnapshot): void {
        if (seq <= 0) {
            this.active = null;
            return;
        }
        this.active = {
            seq,
            baselineCodec: baseline.codec,
            baselineConfigSignature: baseline.configSignature,
            baselineWidth: baseline.width,
            baselineHeight: baseline.height,
            rpcCompleted: false,
            rpcCompletedAtMs: null,
            seenReconnecting: false,
            awaitingNewH264Idr: false,
            pendingH264TimestampUs: null,
        };
    }

    markRpcCompleted(seq: number, nowMs: number): void {
        if (!this.active || this.active.seq !== seq) {
            return;
        }
        if (!this.active.rpcCompleted) {
            this.active.rpcCompleted = true;
            this.active.rpcCompletedAtMs = nowMs;
        }
    }

    clear(): void {
        this.active = null;
    }

    onStatePacket(state: 'starting' | 'live' | 'paused' | 'reconnecting' | 'stopped' | 'error'): void {
        if (!this.active) {
            return;
        }
        if (state === 'reconnecting' || state === 'starting') {
            this.active.seenReconnecting = true;
        }
    }

    onH264ConfigPacket(nextConfigSignature: string | null, nowMs: number): void {
        const cur = this.active;
        if (!cur) {
            return;
        }
        const switchedToH264 = cur.baselineCodec !== 'h264';
        const configChanged =
            nextConfigSignature !== null && nextConfigSignature !== cur.baselineConfigSignature;
        const postRpcSameConfig =
            cur.rpcCompleted &&
            cur.rpcCompletedAtMs !== null &&
            nowMs - cur.rpcCompletedAtMs >= QUALITY_SWITCH_H264_SAME_CONFIG_DELAY_MS;

        if (switchedToH264 || configChanged || postRpcSameConfig) {
            cur.awaitingNewH264Idr = true;
        }
    }

    onH264KeyFrameSubmitted(timestampUs: number): void {
        const cur = this.active;
        if (!cur) {
            return;
        }
        if (cur.awaitingNewH264Idr && cur.pendingH264TimestampUs === null) {
            cur.awaitingNewH264Idr = false;
            cur.pendingH264TimestampUs = timestampUs;
        }
    }

    onH264FrameRendered(timestampUs: number, width: number, height: number): number | null {
        const cur = this.active;
        if (!cur) {
            return null;
        }
        const matchedSubmittedKeyFrame =
            cur.pendingH264TimestampUs !== null && timestampUs >= cur.pendingH264TimestampUs;
        const switchedFromMjpeg = cur.baselineCodec === 'mjpeg';
        const dimensionsChanged =
            cur.baselineWidth > 0 &&
            cur.baselineHeight > 0 &&
            width > 0 &&
            height > 0 &&
            (width !== cur.baselineWidth || height !== cur.baselineHeight) &&
            (cur.seenReconnecting || cur.rpcCompleted || cur.pendingH264TimestampUs !== null);

        if (matchedSubmittedKeyFrame || switchedFromMjpeg || dimensionsChanged) {
            const settledSeq = cur.seq;
            this.active = null;
            return settledSeq;
        }
        return null;
    }

    onMjpegFrameRendered(width: number, height: number, nowMs: number): number | null {
        const cur = this.active;
        if (!cur) {
            return null;
        }
        const switchedFromH264 = cur.baselineCodec === 'h264';
        const firstFrameAfterRpc = cur.baselineCodec === null && cur.rpcCompleted;
        const dimensionsChanged =
            cur.baselineWidth > 0 &&
            cur.baselineHeight > 0 &&
            width > 0 &&
            height > 0 &&
            (width !== cur.baselineWidth || height !== cur.baselineHeight);
        const sameSizePostRpcSettled =
            cur.rpcCompleted &&
            cur.rpcCompletedAtMs !== null &&
            nowMs - cur.rpcCompletedAtMs >= QUALITY_SWITCH_MJPEG_SAME_SIZE_DELAY_MS;

        if (switchedFromH264 || firstFrameAfterRpc || dimensionsChanged || sameSizePostRpcSettled) {
            const settledSeq = cur.seq;
            this.active = null;
            return settledSeq;
        }
        return null;
    }

    onFallbackPollingFrameRendered(): number | null {
        const cur = this.active;
        if (!cur || !cur.rpcCompleted) {
            return null;
        }
        const settledSeq = cur.seq;
        this.active = null;
        return settledSeq;
    }
}
