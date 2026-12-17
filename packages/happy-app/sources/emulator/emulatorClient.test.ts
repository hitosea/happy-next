import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    EMULATOR_CONTROL_RPC,
    EMULATOR_FRAME_EVENT,
    EMULATOR_INPUT_EVENT,
    EMULATOR_RTC_SIGNAL_EVENT,
    EMULATOR_SUBSCRIBE_EVENT,
    EMULATOR_UNSUBSCRIBE_EVENT,
    type EmulatorRelayedFrame,
    type EmulatorRtcClientSignal,
    type EmulatorStreamPacket,
} from 'happy-wire';

let frameSocketHandler: ((frame: EmulatorRelayedFrame) => void) | null = null;
let rtcSignalHandler: ((signal: EmulatorRtcClientSignal) => void) | null = null;
let reconnectedListener: (() => void) | null = null;

const machineRPC = vi.fn();
const emitWithAck = vi.fn();
const send = vi.fn();
const encryptMachinePayload = vi.fn();
const decryptMachinePayload = vi.fn();
const onMessage = vi.fn((event: string, handler: (data: unknown) => void) => {
    if (event === EMULATOR_FRAME_EVENT) {
        frameSocketHandler = handler as (frame: EmulatorRelayedFrame) => void;
    } else if (event === EMULATOR_RTC_SIGNAL_EVENT) {
        rtcSignalHandler = handler as (signal: EmulatorRtcClientSignal) => void;
    }
    return () => {
        if (event === EMULATOR_FRAME_EVENT) {
            frameSocketHandler = null;
        } else if (event === EMULATOR_RTC_SIGNAL_EVENT) {
            rtcSignalHandler = null;
        }
    };
});
const onReconnected = vi.fn((listener: () => void) => {
    reconnectedListener = listener;
    return () => {
        reconnectedListener = null;
    };
});

vi.mock('@/sync/apiSocket', () => ({
    apiSocket: {
        machineRPC: (...args: unknown[]) => machineRPC(...args),
        emitWithAck: (...args: unknown[]) => emitWithAck(...args),
        send: (...args: unknown[]) => send(...args),
        encryptMachinePayload: (...args: unknown[]) => encryptMachinePayload(...args),
        decryptMachinePayload: (...args: unknown[]) => decryptMachinePayload(...args),
        onMessage: (...args: [string, (data: unknown) => void]) => onMessage(...args),
        onReconnected: (...args: [() => void]) => onReconnected(...args),
    },
}));

import {
    EmulatorControlRpcError,
    emulatorButton,
    emulatorDevices,
    emulatorStatus,
    getActiveDirectEmulatorTransport,
    sendEmulatorInput,
    subscribeEmulatorStream,
    WEBRTC_RELAY_GRACE_MS,
    type EmulatorStreamRoute,
    type EmulatorStreamRouteDetail,
} from './emulatorClient';
import {
    DIRECT_CONNECT_TIMEOUT_MS,
    getMachineDirectStreamEndpoint,
    resetDirectEmulatorConnectionsForTests,
    updateMachineDirectStreamEndpoint,
    type DirectWebSocketLike,
} from './emulatorDirectConnection';
import {
    resetWebRtcEmulatorConnectionsForTests,
    type RtcDataChannelLike,
    type RtcIceCandidateLike,
    type RtcPeerConnectionLike,
    type RtcSessionDescriptionLike,
} from './emulatorWebRtcConnection';

class MockDirectWebSocket implements DirectWebSocketLike {
    static instances: MockDirectWebSocket[] = [];

    readonly url: string;
    readyState = 0;
    onopen: ((event?: unknown) => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: ((event?: unknown) => void) | null = null;
    onclose: ((event?: unknown) => void) | null = null;
    sent: string[] = [];
    closed = false;

    constructor(url: string) {
        this.url = url;
        MockDirectWebSocket.instances.push(this);
    }

    send(data: string): void {
        if (this.readyState !== 1) {
            throw new Error('Socket not open');
        }
        this.sent.push(data);
    }

    close(): void {
        this.closed = true;
        this.readyState = 3;
    }

    emitOpen(): void {
        this.readyState = 1;
        this.onopen?.({});
    }

    emitMessage(payload: unknown): void {
        this.onmessage?.({ data: typeof payload === 'string' ? payload : JSON.stringify(payload) });
    }

    emitClose(): void {
        this.readyState = 3;
        this.onclose?.({});
    }
}

class MockRtcDataChannel implements RtcDataChannelLike {
    readonly label: string;
    readyState: 'connecting' | 'open' | 'closing' | 'closed' = 'connecting';
    onopen: ((event?: unknown) => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: ((event?: unknown) => void) | null = null;
    onclose: ((event?: unknown) => void) | null = null;
    sent: string[] = [];
    closed = false;

    constructor(label: string) {
        this.label = label;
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

    connectionState = 'new';
    onicecandidate: ((event: { candidate: RtcIceCandidateLike | null }) => void) | null = null;
    onconnectionstatechange: ((event?: unknown) => void) | null = null;
    channel: MockRtcDataChannel | null = null;
    closed = false;

    constructor() {
        MockRTCPeerConnection.instances.push(this);
    }

    createDataChannel(label: string): RtcDataChannelLike {
        const dc = new MockRtcDataChannel(label);
        this.channel = dc;
        return dc;
    }

    async createOffer(): Promise<RtcSessionDescriptionLike> {
        return { type: 'offer', sdp: 'v=0\r\noffer' };
    }

    async setLocalDescription(_desc: RtcSessionDescriptionLike): Promise<void> {}

    async setRemoteDescription(_desc: RtcSessionDescriptionLike): Promise<void> {}

    async addIceCandidate(_candidate: RtcIceCandidateLike): Promise<void> {}

    close(): void {
        this.closed = true;
        this.connectionState = 'closed';
    }
}

beforeEach(() => {
    machineRPC.mockReset();
    emitWithAck.mockReset();
    send.mockReset();
    encryptMachinePayload.mockReset();
    decryptMachinePayload.mockReset();
    onMessage.mockClear();
    onReconnected.mockClear();
    frameSocketHandler = null;
    rtcSignalHandler = null;
    reconnectedListener = null;
    MockDirectWebSocket.instances = [];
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

describe('emulatorClient RPC', () => {
    it('unwraps successful EMULATOR_CONTROL_RPC responses', async () => {
        machineRPC.mockResolvedValue({
            ok: true,
            result: {
                action: 'devices',
                data: {
                    devices: [
                        {
                            id: 'emulator-5554',
                            name: 'Pixel 8',
                            platform: 'android',
                            kind: 'avd',
                            state: 'booted',
                        },
                    ],
                    availability: {
                        android: { available: true },
                        ios: { available: false, reason: 'macOS only' },
                    },
                    sessions: [],
                },
            },
        });

        const res = await emulatorDevices('m1', { refresh: true });

        expect(machineRPC).toHaveBeenCalledWith(
            'm1',
            EMULATOR_CONTROL_RPC,
            {
                action: 'devices',
                params: { includeOffline: true, refresh: true },
            },
            30_000,
        );
        expect(res.devices).toHaveLength(1);
        expect(res.devices[0].id).toBe('emulator-5554');
    });

    it('throws EmulatorControlRpcError with code when backend returns ok: false', async () => {
        machineRPC.mockResolvedValue({
            ok: false,
            code: 'device_not_found',
            error: 'No such emulator',
            details: { deviceId: 'missing' },
        });

        await expect(
            emulatorButton('m1', { deviceId: 'missing', button: 'home' }),
        ).rejects.toMatchObject({
            name: 'EmulatorControlRpcError',
            code: 'device_not_found',
            message: 'No such emulator',
            details: { deviceId: 'missing' },
        });

        await expect(
            emulatorButton('m1', { deviceId: 'missing', button: 'home' }),
        ).rejects.toBeInstanceOf(EmulatorControlRpcError);
    });
});

describe('subscribeEmulatorStream', () => {
    it('subscribes, decrypts packets in strict arrival order, re-subscribes on reconnect, and unsubscribes on cleanup', async () => {
        emitWithAck.mockResolvedValue({ ok: true });

        // Resolve frame 2 faster than frame 1 to prove arrival-order preservation.
        let resolveFirst!: (val: EmulatorStreamPacket) => void;
        decryptMachinePayload
            .mockImplementationOnce(
                () =>
                    new Promise<EmulatorStreamPacket>((resolve) => {
                        resolveFirst = resolve;
                    }),
            )
            .mockResolvedValueOnce({
                t: 'frame',
                codec: 'h264',
                seq: 2,
                timestampMs: 200,
                width: 720,
                height: 1600,
                orientation: 'portrait',
                keyFrame: true,
                dataBase64: 'AAAA',
            });

        const received: EmulatorStreamPacket[] = [];
        const onSubscribed = vi.fn();
        const onReconnectedCb = vi.fn();

        const stop = subscribeEmulatorStream(
            'm1',
            'dev-1',
            (packet) => {
                received.push(packet);
            },
            { onSubscribed, onReconnected: onReconnectedCb },
        );

        expect(emitWithAck).toHaveBeenCalledWith(
            EMULATOR_SUBSCRIBE_EVENT,
            { machineId: 'm1', deviceId: 'dev-1' },
            15_000,
        );

        frameSocketHandler?.({
            machineId: 'm1',
            deviceId: 'dev-1',
            seq: 1,
            codec: 'h264',
            config: true,
            payload: 'enc-1',
        });
        frameSocketHandler?.({
            machineId: 'm1',
            deviceId: 'dev-1',
            seq: 2,
            codec: 'h264',
            keyFrame: true,
            payload: 'enc-2',
        });

        // Frame 2 resolved already, but must wait for frame 1 so SPS/PPS precedes IDR.
        await Promise.resolve();
        expect(received).toHaveLength(0);

        resolveFirst({
            t: 'frame',
            codec: 'h264',
            seq: 1,
            timestampMs: 100,
            width: 720,
            height: 1600,
            orientation: 'portrait',
            config: true,
            dataBase64: 'AQID',
        });

        await new Promise((r) => setTimeout(r, 10));
        expect(received.map((p) => (p.t === 'frame' ? p.seq : -1))).toEqual([1, 2]);
        expect(onSubscribed).toHaveBeenCalledTimes(1);

        // Simulate socket reconnect -> must re-subscribe.
        reconnectedListener?.();
        await new Promise((r) => setTimeout(r, 10));
        expect(onReconnectedCb).toHaveBeenCalledTimes(1);

        stop();
        expect(send).toHaveBeenCalledWith(
            EMULATOR_UNSUBSCRIBE_EVENT,
            { machineId: 'm1', deviceId: 'dev-1' },
        );
        expect(frameSocketHandler).toBeNull();
    });
});

describe('sendEmulatorInput', () => {
    it('preserves strict ordering across concurrent async encryptions for touch sequences', async () => {
        let resolveDown!: (cipher: string) => void;
        encryptMachinePayload
            .mockImplementationOnce(
                () =>
                    new Promise<string>((resolve) => {
                        resolveDown = resolve;
                    }),
            )
            .mockResolvedValueOnce('cipher-up');

        const pDown = sendEmulatorInput('m1', 'dev-1', {
            kind: 'touch',
            phase: 'down',
            x: 0.5,
            y: 0.5,
            pointerId: 0,
        });
        const pUp = sendEmulatorInput('m1', 'dev-1', {
            kind: 'touch',
            phase: 'up',
            x: 0.5,
            y: 0.5,
            pointerId: 0,
        });

        await Promise.resolve();
        expect(send).not.toHaveBeenCalled();

        resolveDown('cipher-down');
        const [ok1, ok2] = await Promise.all([pDown, pUp]);

        expect(ok1).toBe(true);
        expect(ok2).toBe(true);
        expect(send.mock.calls).toEqual([
            [EMULATOR_INPUT_EVENT, { machineId: 'm1', deviceId: 'dev-1', payload: 'cipher-down' }],
            [EMULATOR_INPUT_EVENT, { machineId: 'm1', deviceId: 'dev-1', payload: 'cipher-up' }],
        ]);
    });
});

describe('direct stream integration & seamless relay fallback', () => {
    it('caches directStream endpoint automatically from emulatorDevices and emulatorStatus', async () => {
        machineRPC.mockResolvedValueOnce({
            ok: true,
            result: {
                action: 'devices',
                data: {
                    devices: [],
                    availability: {
                        android: { available: true },
                        ios: { available: false },
                        directStream: {
                            urls: ['ws://127.0.0.1:54321/emulator'],
                            token: 'tok-from-devices',
                            version: 1,
                        },
                    },
                    sessions: [],
                },
            },
        });

        await emulatorDevices('m1');
        expect(getMachineDirectStreamEndpoint('m1')).toEqual({
            urls: ['ws://127.0.0.1:54321/emulator'],
            token: 'tok-from-devices',
            version: 1,
        });

        machineRPC.mockResolvedValueOnce({
            ok: true,
            result: {
                action: 'status',
                data: {
                    session: null,
                    sessions: [],
                    availability: {
                        android: { available: true },
                        ios: { available: false },
                        directStream: {
                            urls: ['ws://192.168.1.50:54321/emulator'],
                            token: 'tok-from-status',
                            version: 1,
                        },
                    },
                },
            },
        });

        await emulatorStatus('m1');
        expect(getMachineDirectStreamEndpoint('m1')).toEqual({
            urls: ['ws://192.168.1.50:54321/emulator'],
            token: 'tok-from-status',
            version: 1,
        });
    });

    it('uses direct WebSocket for frames and input when direct race succeeds, and unsubscribes cleanly', async () => {
        vi.stubGlobal('WebSocket', MockDirectWebSocket);
        updateMachineDirectStreamEndpoint('m1', {
            urls: ['ws://127.0.0.1:54321/emulator', 'ws://192.168.1.10:54321/emulator'],
            token: 'tok-direct',
            version: 1,
        });

        decryptMachinePayload.mockResolvedValue({
            t: 'frame',
            codec: 'h264',
            seq: 1,
            timestampMs: 100,
            width: 720,
            height: 1600,
            orientation: 'portrait',
            keyFrame: true,
            dataBase64: 'AQID',
        });
        encryptMachinePayload.mockResolvedValue('cipher-direct-tap');

        const routes: Array<'direct' | 'relay'> = [];
        const routeDetails: Array<EmulatorStreamRouteDetail | undefined> = [];
        const packets: EmulatorStreamPacket[] = [];
        const onSubscribed = vi.fn();
        const onError = vi.fn();

        const stop = subscribeEmulatorStream(
            'm1',
            'dev-1',
            (packet) => packets.push(packet),
            {
                onSubscribed,
                onError,
                onRouteChange: (route, detail) => {
                    routes.push(route);
                    routeDetails.push(detail);
                },
            },
        );

        expect(MockDirectWebSocket.instances).toHaveLength(2);
        MockDirectWebSocket.instances[0].emitOpen();
        await new Promise((r) => setTimeout(r, 10));

        // Direct won: cloud relay subscribe was never called.
        expect(emitWithAck).not.toHaveBeenCalled();
        expect(routes).toEqual(['direct']);
        expect(routeDetails).toEqual(['ws']);
        expect(MockDirectWebSocket.instances[1].closed).toBe(true);

        const ws = MockDirectWebSocket.instances[0];
        expect(ws.sent.map((s) => JSON.parse(s))).toEqual([
            { type: 'subscribe', deviceId: 'dev-1' },
        ]);

        ws.emitMessage({ type: 'subscribed', deviceId: 'dev-1', ok: true });
        expect(onSubscribed).toHaveBeenCalledTimes(1);

        ws.emitMessage({
            type: 'frame',
            frame: {
                machineId: 'm1',
                deviceId: 'dev-1',
                seq: 1,
                codec: 'h264',
                keyFrame: true,
                payload: 'enc-direct-1',
            },
        });
        await new Promise((r) => setTimeout(r, 10));
        expect(packets).toHaveLength(1);
        expect(onError).not.toHaveBeenCalled();

        // Input goes directly through the direct socket instead of apiSocket.send.
        const inputOk = await sendEmulatorInput('m1', 'dev-1', {
            kind: 'touch',
            phase: 'down',
            x: 0.5,
            y: 0.5,
            pointerId: 0,
        });
        expect(inputOk).toBe(true);
        expect(send).not.toHaveBeenCalled();
        expect(JSON.parse(ws.sent[ws.sent.length - 1])).toEqual({
            type: 'input',
            deviceId: 'dev-1',
            payload: 'cipher-direct-tap',
        });

        stop();
        expect(JSON.parse(ws.sent[ws.sent.length - 1])).toEqual({
            type: 'unsubscribe',
            deviceId: 'dev-1',
        });
        expect(send).not.toHaveBeenCalled();
    });

    it('falls back seamlessly to cloud relay when direct connect times out', async () => {
        vi.useFakeTimers();
        vi.stubGlobal('WebSocket', MockDirectWebSocket);
        emitWithAck.mockResolvedValue({ ok: true });

        updateMachineDirectStreamEndpoint('m1', {
            urls: ['ws://192.168.1.99:54321/emulator'],
            token: 'tok-timeout',
            version: 1,
        });

        const routes: Array<'direct' | 'relay'> = [];
        const routeDetails: Array<EmulatorStreamRouteDetail | undefined> = [];
        const onSubscribed = vi.fn();
        const onError = vi.fn();

        const stop = subscribeEmulatorStream(
            'm1',
            'dev-1',
            () => {},
            {
                onSubscribed,
                onError,
                onRouteChange: (route, detail) => {
                    routes.push(route);
                    routeDetails.push(detail);
                },
            },
        );

        expect(emitWithAck).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(DIRECT_CONNECT_TIMEOUT_MS);

        expect(routes).toEqual(['relay']);
        expect(routeDetails).toEqual(['relay']);
        expect(emitWithAck).toHaveBeenCalledWith(
            EMULATOR_SUBSCRIBE_EVENT,
            { machineId: 'm1', deviceId: 'dev-1' },
            15_000,
        );
        expect(onSubscribed).toHaveBeenCalledTimes(1);
        expect(onError).not.toHaveBeenCalled();

        stop();
        expect(send).toHaveBeenCalledWith(EMULATOR_UNSUBSCRIBE_EVENT, {
            machineId: 'm1',
            deviceId: 'dev-1',
        });
    });

    it('falls back seamlessly to cloud relay without error if direct socket drops mid-stream', async () => {
        vi.stubGlobal('WebSocket', MockDirectWebSocket);
        emitWithAck.mockResolvedValue({ ok: true });
        encryptMachinePayload.mockResolvedValue('cipher-after-drop');

        updateMachineDirectStreamEndpoint('m1', {
            urls: ['ws://127.0.0.1:54321/emulator'],
            token: 'tok-drop',
            version: 1,
        });

        decryptMachinePayload.mockResolvedValue({
            t: 'frame',
            codec: 'h264',
            seq: 2,
            timestampMs: 200,
            width: 720,
            height: 1600,
            orientation: 'portrait',
            keyFrame: true,
            dataBase64: 'AAAA',
        });

        const routes: Array<'direct' | 'relay'> = [];
        const routeDetails: Array<EmulatorStreamRouteDetail | undefined> = [];
        const packets: EmulatorStreamPacket[] = [];
        const onSubscribed = vi.fn();
        const onReconnectedCb = vi.fn();
        const onError = vi.fn();

        const stop = subscribeEmulatorStream(
            'm1',
            'dev-1',
            (packet) => packets.push(packet),
            {
                onSubscribed,
                onReconnected: onReconnectedCb,
                onError,
                onRouteChange: (route, detail) => {
                    routes.push(route);
                    routeDetails.push(detail);
                },
            },
        );

        const ws = MockDirectWebSocket.instances[0];
        ws.emitOpen();
        await new Promise((r) => setTimeout(r, 10));
        ws.emitMessage({ type: 'subscribed', deviceId: 'dev-1', ok: true });

        expect(routes).toEqual(['direct']);
        expect(routeDetails).toEqual(['ws']);
        expect(onSubscribed).toHaveBeenCalledTimes(1);

        // Simulate abrupt mid-stream LAN socket disconnect.
        ws.emitClose();
        await new Promise((r) => setTimeout(r, 10));

        expect(routes).toEqual(['direct', 'relay']);
        expect(routeDetails).toEqual(['ws', 'relay']);
        expect(emitWithAck).toHaveBeenCalledWith(
            EMULATOR_SUBSCRIBE_EVENT,
            { machineId: 'm1', deviceId: 'dev-1' },
            15_000,
        );
        expect(onReconnectedCb).toHaveBeenCalledTimes(1);
        expect(onError).not.toHaveBeenCalled();

        // Subsequent frames arrive over cloud relay seamlessly.
        frameSocketHandler?.({
            machineId: 'm1',
            deviceId: 'dev-1',
            seq: 2,
            codec: 'h264',
            keyFrame: true,
            payload: 'enc-relay-2',
        });
        await new Promise((r) => setTimeout(r, 10));
        expect(packets).toHaveLength(1);

        // Input also seamlessly falls back to cloud relay.
        const ok = await sendEmulatorInput('m1', 'dev-1', {
            kind: 'button',
            button: 'home',
            longPress: false,
        });
        expect(ok).toBe(true);
        expect(send).toHaveBeenCalledWith(EMULATOR_INPUT_EVENT, {
            machineId: 'm1',
            deviceId: 'dev-1',
            payload: 'cipher-after-drop',
        });

        stop();
    });
});

describe('WebRTC direct stream integration, hot-upgrade & fallback', () => {
    it('skips blocked LAN ws:// on https: page, connects directly via WebRTC within 450ms (zero relay), and sends encrypted input over WebRTC', async () => {
        vi.useFakeTimers();
        vi.stubGlobal('window', { location: { protocol: 'https:' } });
        vi.stubGlobal('WebSocket', MockDirectWebSocket);
        vi.stubGlobal('RTCPeerConnection', MockRTCPeerConnection);

        updateMachineDirectStreamEndpoint('m1', {
            urls: ['ws://192.168.1.50:54321/emulator'],
            token: 'tok-rtc-lan',
            version: 1,
            webrtc: true,
        });

        decryptMachinePayload.mockResolvedValue({
            t: 'frame',
            codec: 'h264',
            seq: 1,
            timestampMs: 100,
            width: 720,
            height: 1600,
            orientation: 'portrait',
            keyFrame: true,
            dataBase64: 'AQID',
        });
        encryptMachinePayload.mockResolvedValue('cipher-webrtc-tap');

        const routes: Array<'direct' | 'relay'> = [];
        const routeDetails: Array<EmulatorStreamRouteDetail | undefined> = [];
        const packets: EmulatorStreamPacket[] = [];
        const onSubscribed = vi.fn();

        const stop = subscribeEmulatorStream(
            'm1',
            'dev-1',
            (packet) => packets.push(packet),
            {
                onSubscribed,
                onRouteChange: (route, detail) => {
                    routes.push(route);
                    routeDetails.push(detail);
                },
            },
        );

        // LAN ws:// is skipped on https: page; WebRTC starts immediately without touching relay.
        expect(MockDirectWebSocket.instances).toHaveLength(0);
        expect(MockRTCPeerConnection.instances).toHaveLength(1);
        expect(emitWithAck).not.toHaveBeenCalled();

        // Advance 150ms (< 450ms grace) and complete WebRTC DataChannel open.
        await vi.advanceTimersByTimeAsync(150);
        const pc = MockRTCPeerConnection.instances[0];
        const offerCall = send.mock.calls.find(([ev]) => ev === EMULATOR_RTC_SIGNAL_EVENT);
        expect(offerCall).toBeDefined();
        const peerId = (offerCall![1] as EmulatorRtcClientSignal).peerId;

        rtcSignalHandler?.({
            machineId: 'm1',
            peerId,
            signal: { type: 'answer', sdp: 'v=0\r\nanswer' },
        });
        pc.channel!.emitOpen();
        await vi.advanceTimersByTimeAsync(10);

        // Zero cloud relay traffic; active transport is WebRTC.
        expect(emitWithAck).not.toHaveBeenCalled();
        expect(routes).toEqual(['direct']);
        expect(routeDetails).toEqual(['webrtc']);
        expect(getActiveDirectEmulatorTransport('m1')?.routeKind).toBe('webrtc');

        const dc = pc.channel!;
        expect(dc.sent.map((s) => JSON.parse(s))).toEqual([
            { type: 'subscribe', deviceId: 'dev-1' },
        ]);
        dc.emitMessage({ type: 'subscribed', deviceId: 'dev-1', ok: true });
        expect(onSubscribed).toHaveBeenCalledTimes(1);

        dc.emitMessage({
            type: 'frame',
            frame: {
                machineId: 'm1',
                deviceId: 'dev-1',
                seq: 1,
                codec: 'h264',
                keyFrame: true,
                payload: 'enc-rtc-1',
            },
        });
        await vi.advanceTimersByTimeAsync(10);
        expect(packets).toHaveLength(1);

        // Encrypted input goes directly over WebRTC DataChannel, never over EMULATOR_INPUT_EVENT.
        send.mockClear();
        const ok = await sendEmulatorInput('m1', 'dev-1', {
            kind: 'touch',
            phase: 'down',
            x: 0.4,
            y: 0.6,
            pointerId: 0,
        });
        expect(ok).toBe(true);
        expect(send).not.toHaveBeenCalled();
        expect(JSON.parse(dc.sent[dc.sent.length - 1])).toEqual({
            type: 'input',
            deviceId: 'dev-1',
            payload: 'cipher-webrtc-tap',
        });

        stop();
        expect(JSON.parse(dc.sent[dc.sent.length - 1])).toEqual({
            type: 'unsubscribe',
            deviceId: 'dev-1',
        });
    });

    it('starts cloud relay after 450ms grace period and seamlessly hot-upgrades when WebRTC opens later', async () => {
        vi.useFakeTimers();
        vi.stubGlobal('window', { location: { protocol: 'https:' } });
        vi.stubGlobal('RTCPeerConnection', MockRTCPeerConnection);
        emitWithAck.mockResolvedValue({ ok: true });
        encryptMachinePayload.mockResolvedValue('cipher-after-upgrade');

        updateMachineDirectStreamEndpoint('m1', {
            urls: ['ws://192.168.1.50:54321/emulator'],
            token: 'tok-upgrade',
            version: 1,
            webrtc: true,
        });

        decryptMachinePayload
            .mockResolvedValueOnce({
                t: 'frame',
                codec: 'h264',
                seq: 1,
                timestampMs: 100,
                width: 720,
                height: 1600,
                orientation: 'portrait',
                keyFrame: true,
                dataBase64: 'AQID',
            })
            .mockResolvedValueOnce({
                t: 'frame',
                codec: 'h264',
                seq: 2,
                timestampMs: 200,
                width: 720,
                height: 1600,
                orientation: 'portrait',
                keyFrame: false,
                dataBase64: 'BAUG',
            });

        const routeEvents: Array<[EmulatorStreamRoute, EmulatorStreamRouteDetail | undefined]> = [];
        const packets: EmulatorStreamPacket[] = [];
        const onSubscribed = vi.fn();

        const stop = subscribeEmulatorStream(
            'm1',
            'dev-1',
            (packet) => packets.push(packet),
            {
                onSubscribed,
                onRouteChange: (route, detail) => routeEvents.push([route, detail]),
            },
        );

        // Before 450ms: still waiting for WebRTC, no relay yet.
        await vi.advanceTimersByTimeAsync(WEBRTC_RELAY_GRACE_MS - 10);
        expect(emitWithAck).not.toHaveBeenCalled();

        // Cross 450ms grace window -> cloud relay starts so video renders immediately.
        await vi.advanceTimersByTimeAsync(20);
        expect(routeEvents).toEqual([['relay', 'relay']]);
        expect(emitWithAck).toHaveBeenCalledWith(
            EMULATOR_SUBSCRIBE_EVENT,
            { machineId: 'm1', deviceId: 'dev-1' },
            15_000,
        );
        expect(onSubscribed).toHaveBeenCalledTimes(1);

        // Relay delivers first frame.
        frameSocketHandler?.({
            machineId: 'm1',
            deviceId: 'dev-1',
            seq: 1,
            codec: 'h264',
            keyFrame: true,
            payload: 'enc-relay-1',
        });
        await vi.advanceTimersByTimeAsync(10);
        expect(packets).toHaveLength(1);

        // At 900ms, background WebRTC handshake finishes -> seamless hot-upgrade to direct!
        await vi.advanceTimersByTimeAsync(450);
        const pc = MockRTCPeerConnection.instances[0];
        const dc = pc.channel!;
        dc.emitOpen();
        await vi.advanceTimersByTimeAsync(10);

        expect(routeEvents).toEqual([
            ['relay', 'relay'],
            ['direct', 'webrtc'],
        ]);
        // Cloud relay was cleanly torn down (unsubscribed & frame listener detached).
        expect(send).toHaveBeenCalledWith(EMULATOR_UNSUBSCRIBE_EVENT, {
            machineId: 'm1',
            deviceId: 'dev-1',
        });
        expect(frameSocketHandler).toBeNull();
        expect(dc.sent.map((s) => JSON.parse(s))).toEqual([
            { type: 'subscribe', deviceId: 'dev-1' },
        ]);

        // Subscribed ack on upgraded WebRTC does not duplicate onSubscribed.
        dc.emitMessage({ type: 'subscribed', deviceId: 'dev-1', ok: true });
        expect(onSubscribed).toHaveBeenCalledTimes(1);

        // Subsequent frames arrive over WebRTC and inputs flow through WebRTC.
        dc.emitMessage({
            type: 'frame',
            frame: {
                machineId: 'm1',
                deviceId: 'dev-1',
                seq: 2,
                codec: 'h264',
                payload: 'enc-rtc-2',
            },
        });
        await vi.advanceTimersByTimeAsync(10);
        expect(packets.map((p) => (p.t === 'frame' ? p.seq : -1))).toEqual([1, 2]);

        const ok = await sendEmulatorInput('m1', 'dev-1', {
            kind: 'button',
            button: 'back',
            longPress: false,
        });
        expect(ok).toBe(true);
        expect(JSON.parse(dc.sent[dc.sent.length - 1])).toEqual({
            type: 'input',
            deviceId: 'dev-1',
            payload: 'cipher-after-upgrade',
        });

        stop();
    });

    it('falls back seamlessly to cloud relay when WebRTC DataChannel drops mid-stream', async () => {
        vi.useFakeTimers();
        vi.stubGlobal('window', { location: { protocol: 'https:' } });
        vi.stubGlobal('RTCPeerConnection', MockRTCPeerConnection);
        emitWithAck.mockResolvedValue({ ok: true });
        encryptMachinePayload.mockResolvedValue('cipher-rtc-drop-fallback');

        updateMachineDirectStreamEndpoint('m1', {
            urls: [],
            token: 'tok-rtc-drop',
            version: 1,
            webrtc: true,
        });

        const routes: Array<'direct' | 'relay'> = [];
        const routeDetails: Array<EmulatorStreamRouteDetail | undefined> = [];
        const onSubscribed = vi.fn();
        const onReconnectedCb = vi.fn();

        const stop = subscribeEmulatorStream(
            'm1',
            'dev-1',
            () => {},
            {
                onSubscribed,
                onReconnected: onReconnectedCb,
                onRouteChange: (route, detail) => {
                    routes.push(route);
                    routeDetails.push(detail);
                },
            },
        );

        await vi.advanceTimersByTimeAsync(50);
        const dc = MockRTCPeerConnection.instances[0].channel!;
        dc.emitOpen();
        await vi.advanceTimersByTimeAsync(10);
        dc.emitMessage({ type: 'subscribed', deviceId: 'dev-1', ok: true });

        expect(routes).toEqual(['direct']);
        expect(routeDetails).toEqual(['webrtc']);
        expect(onSubscribed).toHaveBeenCalledTimes(1);

        // Mid-stream DataChannel drop -> automatic relay fallback.
        dc.emitClose();
        await vi.advanceTimersByTimeAsync(10);

        expect(routes).toEqual(['direct', 'relay']);
        expect(routeDetails).toEqual(['webrtc', 'relay']);
        expect(emitWithAck).toHaveBeenCalledWith(
            EMULATOR_SUBSCRIBE_EVENT,
            { machineId: 'm1', deviceId: 'dev-1' },
            15_000,
        );
        expect(onReconnectedCb).toHaveBeenCalledTimes(1);
        expect(getActiveDirectEmulatorTransport('m1')).toBeNull();

        // Input falls back to cloud relay Socket.IO event.
        const ok = await sendEmulatorInput('m1', 'dev-1', {
            kind: 'button',
            button: 'home',
            longPress: false,
        });
        expect(ok).toBe(true);
        expect(send).toHaveBeenCalledWith(EMULATOR_INPUT_EVENT, {
            machineId: 'm1',
            deviceId: 'dev-1',
            payload: 'cipher-rtc-drop-fallback',
        });

        stop();
    });
});
