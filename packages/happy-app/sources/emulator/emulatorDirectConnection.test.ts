import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    buildAuthenticatedDirectUrl,
    connectDirectEmulatorSocket,
    DIRECT_CONNECT_COOLDOWN_MS,
    DIRECT_CONNECT_TIMEOUT_MS,
    filterReachableDirectUrls,
    getActiveDirectEmulatorSocket,
    getMachineDirectStreamEndpoint,
    hasReachableDirectStreamCandidate,
    resetDirectEmulatorConnectionsForTests,
    updateMachineDirectStreamEndpoint,
    type DirectWebSocketLike,
} from './emulatorDirectConnection';

class MockWebSocket implements DirectWebSocketLike {
    static instances: MockWebSocket[] = [];

    readonly url: string;
    readyState = 0; // CONNECTING
    onopen: ((event?: unknown) => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: ((event?: unknown) => void) | null = null;
    onclose: ((event?: unknown) => void) | null = null;
    sent: string[] = [];
    closed = false;

    constructor(url: string) {
        this.url = url;
        MockWebSocket.instances.push(this);
    }

    send(data: string): void {
        if (this.readyState !== 1) {
            throw new Error('Socket not open');
        }
        this.sent.push(data);
    }

    close(): void {
        this.closed = true;
        this.readyState = 3; // CLOSED
    }

    emitOpen(): void {
        this.readyState = 1; // OPEN
        this.onopen?.({});
    }

    emitMessage(payload: unknown): void {
        this.onmessage?.({ data: typeof payload === 'string' ? payload : JSON.stringify(payload) });
    }

    emitError(): void {
        this.readyState = 3;
        this.onerror?.({});
    }

    emitClose(): void {
        this.readyState = 3;
        this.onclose?.({});
    }
}

beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    resetDirectEmulatorConnectionsForTests();
});

afterEach(() => {
    resetDirectEmulatorConnectionsForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('filterReachableDirectUrls', () => {
    const sampleUrls = [
        'ws://127.0.0.1:54321/emulator',
        'ws://localhost:54321/emulator',
        'ws://[::1]:54321/emulator',
        'ws://192.168.1.42:54321/emulator',
        'wss://lan.example.local:5443/emulator',
        'http://192.168.1.42:54321/emulator',
        'not a valid url',
        'ws://127.0.0.1:54321/emulator', // duplicate
    ];

    it('keeps all ws:// and wss:// candidates in Tauri desktop even on https: protocol', () => {
        expect(filterReachableDirectUrls(sampleUrls, 'https:', true)).toEqual([
            'ws://127.0.0.1:54321/emulator',
            'ws://localhost:54321/emulator',
            'ws://[::1]:54321/emulator',
            'ws://192.168.1.42:54321/emulator',
            'wss://lan.example.local:5443/emulator',
        ]);
    });

    it('keeps all ws:// and wss:// candidates on http: browser pages', () => {
        expect(filterReachableDirectUrls(sampleUrls, 'http:', false)).toEqual([
            'ws://127.0.0.1:54321/emulator',
            'ws://localhost:54321/emulator',
            'ws://[::1]:54321/emulator',
            'ws://192.168.1.42:54321/emulator',
            'wss://lan.example.local:5443/emulator',
        ]);
    });

    it('filters out non-loopback plaintext ws:// on https: regular browser pages', () => {
        expect(filterReachableDirectUrls(sampleUrls, 'https:', false)).toEqual([
            'ws://127.0.0.1:54321/emulator',
            'ws://localhost:54321/emulator',
            'ws://[::1]:54321/emulator',
            'wss://lan.example.local:5443/emulator',
        ]);
    });

    it('detects Tauri runtime from window.__TAURI_INTERNALS__ when explicit args are omitted', () => {
        vi.stubGlobal('window', {
            __TAURI_INTERNALS__: {},
            location: { protocol: 'https:' },
        });
        expect(filterReachableDirectUrls(['ws://192.168.1.10:54321/emulator'])).toEqual([
            'ws://192.168.1.10:54321/emulator',
        ]);
    });
});

describe('buildAuthenticatedDirectUrl', () => {
    it('appends URL-encoded token with ? or &', () => {
        expect(buildAuthenticatedDirectUrl('ws://127.0.0.1:54321/emulator', 'a+b/c=1')).toBe(
            'ws://127.0.0.1:54321/emulator?token=a%2Bb%2Fc%3D1',
        );
        expect(buildAuthenticatedDirectUrl('ws://127.0.0.1:54321/emulator?v=1', 'tok')).toBe(
            'ws://127.0.0.1:54321/emulator?v=1&token=tok',
        );
    });
});

describe('connectDirectEmulatorSocket & DirectEmulatorSocket', () => {
    it('races all candidates concurrently, picks the first open socket, and closes losers', async () => {
        updateMachineDirectStreamEndpoint('m1', {
            urls: ['ws://127.0.0.1:54321/emulator', 'ws://192.168.1.10:54321/emulator'],
            token: 'secret token',
            version: 1,
        });

        const connectPromise = connectDirectEmulatorSocket('m1', {
            pageProtocol: 'http:',
            isTauri: false,
            WebSocketImpl: MockWebSocket,
        });

        expect(MockWebSocket.instances).toHaveLength(2);
        expect(MockWebSocket.instances[0].url).toBe(
            'ws://127.0.0.1:54321/emulator?token=secret%20token',
        );
        expect(MockWebSocket.instances[1].url).toBe(
            'ws://192.168.1.10:54321/emulator?token=secret%20token',
        );

        // Second candidate wins the race.
        MockWebSocket.instances[1].emitOpen();
        const socket = await connectPromise;

        expect(socket).not.toBeNull();
        expect(socket?.url).toBe('ws://192.168.1.10:54321/emulator');
        expect(MockWebSocket.instances[0].closed).toBe(true);
        expect(MockWebSocket.instances[1].closed).toBe(false);
        expect(getActiveDirectEmulatorSocket('m1')).toBe(socket);

        // Reuses the same active socket for subsequent callers.
        const reused = await connectDirectEmulatorSocket('m1', {
            pageProtocol: 'http:',
            isTauri: false,
            WebSocketImpl: MockWebSocket,
        });
        expect(reused).toBe(socket);
        expect(MockWebSocket.instances).toHaveLength(2);
    });

    it('multiplexes multiple devices, routes frames & inputs, and sends unsubscribe cleanly', async () => {
        updateMachineDirectStreamEndpoint('m1', {
            urls: ['ws://127.0.0.1:54321/emulator'],
            token: 'tok-1',
            version: 1,
        });

        const connectPromise = connectDirectEmulatorSocket('m1', {
            pageProtocol: 'http:',
            WebSocketImpl: MockWebSocket,
        });
        MockWebSocket.instances[0].emitOpen();
        const socket = (await connectPromise)!;
        const ws = MockWebSocket.instances[0];

        const framesA: number[] = [];
        const framesB: number[] = [];
        const onSubA = vi.fn();

        const unsubA = socket.subscribeDevice('dev-a', {
            onFrame: (f) => framesA.push(f.seq),
            onSubscribed: onSubA,
        });
        const unsubB = socket.subscribeDevice('dev-b', {
            onFrame: (f) => framesB.push(f.seq),
        });

        expect(ws.sent.map((s) => JSON.parse(s))).toEqual([
            { type: 'subscribe', deviceId: 'dev-a' },
            { type: 'subscribe', deviceId: 'dev-b' },
        ]);

        ws.emitMessage({ type: 'subscribed', deviceId: 'dev-a', ok: true });
        expect(onSubA).toHaveBeenCalledWith({ type: 'subscribed', deviceId: 'dev-a', ok: true, error: undefined });

        ws.emitMessage({
            type: 'frame',
            frame: {
                machineId: 'm1',
                deviceId: 'dev-a',
                seq: 10,
                codec: 'h264',
                payload: 'enc-a',
            },
        });
        ws.emitMessage({
            type: 'frame',
            frame: {
                machineId: 'm1',
                deviceId: 'dev-b',
                seq: 20,
                codec: 'mjpeg',
                payload: 'enc-b',
            },
        });

        expect(framesA).toEqual([10]);
        expect(framesB).toEqual([20]);

        expect(socket.sendInput('dev-a', 'cipher-input')).toBe(true);
        expect(JSON.parse(ws.sent[ws.sent.length - 1])).toEqual({
            type: 'input',
            deviceId: 'dev-a',
            payload: 'cipher-input',
        });

        unsubA();
        expect(JSON.parse(ws.sent[ws.sent.length - 1])).toEqual({
            type: 'unsubscribe',
            deviceId: 'dev-a',
        });

        unsubB();
        expect(JSON.parse(ws.sent[ws.sent.length - 1])).toEqual({
            type: 'unsubscribe',
            deviceId: 'dev-b',
        });
    });

    it('sends heartbeat ping and closes stale socket when pong is missed', async () => {
        updateMachineDirectStreamEndpoint('m1', {
            urls: ['ws://127.0.0.1:54321/emulator'],
            token: 'tok-hb',
            version: 1,
        });

        const connectPromise = connectDirectEmulatorSocket('m1', {
            pageProtocol: 'http:',
            heartbeatIntervalMs: 1_000,
            WebSocketImpl: MockWebSocket,
        });
        MockWebSocket.instances[0].emitOpen();
        const socket = (await connectPromise)!;
        const ws = MockWebSocket.instances[0];
        const onDisconnect = vi.fn();
        socket.onDisconnect(onDisconnect);

        // First interval: sends ping.
        vi.advanceTimersByTime(1_000);
        expect(ws.sent).toHaveLength(1);
        expect(JSON.parse(ws.sent[0]).type).toBe('ping');

        // Reply with pong -> stays alive on next interval.
        ws.emitMessage({ type: 'pong', ts: Date.now() });
        vi.advanceTimersByTime(1_000);
        expect(socket.isOpen()).toBe(true);
        expect(ws.sent).toHaveLength(2);

        // Miss pong -> next interval closes socket and notifies disconnect.
        vi.advanceTimersByTime(1_000);
        expect(socket.isOpen()).toBe(false);
        expect(onDisconnect).toHaveBeenCalledTimes(1);
        expect(getActiveDirectEmulatorSocket('m1')).toBeNull();
    });

    it('times out after 800ms, enters cooldown, and resets cooldown when endpoint updates', async () => {
        updateMachineDirectStreamEndpoint('m1', {
            urls: ['ws://192.168.1.99:54321/emulator'],
            token: 'tok-1',
            version: 1,
        });

        const p1 = connectDirectEmulatorSocket('m1', {
            pageProtocol: 'http:',
            WebSocketImpl: MockWebSocket,
        });

        expect(MockWebSocket.instances).toHaveLength(1);
        vi.advanceTimersByTime(DIRECT_CONNECT_TIMEOUT_MS);

        expect(await p1).toBeNull();
        expect(MockWebSocket.instances[0].closed).toBe(true);
        expect(hasReachableDirectStreamCandidate('m1', { pageProtocol: 'http:' })).toBe(false);

        // Within cooldown: does not spawn another WebSocket.
        const p2 = connectDirectEmulatorSocket('m1', {
            pageProtocol: 'http:',
            WebSocketImpl: MockWebSocket,
        });
        expect(await p2).toBeNull();
        expect(MockWebSocket.instances).toHaveLength(1);

        // Identical endpoint update preserves cooldown.
        updateMachineDirectStreamEndpoint('m1', {
            urls: ['ws://192.168.1.99:54321/emulator'],
            token: 'tok-1',
            version: 1,
        });
        expect(hasReachableDirectStreamCandidate('m1', { pageProtocol: 'http:' })).toBe(false);

        // New endpoint token clears cooldown immediately.
        updateMachineDirectStreamEndpoint('m1', {
            urls: ['ws://192.168.1.99:54321/emulator'],
            token: 'tok-2',
            version: 1,
        });
        expect(getMachineDirectStreamEndpoint('m1')?.token).toBe('tok-2');
        expect(hasReachableDirectStreamCandidate('m1', { pageProtocol: 'http:' })).toBe(true);

        // Also confirm cooldown expires naturally after DIRECT_CONNECT_COOLDOWN_MS.
        const p3 = connectDirectEmulatorSocket('m1', {
            pageProtocol: 'http:',
            WebSocketImpl: MockWebSocket,
        });
        MockWebSocket.instances[1].emitError();
        expect(await p3).toBeNull();
        expect(hasReachableDirectStreamCandidate('m1', { pageProtocol: 'http:' })).toBe(false);

        vi.advanceTimersByTime(DIRECT_CONNECT_COOLDOWN_MS + 1);
        expect(hasReachableDirectStreamCandidate('m1', { pageProtocol: 'http:' })).toBe(true);
    });

    it('preserves webrtc flag in endpoint normalization and accepts empty urls when webrtc is true', () => {
        updateMachineDirectStreamEndpoint('m1', {
            urls: [],
            token: 'tok-only-webrtc',
            version: 1,
            webrtc: true,
        });
        expect(getMachineDirectStreamEndpoint('m1')).toEqual({
            urls: [],
            token: 'tok-only-webrtc',
            version: 1,
            webrtc: true,
        });

        // Empty urls without webrtc=true is treated as invalid/null
        updateMachineDirectStreamEndpoint('m2', {
            urls: [],
            token: 'tok-no-webrtc',
            version: 1,
        });
        expect(getMachineDirectStreamEndpoint('m2')).toBeNull();
    });
});
