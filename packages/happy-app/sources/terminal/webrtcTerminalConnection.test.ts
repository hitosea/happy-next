import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    TERMINAL_RTC_CHUNK_SIZE,
    TERMINAL_RTC_DATACHANNEL_LABEL,
    TERMINAL_RTC_SIGNAL_EVENT,
    type LocalTerminalServerMessage,
    type TerminalDirectChunkMessage,
    type TerminalFrame,
    type TerminalRtcClientSignal,
} from 'happy-wire';

const apiSocketMock = vi.hoisted(() => {
    const reconnectListeners = new Set<() => void>();
    return {
        send: vi.fn(),
        onMessage: vi.fn(() => () => {}),
        onReconnected: vi.fn((listener: () => void) => {
            reconnectListeners.add(listener);
            return () => {
                reconnectListeners.delete(listener);
            };
        }),
        machineRPC: vi.fn(),
        encryptMachinePayload: vi.fn(async (_machineId: string, params: unknown) => JSON.stringify(params)),
        decryptMachineRpcResult: vi.fn(async (_machineId: string, result: string) => JSON.parse(result)),
        triggerReconnected() {
            for (const listener of [...reconnectListeners]) {
                listener();
            }
        },
        clearReconnectListeners() {
            reconnectListeners.clear();
        },
    };
});

vi.mock('@/sync/apiSocket', () => ({
    apiSocket: apiSocketMock,
}));

vi.mock('@/utils/tauri', () => ({
    isTauriDesktop: () => false,
}));

import {
    DIRECT_TERMINAL_HEARTBEAT_INTERVAL_MS,
    DIRECT_TERMINAL_MAX_IN_FLIGHT_CHUNKS,
    getActiveDirectTerminalConnection,
    terminalRPC,
} from './localTerminalConnection';
import {
    closeWebRtcTerminalConnection,
    getActiveWebRtcTerminalConnection,
    getWebRtcTerminalConnection,
    resetWebRtcTerminalConnectionsForTests,
    TERMINAL_WEBRTC_CONNECT_TIMEOUT_MS,
    TERMINAL_WEBRTC_COOLDOWN_MS,
    TERMINAL_WEBRTC_ICE_SERVERS,
    type RtcDataChannelLike,
    type RtcIceCandidateLike,
    type RtcPeerConnectionLike,
    type RtcSessionDescriptionLike,
    type TerminalRtcSignalTransport,
} from './webrtcTerminalConnection';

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
        return { type: 'offer', sdp: 'v=0\r\nmock-terminal-offer-sdp' };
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

class MockSignalTransport implements TerminalRtcSignalTransport {
    sent: Array<{ event: string; data: TerminalRtcClientSignal }> = [];
    handlers = new Map<string, (data: unknown) => void>();
    detachCount = 0;

    send(event: string, data: unknown): void {
        this.sent.push({ event, data: data as TerminalRtcClientSignal });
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

    emit(envelope: TerminalRtcClientSignal): void {
        this.handlers.get(TERMINAL_RTC_SIGNAL_EVENT)?.(envelope);
    }
}

async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 8; i += 1) {
        await Promise.resolve();
    }
}

async function openMockP2pConnection(
    machineId: string,
    signalTransport: MockSignalTransport,
    extraOptions?: { heartbeatIntervalMs?: number; timeoutMs?: number; cooldownMs?: number },
) {
    const sentBefore = signalTransport.sent.length;
    const connecting = getWebRtcTerminalConnection(machineId, {
        RTCPeerConnectionImpl: MockRTCPeerConnection,
        signalTransport,
        ...extraOptions,
    });
    await flushMicrotasks();

    const pc = MockRTCPeerConnection.instances.at(-1)!;
    const offerEnvelope = signalTransport.sent
        .slice(sentBefore)
        .find((s) => s.data.signal.type === 'offer')!.data;
    signalTransport.emit({
        machineId,
        peerId: offerEnvelope.peerId,
        signal: { type: 'answer', sdp: 'v=0\r\nmock-terminal-answer-sdp' },
    });
    await flushMicrotasks();
    pc.channel!.emitOpen();

    const conn = await connecting;
    return { conn: conn!, pc, dc: pc.channel!, peerId: offerEnvelope.peerId };
}

beforeEach(() => {
    vi.useFakeTimers();
    MockRTCPeerConnection.instances = [];
    resetWebRtcTerminalConnectionsForTests();
    apiSocketMock.clearReconnectListeners();
    apiSocketMock.send.mockClear();
    apiSocketMock.onMessage.mockClear();
    apiSocketMock.onReconnected.mockClear();
    apiSocketMock.machineRPC.mockReset();
    apiSocketMock.encryptMachinePayload.mockImplementation(async (_m: string, params: unknown) =>
        JSON.stringify(params),
    );
    apiSocketMock.decryptMachineRpcResult.mockImplementation(async (_m: string, result: string) =>
        JSON.parse(result),
    );
});

afterEach(() => {
    resetWebRtcTerminalConnectionsForTests();
    apiSocketMock.clearReconnectListeners();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('webrtcTerminalConnection', () => {
    it('returns null without throwing when RTCPeerConnection is unavailable', async () => {
        vi.stubGlobal('RTCPeerConnection', undefined);
        const conn = await getWebRtcTerminalConnection('m-no-rtc');
        expect(conn).toBeNull();
        expect(getActiveWebRtcTerminalConnection('m-no-rtc')).toBeNull();
    });

    it('exchanges offer/answer/ICE, buffers early remote ICE, deduplicates concurrent calls, and exposes active p2p connection', async () => {
        const signalTransport = new MockSignalTransport();

        const p1 = getWebRtcTerminalConnection('m1', {
            RTCPeerConnectionImpl: MockRTCPeerConnection,
            signalTransport,
        });
        const p2 = getWebRtcTerminalConnection('m1', {
            RTCPeerConnectionImpl: MockRTCPeerConnection,
            signalTransport,
        });
        expect(p1).toBe(p2);

        await flushMicrotasks();

        expect(MockRTCPeerConnection.instances).toHaveLength(1);
        const pc = MockRTCPeerConnection.instances[0];
        expect(pc.configuration).toEqual({
            iceServers: TERMINAL_WEBRTC_ICE_SERVERS.map((s) => ({ urls: s.urls })),
        });
        expect(pc.channel?.label).toBe(TERMINAL_RTC_DATACHANNEL_LABEL);
        expect(pc.channel?.init).toEqual({ ordered: true });
        expect(pc.localDescription).toEqual({ type: 'offer', sdp: 'v=0\r\nmock-terminal-offer-sdp' });

        expect(signalTransport.sent).toHaveLength(1);
        expect(signalTransport.sent[0].event).toBe(TERMINAL_RTC_SIGNAL_EVENT);
        const offerEnvelope = signalTransport.sent[0].data;
        expect(offerEnvelope.machineId).toBe('m1');
        expect(offerEnvelope.peerId.length).toBeGreaterThan(0);
        expect(offerEnvelope.signal).toEqual({
            type: 'offer',
            sdp: 'v=0\r\nmock-terminal-offer-sdp',
        });
        const peerId = offerEnvelope.peerId;

        // Local trickle ICE
        pc.emitIceCandidate({
            candidate: 'candidate:1 1 udp 2122260223 192.168.1.10 54321 typ host',
            sdpMid: '0',
            sdpMLineIndex: 0,
        });
        expect(signalTransport.sent).toHaveLength(2);
        expect(signalTransport.sent[1].data).toEqual({
            machineId: 'm1',
            peerId,
            signal: {
                type: 'ice',
                candidate: 'candidate:1 1 udp 2122260223 192.168.1.10 54321 typ host',
                sdpMid: '0',
                sdpMLineIndex: 0,
            },
        });

        // Unrelated machineId/peerId signal is ignored
        signalTransport.emit({
            machineId: 'm-other',
            peerId,
            signal: { type: 'close', reason: 'wrong-machine' },
        });

        // Remote ICE arriving BEFORE answer is buffered
        signalTransport.emit({
            machineId: 'm1',
            peerId,
            signal: {
                type: 'ice',
                candidate: 'candidate:2 1 udp 1686052607 203.0.113.5 60000 typ srflx',
                sdpMid: '0',
                sdpMLineIndex: 0,
            },
        });
        expect(pc.addedIceCandidates).toHaveLength(0);

        // Remote answer flushes buffered ICE
        signalTransport.emit({
            machineId: 'm1',
            peerId,
            signal: { type: 'answer', sdp: 'v=0\r\nmock-answer-sdp' },
        });
        await flushMicrotasks();

        expect(pc.remoteDescription).toEqual({ type: 'answer', sdp: 'v=0\r\nmock-answer-sdp' });
        expect(pc.addedIceCandidates).toEqual([
            {
                candidate: 'candidate:2 1 udp 1686052607 203.0.113.5 60000 typ srflx',
                sdpMid: '0',
                sdpMLineIndex: 0,
            },
        ]);

        // Late remote ICE after answer is applied directly
        signalTransport.emit({
            machineId: 'm1',
            peerId,
            signal: {
                type: 'ice',
                candidate: 'candidate:3 1 udp 2122260223 10.0.0.2 50000 typ host',
                sdpMid: '0',
                sdpMLineIndex: 0,
            },
        });
        await flushMicrotasks();
        expect(pc.addedIceCandidates).toHaveLength(2);

        // DataChannel opens
        pc.channel!.emitOpen();
        const conn = await p1;
        expect(conn).not.toBeNull();
        expect(conn!.routeKind).toBe('p2p');
        expect(conn!.isClosed).toBe(false);
        expect(getActiveWebRtcTerminalConnection('m1')).toBe(conn);
        expect(getActiveDirectTerminalConnection('m1')).toBe(conn);

        // Subsequent call reuses the active connection immediately
        const reused = await getWebRtcTerminalConnection('m1', {
            RTCPeerConnectionImpl: MockRTCPeerConnection,
            signalTransport,
        });
        expect(reused).toBe(conn);
        expect(MockRTCPeerConnection.instances).toHaveLength(1);
    });

    it('chunks outbound >120KB RPC requests and reassembles >120KB inbound chunked RPC snapshots', async () => {
        const signalTransport = new MockSignalTransport();
        const { conn, dc } = await openMockP2pConnection('m1', signalTransport, {
            heartbeatIntervalMs: 0,
        });

        // Outbound >120KB RPC request should be transparently chunked into <= 48KB chunks
        const largeInput = 'X'.repeat(130 * 1024);
        const rpcPromise = conn.rpc<{ snapshot: string }, { terminalId: string; data: string }>(
            'terminal-input',
            { terminalId: 'term-1', data: largeInput },
        );
        await flushMicrotasks();

        expect(dc.sent.length).toBeGreaterThanOrEqual(3);
        const parsedOutboundChunks = dc.sent.map((raw) => JSON.parse(raw) as TerminalDirectChunkMessage);
        expect(parsedOutboundChunks.every((c) => c.type === 'chunk')).toBe(true);
        const outboundId = parsedOutboundChunks[0].id;
        expect(parsedOutboundChunks.every((c) => c.id === outboundId)).toBe(true);
        expect(parsedOutboundChunks.every((c) => c.total === parsedOutboundChunks.length)).toBe(true);
        expect(parsedOutboundChunks.every((c) => c.data.length <= TERMINAL_RTC_CHUNK_SIZE)).toBe(true);

        const reassembledRequest = JSON.parse(
            parsedOutboundChunks.map((c) => c.data).join(''),
        ) as { type: string; id: number; method: string; params: string };
        expect(reassembledRequest.type).toBe('rpc');
        expect(reassembledRequest.method).toBe('terminal-input');
        expect(JSON.parse(reassembledRequest.params)).toEqual({
            terminalId: 'term-1',
            data: largeInput,
        });

        // Inbound >120KB RPC snapshot response delivered as chunk envelopes
        const largeSnapshot = 'S'.repeat(130 * 1024);
        const fullResponse: LocalTerminalServerMessage = {
            type: 'rpc-result',
            id: reassembledRequest.id,
            result: JSON.stringify({ snapshot: largeSnapshot }),
        };
        const serializedResponse = JSON.stringify(fullResponse);
        const totalChunks = Math.ceil(serializedResponse.length / TERMINAL_RTC_CHUNK_SIZE);
        expect(totalChunks).toBeGreaterThanOrEqual(3);

        // Send chunks out of order to verify index-based reassembly
        const chunkMessages: TerminalDirectChunkMessage[] = [];
        for (let i = 0; i < totalChunks; i += 1) {
            chunkMessages.push({
                type: 'chunk',
                id: 77,
                index: i,
                total: totalChunks,
                data: serializedResponse.slice(
                    i * TERMINAL_RTC_CHUNK_SIZE,
                    (i + 1) * TERMINAL_RTC_CHUNK_SIZE,
                ),
            });
        }
        for (const chunk of [...chunkMessages].reverse()) {
            dc.emitMessage(chunk);
        }

        const result = await rpcPromise;
        expect(result.snapshot).toBe(largeSnapshot);

        // Verify max in-flight chunk ID eviction (8 in-flight IDs max)
        const frames: TerminalFrame[] = [];
        conn.subscribe('term-1', (f) => frames.push(f));
        // Send incomplete chunk id=1, then 8 more incomplete chunk IDs (2..9) to evict id=1
        dc.emitMessage({ type: 'chunk', id: 1, index: 0, total: 2, data: '{"type":"frame",' });
        for (let id = 2; id <= DIRECT_TERMINAL_MAX_IN_FLIGHT_CHUNKS + 1; id += 1) {
            dc.emitMessage({ type: 'chunk', id, index: 0, total: 2, data: '{"partial":true' });
        }
        // Completing evicted id=1 should not emit a frame
        dc.emitMessage({
            type: 'chunk',
            id: 1,
            index: 1,
            total: 2,
            data: '"frame":{"terminalId":"term-1","revision":1,"payload":"x"}}',
        });
        expect(frames).toHaveLength(0);
    });

    it('delivers direct and chunked terminal frames to subscribers and unsubscribes cleanly', async () => {
        const signalTransport = new MockSignalTransport();
        const { conn, dc } = await openMockP2pConnection('m1', signalTransport, {
            heartbeatIntervalMs: 0,
        });

        const received: TerminalFrame[] = [];
        const unsubscribe = conn.subscribe('term-1', (frame) => received.push(frame));

        expect(dc.sent.map((s) => JSON.parse(s))).toEqual([
            { type: 'subscribe', terminalId: 'term-1' },
        ]);

        // Unchunked delta frame
        dc.emitMessage({
            type: 'frame',
            frame: { terminalId: 'term-1', revision: 1, payload: 'delta-1' },
        });
        expect(received).toEqual([{ terminalId: 'term-1', revision: 1, payload: 'delta-1' }]);

        // >120KB chunked snapshot frame
        const bigPayload = 'A'.repeat(125 * 1024);
        const frameMsg = JSON.stringify({
            type: 'frame',
            frame: { terminalId: 'term-1', revision: 2, payload: bigPayload },
        });
        const total = Math.ceil(frameMsg.length / TERMINAL_RTC_CHUNK_SIZE);
        for (let index = 0; index < total; index += 1) {
            dc.emitMessage({
                type: 'chunk',
                id: 99,
                index,
                total,
                data: frameMsg.slice(
                    index * TERMINAL_RTC_CHUNK_SIZE,
                    (index + 1) * TERMINAL_RTC_CHUNK_SIZE,
                ),
            });
        }

        expect(received).toHaveLength(2);
        expect(received[1]).toEqual({ terminalId: 'term-1', revision: 2, payload: bigPayload });

        unsubscribe();
        expect(dc.sent.map((s) => JSON.parse(s)).at(-1)).toEqual({
            type: 'unsubscribe',
            terminalId: 'term-1',
        });
    });

    it('sends 15s heartbeat pings, stays alive on pong, and auto-closes on heartbeat timeout', async () => {
        const signalTransport = new MockSignalTransport();
        const { conn, pc, dc } = await openMockP2pConnection('m1', signalTransport);

        const onClose = vi.fn();
        conn.onClose(onClose);

        // First heartbeat tick at 15s sends ping
        vi.advanceTimersByTime(DIRECT_TERMINAL_HEARTBEAT_INTERVAL_MS);
        const firstPing = JSON.parse(dc.sent[0]) as { type: string; ts: number };
        expect(firstPing.type).toBe('ping');
        expect(typeof firstPing.ts).toBe('number');
        expect(conn.isClosed).toBe(false);

        // Pong resets awaitingPong
        dc.emitMessage({ type: 'pong', ts: firstPing.ts });

        // Second tick sends another ping, connection remains open
        vi.advanceTimersByTime(DIRECT_TERMINAL_HEARTBEAT_INTERVAL_MS);
        expect(dc.sent).toHaveLength(2);
        expect(JSON.parse(dc.sent[1]).type).toBe('ping');
        expect(conn.isClosed).toBe(false);

        // No pong arrives before the next tick -> heartbeat timeout closes connection
        vi.advanceTimersByTime(DIRECT_TERMINAL_HEARTBEAT_INTERVAL_MS);
        expect(conn.isClosed).toBe(true);
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(pc.closed).toBe(true);
        expect(getActiveWebRtcTerminalConnection('m1')).toBeNull();
        expect(signalTransport.sent.at(-1)?.data.signal.type).toBe('close');
        expect(signalTransport.detachCount).toBe(1);
    });

    it('times out after 4s, enforces 10s cooldown, and clears cooldown on apiSocket.onReconnected', async () => {
        const signalTransport = new MockSignalTransport();

        const p1 = getWebRtcTerminalConnection('m1', {
            RTCPeerConnectionImpl: MockRTCPeerConnection,
            signalTransport,
        });
        await flushMicrotasks();

        expect(MockRTCPeerConnection.instances).toHaveLength(1);
        const pc1 = MockRTCPeerConnection.instances[0];

        // Advance past 4s handshake timeout
        vi.advanceTimersByTime(TERMINAL_WEBRTC_CONNECT_TIMEOUT_MS);
        const res1 = await p1;
        expect(res1).toBeNull();
        expect(pc1.closed).toBe(true);
        expect(signalTransport.sent.at(-1)?.data.signal).toEqual({
            type: 'close',
            reason: 'timeout',
        });
        expect(signalTransport.detachCount).toBe(1);

        // Within 10s cooldown: returns null immediately without creating a new RTCPeerConnection
        vi.advanceTimersByTime(TERMINAL_WEBRTC_COOLDOWN_MS - 1_000);
        const duringCooldown = await getWebRtcTerminalConnection('m1', {
            RTCPeerConnectionImpl: MockRTCPeerConnection,
            signalTransport,
        });
        expect(duringCooldown).toBeNull();
        expect(MockRTCPeerConnection.instances).toHaveLength(1);

        // Triggering apiSocket.onReconnected clears the cooldown immediately
        apiSocketMock.triggerReconnected();

        const p2 = getWebRtcTerminalConnection('m1', {
            RTCPeerConnectionImpl: MockRTCPeerConnection,
            signalTransport,
        });
        await flushMicrotasks();
        expect(MockRTCPeerConnection.instances).toHaveLength(2);
        const pc2 = MockRTCPeerConnection.instances[1];
        pc2.channel!.emitOpen();
        const conn2 = await p2;
        expect(conn2).not.toBeNull();

        // Also verify natural cooldown expiry after another timeout on a second machine
        const p3 = getWebRtcTerminalConnection('m2', {
            RTCPeerConnectionImpl: MockRTCPeerConnection,
            signalTransport,
        });
        await flushMicrotasks();
        vi.advanceTimersByTime(TERMINAL_WEBRTC_CONNECT_TIMEOUT_MS);
        expect(await p3).toBeNull();

        vi.advanceTimersByTime(TERMINAL_WEBRTC_COOLDOWN_MS + 1);
        const p4 = getWebRtcTerminalConnection('m2', {
            RTCPeerConnectionImpl: MockRTCPeerConnection,
            signalTransport,
        });
        await flushMicrotasks();
        expect(MockRTCPeerConnection.instances).toHaveLength(4);
        MockRTCPeerConnection.instances[3].channel!.emitOpen();
        expect(await p4).not.toBeNull();
    });

    it('aborts handshake and closes active connection on remote close signal without echoing close', async () => {
        const signalTransport = new MockSignalTransport();

        // Case 1: Remote close during handshake
        const p1 = getWebRtcTerminalConnection('m1', {
            RTCPeerConnectionImpl: MockRTCPeerConnection,
            signalTransport,
        });
        await flushMicrotasks();
        const pc1 = MockRTCPeerConnection.instances[0];
        const peerId1 = signalTransport.sent[0].data.peerId;
        const sentBeforeClose = signalTransport.sent.length;

        signalTransport.emit({
            machineId: 'm1',
            peerId: peerId1,
            signal: { type: 'close', reason: 'daemon_busy' },
        });

        expect(await p1).toBeNull();
        expect(pc1.closed).toBe(true);
        expect(signalTransport.sent).toHaveLength(sentBeforeClose);
        expect(signalTransport.detachCount).toBe(1);

        // Clear cooldown via reconnect, then open active connection
        apiSocketMock.triggerReconnected();
        const { conn, pc, peerId } = await openMockP2pConnection('m1', signalTransport, {
            heartbeatIntervalMs: 0,
        });
        const onClose = vi.fn();
        conn.onClose(onClose);
        const sentBeforeRemoteClose = signalTransport.sent.length;

        // Case 2: Remote close on active connection
        signalTransport.emit({
            machineId: 'm1',
            peerId,
            signal: { type: 'close', reason: 'daemon_shutdown' },
        });

        expect(conn.isClosed).toBe(true);
        expect(pc.closed).toBe(true);
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(getActiveWebRtcTerminalConnection('m1')).toBeNull();
        expect(signalTransport.sent).toHaveLength(sentBeforeRemoteClose);
    });

    it('sends close signal and cleans up when closeWebRtcTerminalConnection is called', async () => {
        const signalTransport = new MockSignalTransport();
        const { conn, pc, peerId } = await openMockP2pConnection('m1', signalTransport, {
            heartbeatIntervalMs: 0,
        });
        const onClose = vi.fn();
        conn.onClose(onClose);

        closeWebRtcTerminalConnection('m1');

        expect(conn.isClosed).toBe(true);
        expect(pc.closed).toBe(true);
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(getActiveWebRtcTerminalConnection('m1')).toBeNull();
        expect(signalTransport.sent.at(-1)?.data).toEqual({
            machineId: 'm1',
            peerId,
            signal: { type: 'close' },
        });
    });

    it('terminalRPC uses already-open P2P connection and falls back to server without blocking on cold-start WebRTC', async () => {
        // Without an open P2P connection, terminalRPC goes straight to apiSocket.machineRPC
        apiSocketMock.machineRPC.mockResolvedValueOnce({ ok: true });
        const coldResult = await terminalRPC<{ ok: true }, { terminalId: string }>(
            'm1',
            'terminal-list',
            { terminalId: 't1' },
        );
        expect(coldResult).toEqual({ ok: true });
        expect(apiSocketMock.machineRPC).toHaveBeenCalledTimes(1);
        expect(MockRTCPeerConnection.instances).toHaveLength(0);

        // Once a P2P connection is open, terminalRPC routes through it
        const signalTransport = new MockSignalTransport();
        const { dc } = await openMockP2pConnection('m1', signalTransport, {
            heartbeatIntervalMs: 0,
        });
        apiSocketMock.machineRPC.mockClear();

        const rpcPromise = terminalRPC<{ ok: true }, { terminalId: string }>(
            'm1',
            'terminal-resize',
            { terminalId: 't1' },
        );
        await flushMicrotasks();

        expect(apiSocketMock.machineRPC).not.toHaveBeenCalled();
        const sentMsg = JSON.parse(dc.sent[0]) as { type: string; id: number; method: string };
        expect(sentMsg.type).toBe('rpc');
        expect(sentMsg.method).toBe('terminal-resize');

        dc.emitMessage({
            type: 'rpc-result',
            id: sentMsg.id,
            result: JSON.stringify({ ok: true }),
        });

        expect(await rpcPromise).toEqual({ ok: true });
    });
});
