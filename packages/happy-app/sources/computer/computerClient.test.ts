import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    COMPUTER_FRAME_EVENT,
    COMPUTER_INPUT_EVENT,
    COMPUTER_RPC_METHOD,
    COMPUTER_RTC_SIGNAL_EVENT,
    COMPUTER_SUBSCRIBE_EVENT,
    COMPUTER_UNSUBSCRIBE_EVENT,
    type ComputerRelayedFrame,
    type ComputerRtcClientSignal,
    type ComputerStreamPacket,
} from 'happy-wire';

let frameSocketHandler: ((frame: ComputerRelayedFrame) => void) | null = null;
let rtcSignalHandler: ((signal: ComputerRtcClientSignal) => void) | null = null;
let reconnectedListener: (() => void) | null = null;

const machineRPC = vi.fn();
const emitWithAck = vi.fn();
const send = vi.fn();
const encryptMachinePayload = vi.fn();
const decryptMachinePayload = vi.fn();
const onMessage = vi.fn((event: string, handler: (data: unknown) => void) => {
    if (event === COMPUTER_FRAME_EVENT) {
        frameSocketHandler = handler as (frame: ComputerRelayedFrame) => void;
    } else if (event === COMPUTER_RTC_SIGNAL_EVENT) {
        rtcSignalHandler = handler as (signal: ComputerRtcClientSignal) => void;
    }
    return () => {
        if (event === COMPUTER_FRAME_EVENT) {
            frameSocketHandler = null;
        } else if (event === COMPUTER_RTC_SIGNAL_EVENT) {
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
    callComputerControl,
    ComputerControlRpcError,
    computerCapabilities,
    computerDoctor,
    computerListApps,
    computerListWindows,
    computerScreenshot,
    getActiveDirectComputerTransport,
    requestComputerPermissions,
    sendComputerInput,
    subscribeComputerStream,
    WEBRTC_RELAY_GRACE_MS,
    type ComputerStreamRoute,
    type ComputerStreamRouteDetail,
} from './computerClient';
import {
    DIRECT_CONNECT_TIMEOUT_MS,
    getMachineDirectStreamEndpoint,
    resetDirectComputerConnectionsForTests,
    updateMachineDirectStreamEndpoint,
    type DirectWebSocketLike,
} from './computerDirectConnection';
import {
    resetWebRtcComputerConnectionsForTests,
    type RtcDataChannelLike,
    type RtcIceCandidateLike,
    type RtcPeerConnectionLike,
    type RtcSessionDescriptionLike,
} from './computerWebRtcConnection';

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
        this.onmessage?.({ data: typeof payload === 'string' ? payload : JSON.stringify(payload) });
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
        return { type: 'offer', sdp: 'v=0\r\nclient-offer' };
    }

    async setLocalDescription(): Promise<void> {}
    async setRemoteDescription(): Promise<void> {}
    async addIceCandidate(): Promise<void> {}
    close(): void {
        this.closed = true;
        this.connectionState = 'closed';
    }
}

const sampleJpegPacket = (
    width: number,
    seq = 1,
): ComputerStreamPacket => ({
    t: 'jpeg',
    codec: 'jpeg',
    seq,
    timestampMs: 100,
    width,
    height: 720,
    scale: 1,
    quality: 'hd',
    targetKey: 'display:primary',
    captureEngine: 'x11',
    deliveryMode: 'background',
    dataBase64: 'AQID',
});

const wait = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
    frameSocketHandler = null;
    rtcSignalHandler = null;
    reconnectedListener = null;
    MockDirectWebSocket.instances = [];
    MockRTCPeerConnection.instances = [];
    machineRPC.mockReset();
    emitWithAck.mockReset();
    send.mockReset();
    encryptMachinePayload.mockReset();
    decryptMachinePayload.mockReset();
    onMessage.mockClear();
    onReconnected.mockClear();
    resetWebRtcComputerConnectionsForTests();
    resetDirectComputerConnectionsForTests();
});

afterEach(() => {
    resetWebRtcComputerConnectionsForTests();
    resetDirectComputerConnectionsForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('computerClient RPC wrappers', () => {
    it('unwraps capabilities, doctor, apps, windows, and screenshot requests', async () => {
        machineRPC.mockResolvedValueOnce({
            ok: true,
            result: {
                action: 'capabilities',
                data: {
                    machineId: 'm1',
                    platform: 'linux',
                    provider: 'at-spi',
                    providerVersion: '2.0',
                    protocolVersion: 1,
                    supports: {},
                    directStream: {
                        urls: ['ws://127.0.0.1:54321/computer'],
                        token: 'tok-cap',
                        version: 1,
                        webrtc: true,
                    },
                },
            },
        });
        const caps = await computerCapabilities('m1');
        expect(machineRPC).toHaveBeenCalledWith(
            'm1',
            COMPUTER_RPC_METHOD,
            { action: 'capabilities', params: {} },
            30_000,
        );
        expect(caps.provider).toBe('at-spi');
        expect(getMachineDirectStreamEndpoint('m1')).toEqual({
            urls: ['ws://127.0.0.1:54321/computer'],
            token: 'tok-cap',
            version: 1,
            webrtc: true,
        });

        machineRPC.mockResolvedValueOnce({
            ok: true,
            result: {
                action: 'doctor',
                data: {
                    ok: true,
                    platform: 'linux',
                    accessibility: { status: 'granted' },
                    screenRecording: { status: 'granted' },
                    backgroundTransport: { available: true },
                    helper: { available: true, compiled: true, signed: true },
                    missing: [],
                    recommendations: [],
                    checkedAt: 1,
                },
            },
        });
        expect((await computerDoctor('m1')).ok).toBe(true);

        machineRPC.mockResolvedValueOnce({
            ok: true,
            result: {
                action: 'permissions',
                data: {
                    platform: 'darwin',
                    opened: true,
                    alreadyGranted: false,
                    supported: true,
                    message: 'Opened permissions dialog',
                },
            },
        });
        const permRes = await requestComputerPermissions('m1', {
            permission: 'screenshots',
            locale: 'zh-Hans',
        });
        expect(machineRPC).toHaveBeenLastCalledWith(
            'm1',
            COMPUTER_RPC_METHOD,
            {
                action: 'permissions',
                params: { permission: 'screenshots', locale: 'zh-Hans' },
            },
            30_000,
        );
        expect(permRes.opened).toBe(true);

        machineRPC.mockResolvedValueOnce({
            ok: true,
            result: {
                action: 'permissions',
                data: {
                    platform: 'darwin',
                    opened: false,
                    alreadyGranted: true,
                    supported: true,
                    message: 'Already granted',
                },
            },
        });
        const permEmptyRes = await requestComputerPermissions('m1');
        expect(machineRPC).toHaveBeenLastCalledWith(
            'm1',
            COMPUTER_RPC_METHOD,
            { action: 'permissions', params: {} },
            30_000,
        );
        expect(permEmptyRes.alreadyGranted).toBe(true);

        machineRPC.mockResolvedValueOnce({
            ok: true,
            result: {
                action: 'list-apps',
                data: {
                    apps: [{ name: 'Firefox', bundleId: 'org.mozilla.firefox', pid: 12 }],
                },
            },
        });
        const apps = await computerListApps('m1', { query: 'fire' });
        expect(machineRPC).toHaveBeenLastCalledWith(
            'm1',
            COMPUTER_RPC_METHOD,
            { action: 'list-apps', params: { includeSystem: false, query: 'fire' } },
            30_000,
        );
        expect(apps.apps[0].name).toBe('Firefox');

        machineRPC.mockResolvedValueOnce({
            ok: true,
            result: {
                action: 'list-windows',
                data: {
                    app: { name: 'Firefox', pid: 12 },
                    windows: [
                        { id: 101, index: 0, title: 'Mozilla', width: 1280, height: 800 },
                    ],
                },
            },
        });
        const windows = await computerListWindows('m1', { app: 'Firefox' });
        expect(machineRPC).toHaveBeenLastCalledWith(
            'm1',
            COMPUTER_RPC_METHOD,
            {
                action: 'list-windows',
                params: { includeMinimized: true, app: 'Firefox' },
            },
            30_000,
        );
        expect(windows.windows[0].id).toBe('101');

        machineRPC.mockResolvedValueOnce({
            ok: true,
            result: {
                action: 'screenshot',
                data: { format: 'jpeg', width: 1440, height: 900, scale: 1, dataBase64: 'AAAA' },
            },
        });
        const shot = await computerScreenshot('m1', { format: 'jpeg', app: 'Firefox' });
        expect(machineRPC).toHaveBeenLastCalledWith(
            'm1',
            COMPUTER_RPC_METHOD,
            {
                action: 'screenshot',
                params: { app: 'Firefox', format: 'jpeg', includeData: true },
            },
            30_000,
        );
        expect(shot.width).toBe(1440);

        machineRPC.mockResolvedValueOnce({
            ok: true,
            result: {
                action: 'screenshot',
                data: { format: 'png', width: 800, height: 600, scale: 1 },
            },
        });
        await computerScreenshot('m1');
        expect(machineRPC).toHaveBeenLastCalledWith(
            'm1',
            COMPUTER_RPC_METHOD,
            {
                action: 'screenshot',
                params: { app: 'display', format: 'png', includeData: true },
            },
            30_000,
        );
    });

    it('throws ComputerControlRpcError with code and details on failure responses', async () => {
        machineRPC.mockResolvedValue({
            ok: false,
            code: 'permission_denied',
            error: 'Accessibility permission is missing',
            details: { permission: 'accessibility' },
        });
        await expect(callComputerControl('m1', { action: 'doctor', params: {} })).rejects.toMatchObject({
            name: 'ComputerControlRpcError',
            code: 'permission_denied',
            message: 'Accessibility permission is missing',
            details: { permission: 'accessibility' },
        });
        await expect(computerDoctor('m1')).rejects.toBeInstanceOf(ComputerControlRpcError);
    });
});

describe('subscribeComputerStream (relay & direct transports)', () => {
    it('subscribes via relay, decrypts frames in strict arrival order, re-subscribes on reconnect, and unsubscribes', async () => {
        emitWithAck.mockResolvedValue({ ok: true });

        let resolveFirst!: (val: ComputerStreamPacket) => void;
        decryptMachinePayload
            .mockImplementationOnce(
                () =>
                    new Promise<ComputerStreamPacket>((resolve) => {
                        resolveFirst = resolve;
                    }),
            )
            .mockResolvedValueOnce(sampleJpegPacket(200, 2));

        const received: ComputerStreamPacket[] = [];
        const onSubscribed = vi.fn();
        const onReconnectedCb = vi.fn();
        const routes: Array<[ComputerStreamRoute, ComputerStreamRouteDetail | undefined]> = [];

        const stop = subscribeComputerStream(
            'm1',
            'display:primary',
            (packet) => {
                received.push(packet);
            },
            {
                target: { kind: 'display' },
                quality: 'hd',
                onSubscribed,
                onReconnected: onReconnectedCb,
                onRouteChange: (route, detail) => routes.push([route, detail]),
            },
        );

        expect(emitWithAck).toHaveBeenCalledWith(
            COMPUTER_SUBSCRIBE_EVENT,
            {
                machineId: 'm1',
                targetKey: 'display:primary',
                target: { kind: 'display' },
                quality: 'hd',
            },
            15_000,
        );
        expect(routes).toEqual([['relay', 'relay']]);

        frameSocketHandler?.({
            machineId: 'm1',
            targetKey: 'display:primary',
            seq: 1,
            codec: 'jpeg',
            payload: 'enc-1',
        });
        frameSocketHandler?.({
            machineId: 'm1',
            targetKey: 'display:primary',
            seq: 2,
            codec: 'jpeg',
            payload: 'enc-2',
        });

        await Promise.resolve();
        expect(received).toHaveLength(0);

        resolveFirst(sampleJpegPacket(100, 1));
        await wait();

        expect(received.map((p) => (p.t === 'jpeg' ? p.width : -1))).toEqual([100, 200]);
        expect(onSubscribed).toHaveBeenCalledTimes(1);

        reconnectedListener?.();
        await wait();
        expect(onReconnectedCb).toHaveBeenCalledTimes(1);

        // Quality update re-subscribes over the existing relay transport without unsubscribing.
        stop.updateQuality('native');
        await wait();
        expect(emitWithAck).toHaveBeenLastCalledWith(
            COMPUTER_SUBSCRIBE_EVENT,
            {
                machineId: 'm1',
                targetKey: 'display:primary',
                target: { kind: 'display' },
                quality: 'native',
            },
            15_000,
        );
        expect(send).not.toHaveBeenCalledWith(
            COMPUTER_UNSUBSCRIBE_EVENT,
            expect.anything(),
        );

        stop();
        expect(send).toHaveBeenCalledWith(COMPUTER_UNSUBSCRIBE_EVENT, {
            machineId: 'm1',
            targetKey: 'display:primary',
        });
        expect(frameSocketHandler).toBeNull();
    });

    it('uses direct WebSocket for frames and input when direct race succeeds', async () => {
        vi.stubGlobal('WebSocket', MockDirectWebSocket);
        updateMachineDirectStreamEndpoint('m1', {
            urls: ['ws://127.0.0.1:54321/computer', 'ws://192.168.1.10:54321/computer'],
            token: 'tok-direct',
            version: 1,
        });

        decryptMachinePayload.mockResolvedValue(sampleJpegPacket(1440, 1));
        encryptMachinePayload.mockResolvedValue('cipher-direct-click');

        const routes: Array<[ComputerStreamRoute, ComputerStreamRouteDetail | undefined]> = [];
        const packets: ComputerStreamPacket[] = [];
        const onSubscribed = vi.fn();
        const onError = vi.fn();

        const stop = subscribeComputerStream(
            'm1',
            'display:primary',
            (packet) => packets.push(packet),
            {
                target: { kind: 'display' },
                quality: 'smooth',
                onSubscribed,
                onError,
                onRouteChange: (route, detail) => routes.push([route, detail]),
            },
        );

        expect(MockDirectWebSocket.instances).toHaveLength(2);
        MockDirectWebSocket.instances[0].emitOpen();
        await wait();

        expect(emitWithAck).not.toHaveBeenCalled();
        expect(routes).toEqual([['direct', 'ws']]);
        expect(MockDirectWebSocket.instances[1].closed).toBe(true);

        const ws = MockDirectWebSocket.instances[0];
        expect(ws.sent.map((s) => JSON.parse(s))).toEqual([
            {
                type: 'subscribe',
                targetKey: 'display:primary',
                target: { kind: 'display' },
                quality: 'smooth',
            },
        ]);

        ws.emitMessage({ type: 'subscribed', targetKey: 'display:primary', ok: true });
        expect(onSubscribed).toHaveBeenCalledTimes(1);

        // Updating quality sends a subscribe update on the same WebSocket (no reconnect).
        stop.updateQuality('hd');
        expect(JSON.parse(ws.sent[ws.sent.length - 1])).toEqual({
            type: 'subscribe',
            targetKey: 'display:primary',
            target: { kind: 'display' },
            quality: 'hd',
        });
        expect(
            ws.sent.some((raw) => JSON.parse(raw).type === 'unsubscribe'),
        ).toBe(false);

        ws.emitMessage({
            type: 'frame',
            frame: {
                machineId: 'm1',
                targetKey: 'display:primary',
                seq: 1,
                codec: 'jpeg',
                payload: 'enc-direct',
            },
        });
        await wait();
        expect(packets).toHaveLength(1);
        expect(onError).not.toHaveBeenCalled();
        expect(getActiveDirectComputerTransport('m1')).not.toBeNull();

        const ok = await sendComputerInput('m1', 'display:primary', {
            kind: 'mouse',
            event: 'click',
            x: 0.5,
            y: 0.5,
        });
        expect(ok).toBe(true);
        expect(send).not.toHaveBeenCalledWith(COMPUTER_INPUT_EVENT, expect.anything());
        expect(JSON.parse(ws.sent[ws.sent.length - 1])).toEqual({
            type: 'input',
            targetKey: 'display:primary',
            payload: 'cipher-direct-click',
        });

        stop();
        expect(JSON.parse(ws.sent[ws.sent.length - 1])).toEqual({
            type: 'unsubscribe',
            targetKey: 'display:primary',
        });
    });

    it('falls back seamlessly to cloud relay when direct WebSocket times out', async () => {
        vi.useFakeTimers();
        vi.stubGlobal('WebSocket', MockDirectWebSocket);
        emitWithAck.mockResolvedValue({ ok: true });

        updateMachineDirectStreamEndpoint('m1', {
            urls: ['ws://192.168.1.99:54321/computer'],
            token: 'tok-timeout',
            version: 1,
        });

        const routes: Array<[ComputerStreamRoute, ComputerStreamRouteDetail | undefined]> = [];
        const onSubscribed = vi.fn();
        const onError = vi.fn();

        const stop = subscribeComputerStream('m1', 'display:primary', () => {}, {
            onSubscribed,
            onError,
            onRouteChange: (route, detail) => routes.push([route, detail]),
        });

        expect(emitWithAck).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(DIRECT_CONNECT_TIMEOUT_MS);

        expect(routes).toEqual([['relay', 'relay']]);
        expect(emitWithAck).toHaveBeenCalledWith(
            COMPUTER_SUBSCRIBE_EVENT,
            { machineId: 'm1', targetKey: 'display:primary' },
            15_000,
        );
        expect(onSubscribed).toHaveBeenCalledTimes(1);
        expect(onError).not.toHaveBeenCalled();

        stop();
        expect(send).toHaveBeenCalledWith(COMPUTER_UNSUBSCRIBE_EVENT, {
            machineId: 'm1',
            targetKey: 'display:primary',
        });
    });

    it('connects directly via WebRTC within the grace window with zero relay traffic and sends input over DataChannel', async () => {
        vi.stubGlobal('RTCPeerConnection', MockRTCPeerConnection);
        updateMachineDirectStreamEndpoint('m1', {
            urls: [],
            token: 'tok-webrtc',
            version: 1,
            webrtc: true,
        });
        encryptMachinePayload.mockResolvedValue('cipher-rtc-input');

        const routes: Array<[ComputerStreamRoute, ComputerStreamRouteDetail | undefined]> = [];
        const onSubscribed = vi.fn();
        const stop = subscribeComputerStream('m1', 'display:primary', () => {}, {
            target: { kind: 'display' },
            quality: 'hd',
            onSubscribed,
            onRouteChange: (route, detail) => routes.push([route, detail]),
        });

        await wait(20);
        expect(MockRTCPeerConnection.instances).toHaveLength(1);
        const pc = MockRTCPeerConnection.instances[0];
        expect(pc.channel?.label).toBe('computer');
        const offerCall = send.mock.calls.find((call) => call[0] === COMPUTER_RTC_SIGNAL_EVENT);
        expect(offerCall).toBeTruthy();
        const offerEnvelope = offerCall![1] as ComputerRtcClientSignal;
        expect(offerEnvelope.machineId).toBe('m1');

        rtcSignalHandler?.({
            machineId: 'm1',
            peerId: offerEnvelope.peerId,
            signal: { type: 'answer', sdp: 'v=0\r\nanswer' },
        });
        await wait(10);
        pc.channel!.emitOpen();
        await wait(10);

        expect(emitWithAck).not.toHaveBeenCalled();
        expect(routes).toEqual([['direct', 'webrtc']]);

        const dc = pc.channel!;
        expect(dc.sent.map((raw) => JSON.parse(raw))[0]).toEqual({
            type: 'subscribe',
            targetKey: 'display:primary',
            target: { kind: 'display' },
            quality: 'hd',
        });
        dc.emitMessage({ type: 'subscribed', targetKey: 'display:primary', ok: true });
        expect(onSubscribed).toHaveBeenCalledTimes(1);

        // Updating quality sends a subscribe update on the existing DataChannel.
        stop.updateQuality('native');
        await wait();
        expect(JSON.parse(dc.sent[dc.sent.length - 1])).toEqual({
            type: 'subscribe',
            targetKey: 'display:primary',
            target: { kind: 'display' },
            quality: 'native',
        });

        const ok = await sendComputerInput('m1', 'display:primary', {
            kind: 'hotkey',
            keys: ['CmdOrCtrl', 'C'],
        });
        expect(ok).toBe(true);
        expect(
            JSON.parse(dc.sent[dc.sent.length - 1]),
        ).toEqual({
            type: 'input',
            targetKey: 'display:primary',
            payload: 'cipher-rtc-input',
        });
        expect(send).not.toHaveBeenCalledWith(COMPUTER_INPUT_EVENT, expect.anything());

        stop();
        expect(WEBRTC_RELAY_GRACE_MS).toBe(450);
    });

    it('serializes concurrent input encryption and falls back to relay input when no direct transport exists', async () => {
        let resolveDown!: (cipher: string) => void;
        encryptMachinePayload
            .mockImplementationOnce(
                () =>
                    new Promise<string>((resolve) => {
                        resolveDown = resolve;
                    }),
            )
            .mockResolvedValueOnce('cipher-up');

        const pDown = sendComputerInput('m1', 'display:primary', {
            kind: 'mouse',
            event: 'down',
            x: 0.5,
            y: 0.5,
        });
        const pUp = sendComputerInput('m1', 'display:primary', {
            kind: 'mouse',
            event: 'up',
            x: 0.5,
            y: 0.5,
        });

        await Promise.resolve();
        expect(send).not.toHaveBeenCalled();
        resolveDown('cipher-down');
        const results = await Promise.all([pDown, pUp]);
        expect(results).toEqual([true, true]);
        expect(send.mock.calls).toEqual([
            [
                COMPUTER_INPUT_EVENT,
                { machineId: 'm1', targetKey: 'display:primary', payload: 'cipher-down' },
            ],
            [
                COMPUTER_INPUT_EVENT,
                { machineId: 'm1', targetKey: 'display:primary', payload: 'cipher-up' },
            ],
        ]);
    });
});
