import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    COMPUTER_RTC_CHUNK_SIZE,
    COMPUTER_RTC_DATACHANNEL_LABEL,
    COMPUTER_RTC_SIGNAL_EVENT,
    type ComputerDirectStreamChunkMessage,
    type ComputerRtcClientSignal,
} from 'happy-wire';

vi.mock('@/sync/apiSocket', () => ({
    apiSocket: {
        send: vi.fn(),
        onMessage: vi.fn(() => () => {}),
    },
}));

import {
    resetDirectComputerConnectionsForTests,
    updateMachineDirectStreamEndpoint,
} from './computerDirectConnection';
import {
    canConnectWebRtcComputerTransport,
    connectWebRtcComputerTransport,
    getActiveWebRtcComputerTransport,
    resetWebRtcComputerConnectionsForTests,
    WEBRTC_CONNECT_COOLDOWN_MS,
    WEBRTC_CONNECT_TIMEOUT_MS,
    WEBRTC_ICE_SERVERS,
    type ComputerRtcSignalTransport,
    type RtcDataChannelLike,
    type RtcIceCandidateLike,
    type RtcPeerConnectionLike,
    type RtcSessionDescriptionLike,
} from './computerWebRtcConnection';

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
        return { type: 'offer', sdp: 'v=0\r\nmock-computer-offer' };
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

class MockSignalTransport implements ComputerRtcSignalTransport {
    sent: Array<{ event: string; data: ComputerRtcClientSignal }> = [];
    handlers = new Map<string, (data: unknown) => void>();
    detachCount = 0;

    send(event: string, data: unknown): void {
        this.sent.push({ event, data: data as ComputerRtcClientSignal });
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

    emit(envelope: ComputerRtcClientSignal): void {
        this.handlers.get(COMPUTER_RTC_SIGNAL_EVENT)?.(envelope);
    }
}

async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 8; i += 1) {
        await Promise.resolve();
    }
}

beforeEach(() => {
    vi.useFakeTimers();
    MockRTCPeerConnection.instances = [];
    resetWebRtcComputerConnectionsForTests();
    resetDirectComputerConnectionsForTests();
});

afterEach(() => {
    resetWebRtcComputerConnectionsForTests();
    resetDirectComputerConnectionsForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('connectWebRtcComputerTransport & WebRtcComputerTransport', () => {
    it('exchanges offer/answer/ICE signals, flushes early remote ICE, uses the computer DataChannel label, and opens', async () => {
        const signalTransport = new MockSignalTransport();
        updateMachineDirectStreamEndpoint('m1', {
            urls: [],
            token: 'rtc-secret-token',
            version: 1,
            webrtc: true,
        });

        const p1 = connectWebRtcComputerTransport('m1', {
            RTCPeerConnectionImpl: MockRTCPeerConnection,
            signalTransport,
        });
        const p2 = connectWebRtcComputerTransport('m1', {
            RTCPeerConnectionImpl: MockRTCPeerConnection,
            signalTransport,
        });
        expect(p1).toBe(p2);
        expect(
            canConnectWebRtcComputerTransport('m1', {
                RTCPeerConnectionImpl: MockRTCPeerConnection,
            }),
        ).toBe(true);

        await flushMicrotasks();

        expect(MockRTCPeerConnection.instances).toHaveLength(1);
        const pc = MockRTCPeerConnection.instances[0];
        expect(pc.configuration).toEqual({
            iceServers: WEBRTC_ICE_SERVERS.map((s) => ({ urls: s.urls })),
        });
        expect(pc.channel?.label).toBe(COMPUTER_RTC_DATACHANNEL_LABEL);
        expect(COMPUTER_RTC_DATACHANNEL_LABEL).toBe('computer');
        expect(pc.channel?.init).toEqual({ ordered: true });
        expect(pc.localDescription).toEqual({
            type: 'offer',
            sdp: 'v=0\r\nmock-computer-offer',
        });

        expect(signalTransport.sent).toHaveLength(1);
        const offerEnvelope = signalTransport.sent[0].data;
        expect(signalTransport.sent[0].event).toBe(COMPUTER_RTC_SIGNAL_EVENT);
        expect(offerEnvelope.machineId).toBe('m1');
        expect(offerEnvelope.peerId.length).toBeGreaterThan(0);
        expect(offerEnvelope.signal).toEqual({
            type: 'offer',
            sdp: 'v=0\r\nmock-computer-offer',
            token: 'rtc-secret-token',
        });

        // Early remote ICE before the answer must be queued, then flushed once remote description is set.
        signalTransport.emit({
            machineId: 'm1',
            peerId: offerEnvelope.peerId,
            signal: {
                type: 'ice',
                candidate: 'candidate:1',
                sdpMid: '0',
                sdpMLineIndex: 0,
            },
        });
        signalTransport.emit({
            machineId: 'm1',
            peerId: offerEnvelope.peerId,
            signal: { type: 'answer', sdp: 'v=0\r\nmock-answer' },
        });
        await flushMicrotasks();
        expect(pc.remoteDescription).toEqual({ type: 'answer', sdp: 'v=0\r\nmock-answer' });
        expect(pc.addedIceCandidates).toEqual([
            { candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 },
        ]);

        // Local ICE emitted after offer is forwarded immediately.
        pc.emitIceCandidate({
            candidate: 'candidate:local',
            sdpMid: '0',
            sdpMLineIndex: 0,
        });
        expect(signalTransport.sent[signalTransport.sent.length - 1].data.signal).toEqual({
            type: 'ice',
            candidate: 'candidate:local',
            sdpMid: '0',
            sdpMLineIndex: 0,
        });

        pc.channel!.emitOpen();
        const transport = await p1;
        expect(transport).not.toBeNull();
        expect(transport?.routeKind).toBe('webrtc');
        expect(transport?.isOpen()).toBe(true);
        expect(getActiveWebRtcComputerTransport('m1')).toBe(transport);
    });

    it('subscribes targets, routes frames, forwards inputs, chunks outgoing payloads, and reassembles incoming chunks', async () => {
        const signalTransport = new MockSignalTransport();
        updateMachineDirectStreamEndpoint('m1', {
            urls: [],
            token: 'tok-rtc',
            version: 1,
            webrtc: true,
        });
        const pending = connectWebRtcComputerTransport('m1', {
            RTCPeerConnectionImpl: MockRTCPeerConnection,
            signalTransport,
        });
        await flushMicrotasks();
        const pc = MockRTCPeerConnection.instances[0];
        const dc = pc.channel!;
        signalTransport.emit({
            machineId: 'm1',
            peerId: signalTransport.sent[0].data.peerId,
            signal: { type: 'answer', sdp: 'v=0\r\nanswer' },
        });
        await flushMicrotasks();
        dc.emitOpen();
        const transport = (await pending)!;

        const frames: string[] = [];
        const onSubscribed = vi.fn();
        const off = transport.subscribeTarget('display:primary', {
            target: { kind: 'display' },
            quality: 'standard',
            onFrame: (frame) => frames.push(frame.payload),
            onSubscribed,
        });
        expect(JSON.parse(dc.sent[dc.sent.length - 1])).toEqual({
            type: 'subscribe',
            targetKey: 'display:primary',
            target: { kind: 'display' },
            quality: 'standard',
        });
        dc.emitMessage({
            type: 'subscribed',
            targetKey: 'display:primary',
            ok: true,
            quality: 'standard',
        });
        expect(onSubscribed).toHaveBeenCalledTimes(1);

        dc.emitMessage({
            type: 'frame',
            frame: {
                machineId: 'm1',
                targetKey: 'display:primary',
                seq: 7,
                codec: 'h264',
                keyFrame: true,
                payload: 'enc-frame',
            },
        });
        expect(frames).toEqual(['enc-frame']);

        // Outgoing large encrypted payload is split into 48KB chunks.
        dc.sent = [];
        const hugePayload = 'x'.repeat(COMPUTER_RTC_CHUNK_SIZE + 1000);
        expect(transport.sendInput('display:primary', hugePayload)).toBe(true);
        const sentChunks = dc.sent.map((raw) => JSON.parse(raw) as ComputerDirectStreamChunkMessage);
        expect(sentChunks.length).toBeGreaterThanOrEqual(2);
        expect(sentChunks[0]).toMatchObject({
            type: 'chunk',
            index: 0,
            total: sentChunks.length,
        });
        const reassembled = sentChunks.map((chunk) => chunk.data).join('');
        expect(JSON.parse(reassembled)).toEqual({
            type: 'input',
            targetKey: 'display:primary',
            payload: hugePayload,
        });

        // Incoming chunked frame is reassembled and dispatched.
        const bigFrame = {
            type: 'frame',
            frame: {
                machineId: 'm1',
                targetKey: 'display:primary',
                seq: 8,
                codec: 'jpeg',
                payload: 'y'.repeat(COMPUTER_RTC_CHUNK_SIZE + 500),
            },
        };
        const serialized = JSON.stringify(bigFrame);
        const total = Math.ceil(serialized.length / COMPUTER_RTC_CHUNK_SIZE);
        for (let index = 0; index < total; index += 1) {
            dc.emitMessage({
                type: 'chunk',
                id: 99,
                index,
                total,
                data: serialized.slice(
                    index * COMPUTER_RTC_CHUNK_SIZE,
                    (index + 1) * COMPUTER_RTC_CHUNK_SIZE,
                ),
            });
        }
        expect(frames).toHaveLength(2);
        expect(frames[1].length).toBe(COMPUTER_RTC_CHUNK_SIZE + 500);

        off();
        expect(JSON.parse(dc.sent[dc.sent.length - 1])).toEqual({
            type: 'unsubscribe',
            targetKey: 'display:primary',
        });
    });

    it('supports heartbeat ping/pong keepalive and times out when pong is missing', async () => {
        const signalTransport = new MockSignalTransport();
        updateMachineDirectStreamEndpoint('m1', {
            urls: [],
            token: 'tok-hb',
            version: 1,
            webrtc: true,
        });
        const pending = connectWebRtcComputerTransport('m1', {
            RTCPeerConnectionImpl: MockRTCPeerConnection,
            signalTransport,
            heartbeatIntervalMs: 1000,
        });
        await flushMicrotasks();
        const pc = MockRTCPeerConnection.instances[0];
        const dc = pc.channel!;
        signalTransport.emit({
            machineId: 'm1',
            peerId: signalTransport.sent[0].data.peerId,
            signal: { type: 'answer', sdp: 'v=0\r\nanswer' },
        });
        await flushMicrotasks();
        dc.emitOpen();
        const transport = (await pending)!;
        dc.sent = [];

        await vi.advanceTimersByTimeAsync(1000);
        expect(dc.sent.map((raw) => JSON.parse(raw))).toEqual([
            { type: 'ping', ts: expect.any(Number) },
        ]);
        dc.emitMessage({ type: 'pong', ts: Date.now() });
        await vi.advanceTimersByTimeAsync(1000);
        expect(dc.sent.filter((raw) => JSON.parse(raw).type === 'ping')).toHaveLength(2);
        // Missing pong on next interval tears down and notifies remote close.
        await vi.advanceTimersByTimeAsync(1000);
        expect(transport.isOpen()).toBe(false);
        expect(
            signalTransport.sent.some((entry) => entry.data.signal.type === 'close'),
        ).toBe(true);
    });

    it('applies timeout cooldown, resets on endpoint change, and handles remote close', async () => {
        const signalTransport = new MockSignalTransport();
        updateMachineDirectStreamEndpoint('m1', {
            urls: [],
            token: 'tok-timeout',
            version: 1,
            webrtc: true,
        });
        const first = connectWebRtcComputerTransport('m1', {
            RTCPeerConnectionImpl: MockRTCPeerConnection,
            signalTransport,
        });
        await vi.advanceTimersByTimeAsync(WEBRTC_CONNECT_TIMEOUT_MS);
        expect(await first).toBeNull();
        expect(
            canConnectWebRtcComputerTransport('m1', {
                RTCPeerConnectionImpl: MockRTCPeerConnection,
            }),
        ).toBe(false);

        const blocked = connectWebRtcComputerTransport('m1', {
            RTCPeerConnectionImpl: MockRTCPeerConnection,
            signalTransport,
        });
        expect(await blocked).toBeNull();
        expect(MockRTCPeerConnection.instances).toHaveLength(1);
        expect(WEBRTC_CONNECT_COOLDOWN_MS).toBe(10_000);

        updateMachineDirectStreamEndpoint('m1', {
            urls: [],
            token: 'tok-timeout-2',
            version: 1,
            webrtc: true,
        });
        const second = connectWebRtcComputerTransport('m1', {
            RTCPeerConnectionImpl: MockRTCPeerConnection,
            signalTransport,
        });
        await flushMicrotasks();
        expect(MockRTCPeerConnection.instances).toHaveLength(2);
        const pc = MockRTCPeerConnection.instances[1];
        const peerId = signalTransport.sent[signalTransport.sent.length - 1].data.peerId;
        signalTransport.emit({
            machineId: 'm1',
            peerId,
            signal: { type: 'answer', sdp: 'v=0\r\nanswer' },
        });
        await flushMicrotasks();
        pc.channel!.emitOpen();
        const transport = await second;
        expect(transport).not.toBeNull();

        // Remote close tears down the transport.
        signalTransport.emit({
            machineId: 'm1',
            peerId,
            signal: { type: 'close', reason: 'bye' },
        });
        expect(transport?.isOpen()).toBe(false);
        expect(getActiveWebRtcComputerTransport('m1')).toBeNull();
    });
});
