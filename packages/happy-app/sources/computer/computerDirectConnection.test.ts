import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    buildAuthenticatedDirectUrl,
    connectDirectComputerSocket,
    DIRECT_CONNECT_COOLDOWN_MS,
    DIRECT_CONNECT_TIMEOUT_MS,
    filterReachableDirectUrls,
    getActiveDirectComputerSocket,
    getMachineDirectStreamEndpoint,
    hasReachableDirectStreamCandidate,
    resetDirectComputerConnectionsForTests,
    updateMachineDirectStreamEndpoint,
    type DirectWebSocketLike,
} from './computerDirectConnection';

class MockWebSocket implements DirectWebSocketLike {
    static instances: MockWebSocket[] = [];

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
        this.readyState = 3;
    }

    emitOpen(): void {
        this.readyState = 1;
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
    resetDirectComputerConnectionsForTests();
});

afterEach(() => {
    resetDirectComputerConnectionsForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('filterReachableDirectUrls', () => {
    const sampleUrls = [
        'ws://127.0.0.1:54321/computer',
        'ws://localhost:54321/computer',
        'ws://[::1]:54321/computer',
        'ws://192.168.1.42:54321/computer',
        'wss://lan.example.local:5443/computer',
        'http://192.168.1.42:54321/computer',
        'not a valid url',
        'ws://127.0.0.1:54321/computer',
    ];

    it('keeps LAN ws:// candidates in Tauri desktop even on https pages', () => {
        expect(filterReachableDirectUrls(sampleUrls, 'https:', true)).toEqual([
            'ws://127.0.0.1:54321/computer',
            'ws://localhost:54321/computer',
            'ws://[::1]:54321/computer',
            'ws://192.168.1.42:54321/computer',
            'wss://lan.example.local:5443/computer',
        ]);
    });

    it('filters non-loopback plaintext ws:// on https browser pages', () => {
        expect(filterReachableDirectUrls(sampleUrls, 'https:', false)).toEqual([
            'ws://127.0.0.1:54321/computer',
            'ws://localhost:54321/computer',
            'ws://[::1]:54321/computer',
            'wss://lan.example.local:5443/computer',
        ]);
    });

    it('keeps all ws candidates on http pages and detects Tauri runtime', () => {
        expect(filterReachableDirectUrls(sampleUrls, 'http:', false)).toEqual([
            'ws://127.0.0.1:54321/computer',
            'ws://localhost:54321/computer',
            'ws://[::1]:54321/computer',
            'ws://192.168.1.42:54321/computer',
            'wss://lan.example.local:5443/computer',
        ]);
        vi.stubGlobal('window', {
            __TAURI_INTERNALS__: {},
            location: { protocol: 'https:' },
        });
        expect(filterReachableDirectUrls(['ws://192.168.1.10:54321/computer'])).toEqual([
            'ws://192.168.1.10:54321/computer',
        ]);
    });

    it('appends authenticated token preserving existing query', () => {
        expect(buildAuthenticatedDirectUrl('ws://127.0.0.1:54321/computer', 'a+b/c=1')).toBe(
            'ws://127.0.0.1:54321/computer?token=a%2Bb%2Fc%3D1',
        );
        expect(buildAuthenticatedDirectUrl('ws://127.0.0.1:54321/computer?v=1', 'tok')).toBe(
            'ws://127.0.0.1:54321/computer?v=1&token=tok',
        );
    });
});

describe('connectDirectComputerSocket & DirectComputerSocket', () => {
    it('races all reachable candidates, picks the first open socket, closes losers, and reuses it', async () => {
        updateMachineDirectStreamEndpoint('m1', {
            urls: ['ws://127.0.0.1:54321/computer', 'ws://192.168.1.10:54321/computer'],
            token: 'secret token',
            version: 1,
        });

        const connectPromise = connectDirectComputerSocket('m1', {
            pageProtocol: 'http:',
            isTauri: false,
            WebSocketImpl: MockWebSocket,
        });

        expect(MockWebSocket.instances).toHaveLength(2);
        expect(MockWebSocket.instances[0].url).toBe(
            'ws://127.0.0.1:54321/computer?token=secret%20token',
        );
        expect(MockWebSocket.instances[1].url).toBe(
            'ws://192.168.1.10:54321/computer?token=secret%20token',
        );

        MockWebSocket.instances[1].emitOpen();
        const socket = await connectPromise;
        expect(socket).not.toBeNull();
        expect(socket?.url).toBe('ws://192.168.1.10:54321/computer');
        expect(socket?.routeKind).toBe('ws');
        expect(MockWebSocket.instances[0].closed).toBe(true);
        expect(MockWebSocket.instances[1].closed).toBe(false);
        expect(getActiveDirectComputerSocket('m1')).toBe(socket);

        const reused = await connectDirectComputerSocket('m1', {
            pageProtocol: 'http:',
            isTauri: false,
            WebSocketImpl: MockWebSocket,
        });
        expect(reused).toBe(socket);
        expect(MockWebSocket.instances).toHaveLength(2);
    });

    it('multiplexes targets, forwards subscribe options, frames, input, ping/pong, and unsubscribe', async () => {
        updateMachineDirectStreamEndpoint('m1', {
            urls: ['ws://127.0.0.1:54321/computer'],
            token: 'tok-1',
            version: 1,
        });

        const connectPromise = connectDirectComputerSocket('m1', {
            pageProtocol: 'http:',
            WebSocketImpl: MockWebSocket,
        });
        MockWebSocket.instances[0].emitOpen();
        const socket = (await connectPromise)!;
        const ws = MockWebSocket.instances[0];

        const displayFrames: string[] = [];
        const windowFrames: string[] = [];
        const onSubscribed = vi.fn();
        const offDisplay = socket.subscribeTarget('display:primary', {
            onFrame: (frame) => displayFrames.push(frame.payload),
            onSubscribed,
            target: { kind: 'display' },
            quality: 'hd',
        });
        const offWindow = socket.subscribeTarget('window:Safari:id=w1', {
            onFrame: (frame) => windowFrames.push(frame.payload),
        });

        expect(ws.sent.map((raw) => JSON.parse(raw))).toEqual([
            {
                type: 'subscribe',
                targetKey: 'display:primary',
                target: { kind: 'display' },
                quality: 'hd',
            },
            { type: 'subscribe', targetKey: 'window:Safari:id=w1' },
        ]);

        ws.emitMessage({
            type: 'subscribed',
            targetKey: 'display:primary',
            ok: true,
            quality: 'hd',
        });
        expect(onSubscribed).toHaveBeenCalledWith({
            type: 'subscribed',
            targetKey: 'display:primary',
            ok: true,
            quality: 'hd',
            error: undefined,
        });

        ws.emitMessage({
            type: 'frame',
            frame: {
                machineId: 'm1',
                targetKey: 'window:Safari:id=w1',
                seq: 1,
                codec: 'jpeg',
                payload: 'enc-window',
            },
        });
        ws.emitMessage({
            type: 'frame',
            frame: {
                machineId: 'm1',
                targetKey: 'display:primary',
                seq: 2,
                codec: 'h264',
                keyFrame: true,
                payload: 'enc-display',
            },
        });
        expect(windowFrames).toEqual(['enc-window']);
        expect(displayFrames).toEqual(['enc-display']);

        expect(socket.sendInput('display:primary', 'cipher-input')).toBe(true);
        expect(JSON.parse(ws.sent[ws.sent.length - 1])).toEqual({
            type: 'input',
            targetKey: 'display:primary',
            payload: 'cipher-input',
        });

        expect(socket.sendPing(123)).toBe(true);
        expect(JSON.parse(ws.sent[ws.sent.length - 1])).toEqual({ type: 'ping', ts: 123 });
        ws.emitMessage({ type: 'pong', ts: 123 });

        offDisplay();
        expect(JSON.parse(ws.sent[ws.sent.length - 1])).toEqual({
            type: 'unsubscribe',
            targetKey: 'display:primary',
        });
        offWindow();
        expect(JSON.parse(ws.sent[ws.sent.length - 1])).toEqual({
            type: 'unsubscribe',
            targetKey: 'window:Safari:id=w1',
        });
    });

    it('applies cooldown after timeout and resets when endpoint changes', async () => {
        updateMachineDirectStreamEndpoint('m1', {
            urls: ['ws://192.168.1.99:54321/computer'],
            token: 'tok-timeout',
            version: 1,
        });

        const first = connectDirectComputerSocket('m1', {
            pageProtocol: 'http:',
            WebSocketImpl: MockWebSocket,
        });
        await vi.advanceTimersByTimeAsync(DIRECT_CONNECT_TIMEOUT_MS);
        expect(await first).toBeNull();
        expect(MockWebSocket.instances[0].closed).toBe(true);
        expect(hasReachableDirectStreamCandidate('m1', { pageProtocol: 'http:' })).toBe(false);

        const second = connectDirectComputerSocket('m1', {
            pageProtocol: 'http:',
            WebSocketImpl: MockWebSocket,
        });
        expect(await second).toBeNull();
        expect(MockWebSocket.instances).toHaveLength(1);

        // Endpoint change clears cooldown immediately.
        updateMachineDirectStreamEndpoint('m1', {
            urls: ['ws://192.168.1.99:54321/computer'],
            token: 'tok-new',
            version: 1,
        });
        expect(hasReachableDirectStreamCandidate('m1', { pageProtocol: 'http:' })).toBe(true);
        const third = connectDirectComputerSocket('m1', {
            pageProtocol: 'http:',
            WebSocketImpl: MockWebSocket,
        });
        expect(MockWebSocket.instances).toHaveLength(2);
        MockWebSocket.instances[1].emitOpen();
        expect((await third)?.token).toBe('tok-new');
    });

    it('notifies disconnect listeners and falls back to null when all candidates fail', async () => {
        updateMachineDirectStreamEndpoint('m1', {
            urls: ['ws://127.0.0.1:54321/computer'],
            token: 'tok-fail',
            version: 1,
        });
        const connectPromise = connectDirectComputerSocket('m1', {
            pageProtocol: 'http:',
            WebSocketImpl: MockWebSocket,
        });
        MockWebSocket.instances[0].emitOpen();
        const socket = (await connectPromise)!;
        const onDisconnect = vi.fn();
        socket.onDisconnect(onDisconnect);
        MockWebSocket.instances[0].emitClose();
        expect(socket.isOpen()).toBe(false);
        expect(onDisconnect).toHaveBeenCalledTimes(1);
        expect(getActiveDirectComputerSocket('m1')).toBeNull();

        // Some other endpoint failure path.
        updateMachineDirectStreamEndpoint('m2', {
            urls: ['ws://127.0.0.1:54322/computer'],
            token: 'tok-m2',
            version: 1,
        });
        const failPromise = connectDirectComputerSocket('m2', {
            pageProtocol: 'http:',
            WebSocketImpl: MockWebSocket,
        });
        MockWebSocket.instances[1].emitError();
        expect(await failPromise).toBeNull();
        expect(DIRECT_CONNECT_COOLDOWN_MS).toBe(10_000);
        expect(getMachineDirectStreamEndpoint('m2')?.token).toBe('tok-m2');
    });
});
