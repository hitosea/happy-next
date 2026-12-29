import { describe, expect, it, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';

// Build a fake socket.io client object before the mock factory runs.
let fakeSocket: any;

vi.mock('socket.io-client', () => ({
    io: () => fakeSocket,
}));

// `apiSocket.ts` only uses `Encryption` as a TypeScript type annotation,
// but the import is still executed at runtime. Stub it so the real
// encryption module (and its transitive deps) does not need to load.
vi.mock('./encryption/encryption', () => ({}));

// `TokenStorage` is imported at module load. Stub to avoid pulling in
// real auth/storage modules.
vi.mock('@/auth/tokenStorage', () => ({
    TokenStorage: {},
}));

import { ApiSocket } from './apiSocket';

function makeFakeSocket() {
    const emitter = new EventEmitter();
    const fake: any = emitter;
    fake.recovered = false;
    fake.connected = false;
    fake.connect = vi.fn();
    fake.disconnect = vi.fn(() => {
        fake.connected = false;
    });
    fake.timeout = vi.fn(() => ({
        emitWithAck: vi.fn(async () => ({})),
    }));
    fake.onAny = vi.fn();
    return fake;
}

describe('ApiSocket reconnected detection', () => {
    beforeEach(() => {
        fakeSocket = makeFakeSocket();
    });

    it('first connect does NOT fire reconnectedListeners but does fire statusListeners with "connected"', () => {
        const sock = new ApiSocket();
        const onReconnected = vi.fn();
        const statusCalls: string[] = [];
        sock.onReconnected(onReconnected);
        sock.onStatusChange((s) => statusCalls.push(s));

        sock.initialize({ endpoint: 'https://x', token: 't' }, {} as any);

        // Simulate the socket.io 'connect' event for the first time.
        fakeSocket.recovered = false;
        fakeSocket.emit('connect');

        expect(onReconnected).not.toHaveBeenCalled();
        expect(statusCalls).toContain('connected');
    });

    it('second connect (after disconnect) with !recovered fires reconnectedListeners', () => {
        const sock = new ApiSocket();
        const onReconnected = vi.fn();
        sock.onReconnected(onReconnected);

        sock.initialize({ endpoint: 'https://x', token: 't' }, {} as any);

        fakeSocket.recovered = false;
        fakeSocket.emit('connect'); // first — must not fire
        expect(onReconnected).not.toHaveBeenCalled();

        fakeSocket.emit('disconnect', 'transport close');
        fakeSocket.recovered = false;
        fakeSocket.emit('connect'); // real reconnect — must fire

        expect(onReconnected).toHaveBeenCalledTimes(1);
    });

    it('reconnect with recovered=true does NOT fire reconnectedListeners', () => {
        const sock = new ApiSocket();
        const onReconnected = vi.fn();
        sock.onReconnected(onReconnected);

        sock.initialize({ endpoint: 'https://x', token: 't' }, {} as any);
        fakeSocket.emit('connect'); // first

        fakeSocket.emit('disconnect', 'transport close');
        fakeSocket.recovered = true;
        fakeSocket.emit('connect'); // recovered reconnect — silent

        expect(onReconnected).not.toHaveBeenCalled();
    });
});

describe('ApiSocket foreground connection probe', () => {
    beforeEach(() => {
        fakeSocket = makeFakeSocket();
    });

    it('keeps a healthy socket untouched when ping ack succeeds', async () => {
        const emitWithAck = vi.fn(async () => ({}));
        fakeSocket.connected = true;
        fakeSocket.timeout = vi.fn(() => ({ emitWithAck }));

        const sock = new ApiSocket();
        sock.initialize({ endpoint: 'https://x', token: 't' }, {} as any);

        const ok = await sock.verifyConnectionOnForeground(1000);

        expect(ok).toBe(true);
        expect(fakeSocket.timeout).toHaveBeenCalledWith(1000);
        expect(emitWithAck).toHaveBeenCalledWith('ping');
        expect(fakeSocket.disconnect).not.toHaveBeenCalled();
        expect(fakeSocket.connect).not.toHaveBeenCalled();
    });

    it('forces disconnect and reconnect when ping ack times out on a half-open socket', async () => {
        const emitWithAck = vi.fn(async () => {
            throw new Error('operation has timed out');
        });
        fakeSocket.connected = true;
        fakeSocket.timeout = vi.fn(() => ({ emitWithAck }));

        const sock = new ApiSocket();
        sock.initialize({ endpoint: 'https://x', token: 't' }, {} as any);

        const ok = await sock.verifyConnectionOnForeground(500);

        expect(ok).toBe(false);
        expect(fakeSocket.disconnect).toHaveBeenCalledTimes(1);
        expect(fakeSocket.connect).toHaveBeenCalledTimes(1);
    });

    it('immediately calls connect when socket is already disconnected', async () => {
        fakeSocket.connected = false;

        const sock = new ApiSocket();
        sock.initialize({ endpoint: 'https://x', token: 't' }, {} as any);

        const ok = await sock.verifyConnectionOnForeground(500);

        expect(ok).toBe(false);
        expect(fakeSocket.timeout).not.toHaveBeenCalled();
        expect(fakeSocket.connect).toHaveBeenCalledTimes(1);
    });

    it('deduplicates concurrent foreground probes', async () => {
        let resolveAck!: (val: unknown) => void;
        const emitWithAck = vi.fn(() => new Promise((resolve) => { resolveAck = resolve; }));
        fakeSocket.connected = true;
        fakeSocket.timeout = vi.fn(() => ({ emitWithAck }));

        const sock = new ApiSocket();
        sock.initialize({ endpoint: 'https://x', token: 't' }, {} as any);

        const p1 = sock.verifyConnectionOnForeground(1000);
        const p2 = sock.verifyConnectionOnForeground(1000);
        resolveAck({});
        const [r1, r2] = await Promise.all([p1, p2]);

        expect(r1).toBe(true);
        expect(r2).toBe(true);
        expect(emitWithAck).toHaveBeenCalledTimes(1);
    });
});
