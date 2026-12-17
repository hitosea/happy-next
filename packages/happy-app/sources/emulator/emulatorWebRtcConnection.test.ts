import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    EMULATOR_RTC_CHUNK_SIZE,
    EMULATOR_RTC_DATACHANNEL_LABEL,
    EMULATOR_RTC_SIGNAL_EVENT,
    type EmulatorDirectStreamChunkMessage,
    type EmulatorRtcClientSignal,
} from 'happy-wire';

vi.mock('@/sync/apiSocket', () => ({
    apiSocket: {
        send: vi.fn(),
        onMessage: vi.fn(() => () => {}),
    },
}));

import {
    resetDirectEmulatorConnectionsForTests,
    updateMachineDirectStreamEndpoint,
} from './emulatorDirectConnection';
import {
    canConnectWebRtcEmulatorTransport,
    closeWebRtcEmulatorTransport,
    connectWebRtcEmulatorTransport,
    getActiveWebRtcEmulatorTransport,
    resetWebRtcEmulatorConnectionsForTests,
    WEBRTC_CONNECT_COOLDOWN_MS,
    WEBRTC_CONNECT_TIMEOUT_MS,
    WEBRTC_ICE_SERVERS,
    WEBRTC_MAX_IN_FLIGHT_CHUNKS,
    type EmulatorRtcSignalTransport,
    type RtcDataChannelLike,
    type RtcIceCandidateLike,
    type RtcPeerConnectionLike,
    type RtcSessionDescriptionLike,
} from './emulatorWebRtcConnection';

class MockRtcDataChannel implements RtcDataChannelLike {
    readonly label: string;
    readonly init?: { ordered?: boolean };
    readyState: 'connecting' | 'open' | 'closing' | 'closed' = 'connecting';
    onopen: ((event?: unknown) => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: ((event?: unknown) => void) | null = null;
    onclose: ((event?: unknown) => void) | null = null;
    sent: string[] = [];
    closed = false;

    constructor(label: string, init?: { ordered?: boolean }) {
        this.label = label;
        this.init = init;
    }

    send(data: string): void {
        if (this.readyState !== 'open') {
            throw new Error('DataChannel not open');
        }
        this.sent.push(data);
    }

    close(): void {
        this.closed = true;
        this.readyState = 'closed';
    }

    emitOpen(): void {
        this.readyState = 'open';
        this.onopen?.({});
    }

    emitMessage(payload: unknown): void {
        this.onmessage?.({
            data: typeof payload === 'string' ? payload : JSON.stringify(payload),
        });
    }

    emitClose(): void {
        this.readyState = 'closed';
        this.onclose?.({});
    }
}

class MockRTCPeerConnection implements RtcPeerConnectionLike {
    static instances: MockRTCPeerConnection[] = [];

    readonly configuration?: { iceServers?: Array<{ urls: string | string[] }> };
    connectionState = 'new';
    iceConnectionState = 'new';
    onicecandidate: ((event: { candidate: RtcIceCandidateLike | null }) => void) | null = null;
    onconnectionstatechange: ((event?: unknown) => void) | null = null;

    channel: MockRtcDataChannel | null = null;
    localDescription: RtcSessionDescriptionLike | null = null;
    remoteDescription: RtcSessionDescriptionLike | null = null;
    addedIceCandidates: RtcIceCandidateLike[] = [];
    closed = false;

    constructor(configuration?: { iceServers?: Array<{ urls: string | string[] }> }) {
        this.configuration = configuration;
        MockRTCPeerConnection.instances.push(this);
    }

    createDataChannel(label: string, init?: { ordered?: boolean }): RtcDataChannelLike {
        const dc = new MockRtcDataChannel(label, init);
        this.channel = dc;
        return dc;
    }

    async createOffer(): Promise<RtcSessionDescriptionLike> {
        return { type: 'offer', sdp: 'v=0\r\nmock-offer-sdp' };
    }

    async setLocalDescription(description: RtcSessionDescriptionLike): Promise<void> {
        this.localDescription = description;
    }

    async setRemoteDescription(description: RtcSessionDescriptionLike): Promise<void> {
        this.remoteDescription = description;
    }

    async addIceCandidate(candidate: RtcIceCandidateLike): Promise<void> {
        this.addedIceCandidates.push(candidate);
    }

    close(): void {
        this.closed = true;
        this.connectionState = 'closed';
    }

    emitIceCandidate(candidate: RtcIceCandidateLike | null): void {
        this.onicecandidate?.({ candidate });
    }

    emitConnectionState(state: string): void {
        this.connectionState = state;
        this.onconnectionstatechange?.({});
    }
}

class MockSignalTransport implements EmulatorRtcSignalTransport {
    sent: Array<{ event: string; data: EmulatorRtcClientSignal }> = [];
    handlers = new Map<string, (data: unknown) => void>();
    detachCount = 0;

    send(event: string, data: unknown): void {
        this.sent.push({ event, data: data as EmulatorRtcClientSignal });
    }

    onMessage(event: string, handler: (data: unknown) => void): () => void {
        this.handlers.set(event, handler);
        return () => {
            this.detachCount += 1;
            if (this.handlers.get(event) === handler) {
                this.handlers.delete(event);
            }
        };
    }

    emit(envelope: EmulatorRtcClientSignal): void {
        this.handlers.get(EMULATOR_RTC_SIGNAL_EVENT)?.(envelope);
    }
}

async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
    }
}

beforeEach(() => {
    vi.useFakeTimers();
    MockRTCPeerConnection.instances = [];
    resetWebRtcEmulatorConnectionsForTests();
    resetDirectEmulatorConnectionsForTests();
});

afterEach(() => {
    resetWebRtcEmulatorConnectionsForTests();
    resetDirectEmulatorConnectionsForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('connectWebRtcEmulatorTransport & WebRtcEmulatorTransport', () => {
    it('exchanges offer/answer/ICE signals, flushes early remote ICE, deduplicates concurrent connects, and opens DataChannel', async () => {
        const signalTransport = new MockSignalTransport();
        updateMachineDirectStreamEndpoint('m1', {
            urls: [],
            token: 'rtc-secret-token',
            version: 1,
            webrtc: true,
        });

        const p1 = connectWebRtcEmulatorTransport('m1', {
            RTCPeerConnectionImpl: MockRTCPeerConnection,
            signalTransport,
        });
        const p2 = connectWebRtcEmulatorTransport('m1', {
            RTCPeerConnectionImpl: MockRTCPeerConnection,
            signalTransport,
        });
        expect(p1).toBe(p2);

        await flushMicrotasks();

        expect(MockRTCPeerConnection.instances).toHaveLength(1);
        const pc = MockRTCPeerConnection.instances[0];
        expect(pc.configuration).toEqual({
            iceServers: WEBRTC_ICE_SERVERS.map((s) => ({ urls: s.urls })),
        });
        expect(pc.channel?.label).toBe(EMULATOR_RTC_DATACHANNEL_LABEL);
        expect(pc.channel?.init).toEqual({ ordered: true });
        expect(pc.localDescription).toEqual({ type: 'offer', sdp: 'v=0\r\nmock-offer-sdp' });

        // Offer signal sent with token
        expect(signalTransport.sent).toHaveLength(1);
        const offerEnvelope = signalTransport.sent[0].data;
        expect(signalTransport.sent[0].event).toBe(EMULATOR_RTC_SIGNAL_EVENT);
        expect(offerEnvelope.machineId).toBe('m1');
        expect(offerEnvelope.peerId.length).toBeGreaterThan(0);
        expect(offerEnvelope.signal).toEqual({
            type: 'offer',
            sdp: 'v=0\r\nmock-offer-sdp',
            token: 'rtc-secret-token',
        });
        const peerId = offerEnvelope.peerId;

        // Trickle local ICE candidate
        pc.emitIceCandidate({
            candidate: 'candidate:1 1 udp 2122260223 192.168.1.5 55000 typ host',
            sdpMid: '0',
            sdpMLineIndex: 0,
        });
        expect(signalTransport.sent).toHaveLength(2);
        expect(signalTransport.sent[1].data).toEqual({
            machineId: 'm1',
            peerId,
            signal: {
                type: 'ice',
                candidate: 'candidate:1 1 udp 2122260223 192.168.1.5 55000 typ host',
                sdpMid: '0',
                sdpMLineIndex: 0,
            },
        });

        // Unrelated machineId / peerId signals are ignored
        signalTransport.emit({
            machineId: 'm2',
            peerId,
            signal: { type: 'close', reason: 'wrong-machine' },
        });
        signalTransport.emit({
            machineId: 'm1',
            peerId: 'other-peer',
            signal: { type: 'close', reason: 'wrong-peer' },
        });

        // Early remote ICE arrives BEFORE answer -> buffered until setRemoteDescription completes
        signalTransport.emit({
            machineId: 'm1',
            peerId,
            signal: {
                type: 'ice',
                candidate: 'candidate:early-1',
                sdpMid: '0',
                sdpMLineIndex: 0,
            },
        });
        expect(pc.addedIceCandidates).toHaveLength(0);

        // Answer arrives -> setRemoteDescription + flush early ICE
        signalTransport.emit({
            machineId: 'm1',
            peerId,
            signal: { type: 'answer', sdp: 'v=0\r\nmock-answer-sdp' },
        });
        await flushMicrotasks();

        expect(pc.remoteDescription).toEqual({ type: 'answer', sdp: 'v=0\r\nmock-answer-sdp' });
        expect(pc.addedIceCandidates).toEqual([
            { candidate: 'candidate:early-1', sdpMid: '0', sdpMLineIndex: 0 },
        ]);

        // Post-answer ICE is applied immediately
        signalTransport.emit({
            machineId: 'm1',
            peerId,
            signal: {
                type: 'ice',
                candidate: 'candidate:after-2',
                sdpMid: '0',
                sdpMLineIndex: 0,
            },
        });
        await flushMicrotasks();
        expect(pc.addedIceCandidates).toHaveLength(2);

        // DataChannel opens -> transport resolves
        pc.channel!.emitOpen();
        const [t1, t2] = await Promise.all([p1, p2]);
        expect(t1).not.toBeNull();
        expect(t1).toBe(t2);
        expect(t1?.routeKind).toBe('webrtc');
        expect(t1?.isOpen()).toBe(true);
        expect(getActiveWebRtcEmulatorTransport('m1')).toBe(t1);

        // Close sends { type: 'close' } and releases RTCPeerConnection + signaling handler
        closeWebRtcEmulatorTransport('m1');
        expect(t1?.isOpen()).toBe(false);
        expect(pc.closed).toBe(true);
        expect(pc.channel?.closed).toBe(true);
        expect(getActiveWebRtcEmulatorTransport('m1')).toBeNull();
        expect(signalTransport.sent[signalTransport.sent.length - 1].data).toEqual({
            machineId: 'm1',
            peerId,
            signal: { type: 'close' },
        });
        expect(signalTransport.handlers.has(EMULATOR_RTC_SIGNAL_EVENT)).toBe(false);
    });

    it('multiplexes multiple devices, routes frames & inputs, and sends unsubscribe cleanly', async () => {
        const signalTransport = new MockSignalTransport();
        updateMachineDirectStreamEndpoint('m1', {
            urls: [],
            token: 'tok-mux',
            version: 1,
            webrtc: true,
        });

        const connectPromise = connectWebRtcEmulatorTransport('m1', {
            RTCPeerConnectionImpl: MockRTCPeerConnection,
            signalTransport,
        });
        await flushMicrotasks();
        const dc = MockRTCPeerConnection.instances[0].channel!;
        dc.emitOpen();
        const transport = (await connectPromise)!;

        const framesA: number[] = [];
        const framesB: number[] = [];
        const onSubA = vi.fn();

        const unsubA = transport.subscribeDevice('dev-a', {
            onFrame: (f) => framesA.push(f.seq),
            onSubscribed: onSubA,
        });
        const unsubB = transport.subscribeDevice('dev-b', {
            onFrame: (f) => framesB.push(f.seq),
        });

        expect(dc.sent.map((s) => JSON.parse(s))).toEqual([
            { type: 'subscribe', deviceId: 'dev-a' },
            { type: 'subscribe', deviceId: 'dev-b' },
        ]);

        dc.emitMessage({ type: 'subscribed', deviceId: 'dev-a', ok: true });
        expect(onSubA).toHaveBeenCalledWith({
            type: 'subscribed',
            deviceId: 'dev-a',
            ok: true,
            error: undefined,
        });

        dc.emitMessage({
            type: 'frame',
            frame: {
                machineId: 'm1',
                deviceId: 'dev-a',
                seq: 11,
                codec: 'h264',
                payload: 'enc-a',
            },
        });
        dc.emitMessage({
            type: 'frame',
            frame: {
                machineId: 'm1',
                deviceId: 'dev-b',
                seq: 22,
                codec: 'mjpeg',
                payload: 'enc-b',
            },
        });

        expect(framesA).toEqual([11]);
        expect(framesB).toEqual([22]);

        expect(transport.sendInput('dev-a', 'cipher-tap')).toBe(true);
        expect(JSON.parse(dc.sent[dc.sent.length - 1])).toEqual({
            type: 'input',
            deviceId: 'dev-a',
            payload: 'cipher-tap',
        });

        unsubA();
        expect(JSON.parse(dc.sent[dc.sent.length - 1])).toEqual({
            type: 'unsubscribe',
            deviceId: 'dev-a',
        });

        unsubB();
        expect(JSON.parse(dc.sent[dc.sent.length - 1])).toEqual({
            type: 'unsubscribe',
            deviceId: 'dev-b',
        });
    });

    it('reassembles >120KB chunked server frames, enforces bounded in-flight buffer, and chunks large client messages', async () => {
        const signalTransport = new MockSignalTransport();
        updateMachineDirectStreamEndpoint('m1', {
            urls: [],
            token: 'tok-chunk',
            version: 1,
            webrtc: true,
        });

        const connectPromise = connectWebRtcEmulatorTransport('m1', {
            RTCPeerConnectionImpl: MockRTCPeerConnection,
            signalTransport,
        });
        await flushMicrotasks();
        const dc = MockRTCPeerConnection.instances[0].channel!;
        dc.emitOpen();
        const transport = (await connectPromise)!;

        const receivedPayloads: string[] = [];
        transport.subscribeDevice('dev-1', {
            onFrame: (f) => receivedPayloads.push(f.payload),
        });

        // Build a >120KB frame message and split into EMULATOR_RTC_CHUNK_SIZE chunks
        const largePayload = 'X'.repeat(130 * 1024);
        const fullJson = JSON.stringify({
            type: 'frame',
            frame: {
                machineId: 'm1',
                deviceId: 'dev-1',
                seq: 77,
                codec: 'h264',
                keyFrame: true,
                payload: largePayload,
            },
        });
        const totalChunks = Math.ceil(fullJson.length / EMULATOR_RTC_CHUNK_SIZE);
        expect(totalChunks).toBeGreaterThanOrEqual(3);

        // Emit chunks out of order to verify index-based reassembly
        const chunks: EmulatorDirectStreamChunkMessage[] = [];
        for (let i = 0; i < totalChunks; i += 1) {
            chunks.push({
                type: 'chunk',
                id: 1,
                index: i,
                total: totalChunks,
                data: fullJson.slice(
                    i * EMULATOR_RTC_CHUNK_SIZE,
                    (i + 1) * EMULATOR_RTC_CHUNK_SIZE,
                ),
            });
        }
        dc.emitMessage(chunks[1]);
        dc.emitMessage(chunks[2]);
        expect(receivedPayloads).toHaveLength(0);
        dc.emitMessage(chunks[0]);

        expect(receivedPayloads).toEqual([largePayload]);

        // Verify bounded in-flight buffer (max 8): insert incomplete id=100, then 8 newer ids (101..108)
        // which should evict id=100; completing id=100 afterwards must not emit a frame.
        const evictedJson = JSON.stringify({
            type: 'frame',
            frame: {
                machineId: 'm1',
                deviceId: 'dev-1',
                seq: 99,
                codec: 'h264',
                payload: 'should-be-evicted',
            },
        });
        dc.emitMessage({
            type: 'chunk',
            id: 100,
            index: 0,
            total: 2,
            data: evictedJson.slice(0, 20),
        });
        for (let i = 1; i <= WEBRTC_MAX_IN_FLIGHT_CHUNKS; i += 1) {
            dc.emitMessage({
                type: 'chunk',
                id: 100 + i,
                index: 0,
                total: 2,
                data: 'partial',
            });
        }
        dc.emitMessage({
            type: 'chunk',
            id: 100,
            index: 1,
            total: 2,
            data: evictedJson.slice(20),
        });
        expect(receivedPayloads).toHaveLength(1);

        // Verify large outgoing client input (> EMULATOR_RTC_CHUNK_SIZE) is chunked properly
        dc.sent = [];
        const largeInputCipher = 'Y'.repeat(EMULATOR_RTC_CHUNK_SIZE + 10_000);
        expect(transport.sendInput('dev-1', largeInputCipher)).toBe(true);
        expect(dc.sent.length).toBeGreaterThanOrEqual(2);

        const parsedOutgoing = dc.sent.map(
            (raw) => JSON.parse(raw) as EmulatorDirectStreamChunkMessage,
        );
        expect(parsedOutgoing.every((c) => c.type === 'chunk')).toBe(true);
        expect(parsedOutgoing[0].total).toBe(parsedOutgoing.length);
        const reassembledOutgoing = JSON.parse(
            parsedOutgoing.map((c) => c.data).join(''),
        ) as { type: string; deviceId: string; payload: string };
        expect(reassembledOutgoing).toEqual({
            type: 'input',
            deviceId: 'dev-1',
            payload: largeInputCipher,
        });
    });

    it('sends heartbeat ping, closes stale transport on missed pong, and notifies onDisconnect on connectionstatechange', async () => {
        const signalTransport = new MockSignalTransport();
        updateMachineDirectStreamEndpoint('m1', {
            urls: [],
            token: 'tok-hb',
            version: 1,
            webrtc: true,
        });

        const connectPromise = connectWebRtcEmulatorTransport('m1', {
            heartbeatIntervalMs: 1_000,
            RTCPeerConnectionImpl: MockRTCPeerConnection,
            signalTransport,
        });
        await flushMicrotasks();
        const pc = MockRTCPeerConnection.instances[0];
        const dc = pc.channel!;
        dc.emitOpen();
        const transport = (await connectPromise)!;
        const onDisconnect = vi.fn();
        transport.onDisconnect(onDisconnect);

        // First interval: sends ping
        vi.advanceTimersByTime(1_000);
        expect(dc.sent).toHaveLength(1);
        expect(JSON.parse(dc.sent[0]).type).toBe('ping');

        // Reply with pong -> stays alive on next interval
        dc.emitMessage({ type: 'pong', ts: Date.now() });
        vi.advanceTimersByTime(1_000);
        expect(transport.isOpen()).toBe(true);
        expect(dc.sent).toHaveLength(2);

        // Miss pong -> next interval closes transport and notifies disconnect
        vi.advanceTimersByTime(1_000);
        expect(transport.isOpen()).toBe(false);
        expect(onDisconnect).toHaveBeenCalledTimes(1);
        expect(getActiveWebRtcEmulatorTransport('m1')).toBeNull();
        expect(pc.closed).toBe(true);

        // Also verify connectionstatechange='failed' triggers disconnect on a fresh connection
        updateMachineDirectStreamEndpoint('m1', {
            urls: [],
            token: 'tok-hb-2',
            version: 1,
            webrtc: true,
        });
        const p2 = connectWebRtcEmulatorTransport('m1', {
            heartbeatIntervalMs: 10_000,
            RTCPeerConnectionImpl: MockRTCPeerConnection,
            signalTransport,
        });
        await flushMicrotasks();
        const pc2 = MockRTCPeerConnection.instances[1];
        pc2.channel!.emitOpen();
        const transport2 = (await p2)!;
        const onDisconnect2 = vi.fn();
        transport2.onDisconnect(onDisconnect2);

        pc2.emitConnectionState('failed');
        expect(transport2.isOpen()).toBe(false);
        expect(onDisconnect2).toHaveBeenCalledTimes(1);
    });

    it('times out after 4s, enforces 10s cooldown, and resets cooldown when endpoint updates', async () => {
        const signalTransport = new MockSignalTransport();
        updateMachineDirectStreamEndpoint('m1', {
            urls: [],
            token: 'tok-timeout-1',
            version: 1,
            webrtc: true,
        });

        const p1 = connectWebRtcEmulatorTransport('m1', {
            RTCPeerConnectionImpl: MockRTCPeerConnection,
            signalTransport,
        });
        await flushMicrotasks();
        expect(MockRTCPeerConnection.instances).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(WEBRTC_CONNECT_TIMEOUT_MS);
        expect(await p1).toBeNull();
        expect(MockRTCPeerConnection.instances[0].closed).toBe(true);
        expect(
            canConnectWebRtcEmulatorTransport('m1', {
                RTCPeerConnectionImpl: MockRTCPeerConnection,
            }),
        ).toBe(false);

        // Within 10s cooldown: returns null without creating a new RTCPeerConnection
        const p2 = connectWebRtcEmulatorTransport('m1', {
            RTCPeerConnectionImpl: MockRTCPeerConnection,
            signalTransport,
        });
        expect(await p2).toBeNull();
        expect(MockRTCPeerConnection.instances).toHaveLength(1);

        // Identical endpoint update preserves cooldown
        updateMachineDirectStreamEndpoint('m1', {
            urls: [],
            token: 'tok-timeout-1',
            version: 1,
            webrtc: true,
        });
        expect(
            canConnectWebRtcEmulatorTransport('m1', {
                RTCPeerConnectionImpl: MockRTCPeerConnection,
            }),
        ).toBe(false);

        // New endpoint token clears cooldown immediately
        updateMachineDirectStreamEndpoint('m1', {
            urls: [],
            token: 'tok-timeout-2',
            version: 1,
            webrtc: true,
        });
        expect(
            canConnectWebRtcEmulatorTransport('m1', {
                RTCPeerConnectionImpl: MockRTCPeerConnection,
            }),
        ).toBe(true);

        // Verify natural expiration after WEBRTC_CONNECT_COOLDOWN_MS
        const p3 = connectWebRtcEmulatorTransport('m1', {
            RTCPeerConnectionImpl: MockRTCPeerConnection,
            signalTransport,
        });
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(WEBRTC_CONNECT_TIMEOUT_MS);
        expect(await p3).toBeNull();
        expect(
            canConnectWebRtcEmulatorTransport('m1', {
                RTCPeerConnectionImpl: MockRTCPeerConnection,
            }),
        ).toBe(false);

        vi.advanceTimersByTime(WEBRTC_CONNECT_COOLDOWN_MS + 1);
        expect(
            canConnectWebRtcEmulatorTransport('m1', {
                RTCPeerConnectionImpl: MockRTCPeerConnection,
            }),
        ).toBe(true);
    });

    it('aborts pending connection immediately when remote peer sends close signal', async () => {
        const signalTransport = new MockSignalTransport();
        updateMachineDirectStreamEndpoint('m1', {
            urls: [],
            token: 'tok-close',
            version: 1,
            webrtc: true,
        });

        const connectPromise = connectWebRtcEmulatorTransport('m1', {
            RTCPeerConnectionImpl: MockRTCPeerConnection,
            signalTransport,
        });
        await flushMicrotasks();

        const peerId = signalTransport.sent[0].data.peerId;
        const pc = MockRTCPeerConnection.instances[0];

        signalTransport.emit({
            machineId: 'm1',
            peerId,
            signal: { type: 'close', reason: 'invalid_token' },
        });

        expect(await connectPromise).toBeNull();
        expect(pc.closed).toBe(true);
        expect(pc.channel?.closed).toBe(true);
        // Does not echo a duplicate close back to peer
        expect(signalTransport.sent).toHaveLength(1);
        expect(signalTransport.handlers.has(EMULATOR_RTC_SIGNAL_EVENT)).toBe(false);
    });
});
