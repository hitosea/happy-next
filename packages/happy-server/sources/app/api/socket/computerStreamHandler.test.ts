import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Socket } from 'socket.io';
import {
    COMPUTER_FRAME_EVENT,
    COMPUTER_INPUT_EVENT,
    COMPUTER_RTC_SIGNAL_EVENT,
    COMPUTER_STREAM_DEMAND_EVENT,
    COMPUTER_SUBSCRIBE_EVENT,
    COMPUTER_UNSUBSCRIBE_EVENT,
} from 'happy-wire';

vi.mock('@/utils/log', () => ({ log: vi.fn() }));
vi.mock('@/app/presence/sessionCache', () => ({
    activityCache: { isMachineValid: vi.fn() },
}));

import { computerStreamHandler } from './computerStreamHandler';
import { activityCache } from '@/app/presence/sessionCache';
import type { ClientConnection } from '@/app/events/eventRouter';

type Handlers = Map<string, (...args: any[]) => unknown>;

interface FakeSocket {
    socket: Socket;
    handlers: Handlers;
    emitted: Array<{ event: string; payload: unknown }>;
    connected: boolean;
}

const created: FakeSocket[] = [];
let socketCounter = 0;

function createSocket(prefix: string): FakeSocket {
    const id = `${prefix}-${++socketCounter}`;
    const handlers: Handlers = new Map();
    const emitted: Array<{ event: string; payload: unknown }> = [];
    const fake: FakeSocket = {
        handlers,
        emitted,
        connected: true,
        socket: {
            id,
            get connected() {
                return fake.connected;
            },
            on: (name: string, handler: (...args: any[]) => unknown) => {
                handlers.set(name, handler);
            },
            emit: (event: string, payload: unknown) => {
                emitted.push({ event, payload });
            },
        } as unknown as Socket,
    };
    created.push(fake);
    return fake;
}

function registerClient(userId = 'owner'): FakeSocket {
    const fake = createSocket('client');
    const connection: ClientConnection = { connectionType: 'user-scoped', socket: fake.socket, userId };
    computerStreamHandler(userId, fake.socket, connection);
    return fake;
}

function registerDaemon(machineId: string, userId = 'owner'): FakeSocket {
    const fake = createSocket('daemon');
    const connection: ClientConnection = {
        connectionType: 'machine-scoped',
        socket: fake.socket,
        userId,
        machineId,
    };
    computerStreamHandler(userId, fake.socket, connection);
    return fake;
}

async function subscribe(
    fake: FakeSocket,
    payload: unknown,
    callback: (response: { ok: boolean; error?: string }) => void = vi.fn(),
): Promise<void> {
    await fake.handlers.get(COMPUTER_SUBSCRIBE_EVENT)!(payload, callback);
}

function disconnect(fake: FakeSocket): void {
    fake.connected = false;
    fake.handlers.get('disconnect')?.();
}

afterEach(() => {
    for (const fake of created) {
        if (fake.connected) {
            fake.connected = false;
            fake.handlers.get('disconnect')?.();
        }
    }
    created.length = 0;
    socketCounter = 0;
    vi.mocked(activityCache.isMachineValid).mockReset();
});

const PRIMARY_TARGET = { kind: 'display' } as const;
const WINDOW_TARGET = { kind: 'window', app: 'Spotify' } as const;

describe('computer-subscribe & ownership gating', () => {
    it('rejects a subscriber who does not own the machine without notifying the daemon', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(false);

        const daemon = registerDaemon('m1', 'owner');
        const client = registerClient('outsider');
        const callback = vi.fn();

        await subscribe(client, { machineId: 'm1', targetKey: 'display:primary' }, callback);

        expect(callback).toHaveBeenCalledWith({ ok: false, error: 'Forbidden' });
        expect(daemon.emitted).toEqual([]);
    });

    it('rejects malformed subscribe requests without calling the access check', async () => {
        const client = registerClient();
        const cases: unknown[] = [
            null,
            undefined,
            { machineId: 'm1' },
            { targetKey: 'display:primary' },
            { machineId: '   ', targetKey: 'display:primary' },
            { machineId: 'm1', targetKey: '' },
            { machineId: 123, targetKey: 'display:primary' },
            { machineId: 'm1', targetKey: 'display:primary', quality: 'ultra' },
            { machineId: 'm1', targetKey: 'bogus:key' },
            { machineId: 'm1', targetKey: 'display:' },
            { machineId: 'm1', targetKey: 'window:' },
            { machineId: 'm1', targetKey: 'display:primary', target: { kind: 'window' } },
            {
                machineId: 'm1',
                targetKey: 'display:primary',
                target: { kind: 'display', displayId: '2' },
            },
            {
                machineId: 'm1',
                targetKey: 'window:Spotify:active',
                target: { kind: 'window', app: 'Chrome' },
            },
        ];

        for (const payload of cases) {
            const callback = vi.fn();
            await subscribe(client, payload, callback);
            expect(callback).toHaveBeenCalledWith({ ok: false, error: 'Invalid parameters' });
        }

        expect(activityCache.isMachineValid).not.toHaveBeenCalled();
    });

    it('returns Internal error if ownership validation throws', async () => {
        vi.mocked(activityCache.isMachineValid).mockRejectedValue(new Error('db down'));

        const client = registerClient();
        const callback = vi.fn();
        await subscribe(client, { machineId: 'm1', targetKey: 'display:primary' }, callback);

        expect(callback).toHaveBeenCalledWith({ ok: false, error: 'Internal error' });
    });

    it('does not leak subscriber or emit demand if socket disconnects mid-auth', async () => {
        let resolveAuth!: (allowed: boolean) => void;
        vi.mocked(activityCache.isMachineValid).mockImplementation(
            () =>
                new Promise<boolean>((resolve) => {
                    resolveAuth = resolve;
                }),
        );

        const daemon = registerDaemon('m-race');
        const client = registerClient();
        const callback = vi.fn();

        const pending = subscribe(client, { machineId: 'm-race', targetKey: 'display:primary' }, callback);
        disconnect(client);
        resolveAuth(true);
        await pending;

        expect(callback).toHaveBeenCalledWith({ ok: false, error: 'Disconnected' });
        expect(daemon.emitted).toEqual([]);
    });

    it('accepts an owner, derives the target from targetKey, and relays frames with server-trusted machineId', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const daemon = registerDaemon('m1');
        const client = registerClient();
        const callback = vi.fn();
        await subscribe(
            client,
            {
                machineId: 'm1',
                targetKey: 'window:com.spotify.client:active',
                quality: 'hd',
            },
            callback,
        );
        expect(callback).toHaveBeenCalledWith({ ok: true });

        expect(daemon.emitted).toEqual([
            {
                event: COMPUTER_STREAM_DEMAND_EVENT,
                payload: {
                    target: { kind: 'window', app: 'com.spotify.client' },
                    quality: 'hd',
                    viewerCount: 1,
                    targetKey: 'window:com.spotify.client:active',
                    requestKeyFrame: true,
                },
            },
        ]);

        daemon.handlers.get(COMPUTER_FRAME_EVENT)!({
            targetKey: 'window:com.spotify.client:active',
            seq: 42,
            codec: 'h264',
            keyFrame: true,
            config: true,
            payload: 'ciphertext-frame',
        });

        expect(client.emitted).toEqual([
            {
                event: COMPUTER_FRAME_EVENT,
                payload: {
                    machineId: 'm1',
                    targetKey: 'window:com.spotify.client:active',
                    seq: 42,
                    codec: 'h264',
                    keyFrame: true,
                    config: true,
                    payload: 'ciphertext-frame',
                },
            },
        ]);
    });

    it('supports explicit target metadata and defaults missing quality to smooth', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const daemon = registerDaemon('m-explicit');
        const client = registerClient();

        await subscribe(client, {
            machineId: 'm-explicit',
            targetKey: 'window:Spotify:id=W9',
            target: { kind: 'window', app: 'Spotify', windowId: 'W9' },
        });

        expect(daemon.emitted).toEqual([
            {
                event: COMPUTER_STREAM_DEMAND_EVENT,
                payload: {
                    target: { kind: 'window', app: 'Spotify', windowId: 'W9' },
                    quality: 'smooth',
                    viewerCount: 1,
                    targetKey: 'window:Spotify:id=W9',
                    requestKeyFrame: true,
                },
            },
        ]);
    });

    it('rejects target metadata inconsistent with targetKey without mutating the live group', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const daemon = registerDaemon('m-target-mismatch');
        const client = registerClient();

        const firstAck = vi.fn();
        await subscribe(
            client,
            {
                machineId: 'm-target-mismatch',
                targetKey: 'window:Spotify:active',
                target: { kind: 'window', app: 'Spotify' },
                quality: 'hd',
            },
            firstAck,
        );
        expect(firstAck).toHaveBeenCalledWith({ ok: true });
        expect(daemon.emitted).toHaveLength(1);

        const mismatchAck = vi.fn();
        await subscribe(
            client,
            {
                machineId: 'm-target-mismatch',
                targetKey: 'window:Spotify:active',
                target: { kind: 'window', app: 'Chrome' },
                quality: 'native',
            },
            mismatchAck,
        );
        expect(mismatchAck).toHaveBeenCalledWith({ ok: false, error: 'Invalid parameters' });
        expect(daemon.emitted).toHaveLength(1);

        const matchingAck = vi.fn();
        await subscribe(
            client,
            {
                machineId: 'm-target-mismatch',
                targetKey: 'window:Spotify:active',
                target: { kind: 'window', app: 'Spotify' },
                quality: 'standard',
            },
            matchingAck,
        );
        expect(matchingAck).toHaveBeenCalledWith({ ok: true });
        expect(daemon.emitted[1]).toEqual({
            event: COMPUTER_STREAM_DEMAND_EVENT,
            payload: {
                target: WINDOW_TARGET,
                quality: 'standard',
                viewerCount: 1,
                targetKey: 'window:Spotify:active',
                requestKeyFrame: true,
            },
        });
    });

    it('cancels a pending subscribe when unsubscribe arrives during ownership validation', async () => {
        let resolveAuth!: (allowed: boolean) => void;
        vi.mocked(activityCache.isMachineValid).mockImplementation(
            () =>
                new Promise<boolean>((resolve) => {
                    resolveAuth = resolve;
                }),
        );

        const daemon = registerDaemon('m-pending-unsub');
        const client = registerClient();
        const callback = vi.fn();

        const pending = subscribe(
            client,
            { machineId: 'm-pending-unsub', targetKey: 'display:primary' },
            callback,
        );
        clientUnsubscribe(client, 'm-pending-unsub', 'display:primary');
        resolveAuth(true);
        await pending;

        expect(callback).toHaveBeenCalledWith({ ok: false, error: 'Cancelled' });
        expect(daemon.emitted).toEqual([]);

        // The cancelled attempt must not leak a subscriber entry or subscription slot.
        daemon.handlers.get(COMPUTER_FRAME_EVENT)!({
            targetKey: 'display:primary',
            seq: 1,
            codec: 'h264',
            payload: 'should-not-arrive',
        });
        expect(client.emitted).toEqual([]);

        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);
        const retryAck = vi.fn();
        await subscribe(
            client,
            { machineId: 'm-pending-unsub', targetKey: 'display:primary' },
            retryAck,
        );
        expect(retryAck).toHaveBeenCalledWith({ ok: true });
        expect(daemon.emitted).toEqual([
            {
                event: COMPUTER_STREAM_DEMAND_EVENT,
                payload: {
                    target: PRIMARY_TARGET,
                    quality: 'smooth',
                    viewerCount: 1,
                    targetKey: 'display:primary',
                    requestKeyFrame: true,
                },
            },
        ]);
    });

    it('cancels an older in-flight subscribe when a newer subscribe supersedes it', async () => {
        const resolvers: Array<(allowed: boolean) => void> = [];
        vi.mocked(activityCache.isMachineValid).mockImplementation(
            () =>
                new Promise<boolean>((resolve) => {
                    resolvers.push(resolve);
                }),
        );

        const daemon = registerDaemon('m-pending-supersede');
        const client = registerClient();
        const firstAck = vi.fn();
        const secondAck = vi.fn();

        const first = subscribe(
            client,
            { machineId: 'm-pending-supersede', targetKey: 'display:primary', quality: 'smooth' },
            firstAck,
        );
        const second = subscribe(
            client,
            { machineId: 'm-pending-supersede', targetKey: 'display:primary', quality: 'hd' },
            secondAck,
        );

        // Resolve the newer request first, then the stale one.
        resolvers[1]!(true);
        await second;
        resolvers[0]!(true);
        await first;

        expect(firstAck).toHaveBeenCalledWith({ ok: false, error: 'Cancelled' });
        expect(secondAck).toHaveBeenCalledWith({ ok: true });
        expect(daemon.emitted).toEqual([
            {
                event: COMPUTER_STREAM_DEMAND_EVENT,
                payload: {
                    target: PRIMARY_TARGET,
                    quality: 'hd',
                    viewerCount: 1,
                    targetKey: 'display:primary',
                    requestKeyFrame: true,
                },
            },
        ]);
    });

    it('caps each socket at 8 distinct targetKey subscriptions', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const daemon = registerDaemon('m-limit');
        const client = registerClient();

        for (let i = 1; i <= 8; i++) {
            const ack = vi.fn();
            await subscribe(client, { machineId: 'm-limit', targetKey: `display:${i}` }, ack);
            expect(ack).toHaveBeenCalledWith({ ok: true });
        }
        expect(daemon.emitted).toHaveLength(8);

        // A 9th distinct targetKey is rejected without notifying the daemon.
        const overLimitAck = vi.fn();
        await subscribe(client, { machineId: 'm-limit', targetKey: 'display:9' }, overLimitAck);
        expect(overLimitAck).toHaveBeenCalledWith({ ok: false, error: 'Too many subscriptions' });
        expect(daemon.emitted).toHaveLength(8);

        // Re-subscribing an existing targetKey does not consume an extra slot.
        const existingAck = vi.fn();
        await subscribe(
            client,
            { machineId: 'm-limit', targetKey: 'display:1', quality: 'hd' },
            existingAck,
        );
        expect(existingAck).toHaveBeenCalledWith({ ok: true });
        expect(daemon.emitted).toHaveLength(9);

        // Unsubscribing frees a slot for a new targetKey.
        clientUnsubscribe(client, 'm-limit', 'display:1');
        const replacementAck = vi.fn();
        await subscribe(client, { machineId: 'm-limit', targetKey: 'display:9' }, replacementAck);
        expect(replacementAck).toHaveBeenCalledWith({ ok: true });
    });

    it('handles targetKeys containing colons and special characters', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const daemon = registerDaemon('m-colon');
        const client = registerClient();
        const targetKey = 'window:com.example.app:id=W-1:2';

        await subscribe(client, { machineId: 'm-colon', targetKey });
        daemon.handlers.get(COMPUTER_FRAME_EVENT)!({
            targetKey,
            seq: 0,
            codec: 'jpeg',
            payload: 'enc-jpeg',
        });
        disconnect(client);

        expect(client.emitted).toEqual([
            {
                event: COMPUTER_FRAME_EVENT,
                payload: {
                    machineId: 'm-colon',
                    targetKey,
                    seq: 0,
                    codec: 'jpeg',
                    payload: 'enc-jpeg',
                },
            },
        ]);
        expect(daemon.emitted).toEqual([
            {
                event: COMPUTER_STREAM_DEMAND_EVENT,
                payload: {
                    target: { kind: 'window', app: 'com.example.app', windowId: 'W-1:2' },
                    quality: 'smooth',
                    viewerCount: 1,
                    targetKey,
                    requestKeyFrame: true,
                },
            },
            {
                event: COMPUTER_STREAM_DEMAND_EVENT,
                payload: {
                    target: { kind: 'window', app: 'com.example.app', windowId: 'W-1:2' },
                    quality: 'smooth',
                    viewerCount: 0,
                    targetKey,
                },
            },
        ]);
    });
});

describe('computer-stream-demand notifications & quality aggregation', () => {
    it('tracks 0 -> 1 -> 2 -> 1 -> 0 across subscribe, unsubscribe, and disconnect', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const daemon = registerDaemon('m-demand');
        const client1 = registerClient();
        const client2 = registerClient();

        // 0 -> 1
        await subscribe(client1, { machineId: 'm-demand', targetKey: 'display:primary', quality: 'hd' });
        // 1 -> 2 (must request keyFrame for late joiner)
        await subscribe(client2, { machineId: 'm-demand', targetKey: 'display:primary', quality: 'native' });
        // 2 -> 1 via explicit unsubscribe
        client1.handlers.get(COMPUTER_UNSUBSCRIBE_EVENT)!({
            machineId: 'm-demand',
            targetKey: 'display:primary',
        });
        // 1 -> 0 via disconnect
        disconnect(client2);

        expect(daemon.emitted).toEqual([
            {
                event: COMPUTER_STREAM_DEMAND_EVENT,
                payload: {
                    target: PRIMARY_TARGET,
                    quality: 'hd',
                    viewerCount: 1,
                    targetKey: 'display:primary',
                    requestKeyFrame: true,
                },
            },
            {
                event: COMPUTER_STREAM_DEMAND_EVENT,
                payload: {
                    target: PRIMARY_TARGET,
                    quality: 'native',
                    viewerCount: 2,
                    targetKey: 'display:primary',
                    requestKeyFrame: true,
                },
            },
            {
                event: COMPUTER_STREAM_DEMAND_EVENT,
                payload: {
                    target: PRIMARY_TARGET,
                    quality: 'native',
                    viewerCount: 1,
                    targetKey: 'display:primary',
                },
            },
            {
                event: COMPUTER_STREAM_DEMAND_EVENT,
                payload: {
                    target: PRIMARY_TARGET,
                    quality: 'smooth',
                    viewerCount: 0,
                    targetKey: 'display:primary',
                },
            },
        ]);
    });

    it('aggregates the highest requested quality and downgrades when the demanding viewer leaves', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const daemon = registerDaemon('m-quality');
        const low = registerClient();
        const high = registerClient();
        const mid = registerClient();

        await subscribe(low, { machineId: 'm-quality', targetKey: 'window:Spotify:active', quality: 'standard' });
        await subscribe(high, { machineId: 'm-quality', targetKey: 'window:Spotify:active', quality: 'native' });
        await subscribe(mid, { machineId: 'm-quality', targetKey: 'window:Spotify:active', quality: 'hd60' });
        daemon.emitted.length = 0;

        // native leaves -> hd60 is now the best remaining demand
        disconnect(high);
        expect(daemon.emitted).toEqual([
            {
                event: COMPUTER_STREAM_DEMAND_EVENT,
                payload: {
                    target: WINDOW_TARGET,
                    quality: 'hd60',
                    viewerCount: 2,
                    targetKey: 'window:Spotify:active',
                },
            },
        ]);

        daemon.emitted.length = 0;
        // hd60 leaves -> standard remains
        clientUnsubscribe(mid, 'm-quality', 'window:Spotify:active');
        expect(daemon.emitted).toEqual([
            {
                event: COMPUTER_STREAM_DEMAND_EVENT,
                payload: {
                    target: WINDOW_TARGET,
                    quality: 'standard',
                    viewerCount: 1,
                    targetKey: 'window:Spotify:active',
                },
            },
        ]);
    });

    it('does not double-count duplicate subscriptions from the same socket and updates its quality', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const daemon = registerDaemon('m-dup');
        const client = registerClient();

        await subscribe(client, { machineId: 'm-dup', targetKey: 'display:primary', quality: 'smooth' });
        await subscribe(client, { machineId: 'm-dup', targetKey: 'display:primary', quality: 'hd' });
        clientUnsubscribe(client, 'm-dup', 'display:primary');
        // Second unsubscribe should be a no-op
        clientUnsubscribe(client, 'm-dup', 'display:primary');

        expect(daemon.emitted).toEqual([
            {
                event: COMPUTER_STREAM_DEMAND_EVENT,
                payload: {
                    target: PRIMARY_TARGET,
                    quality: 'smooth',
                    viewerCount: 1,
                    targetKey: 'display:primary',
                    requestKeyFrame: true,
                },
            },
            {
                event: COMPUTER_STREAM_DEMAND_EVENT,
                payload: {
                    target: PRIMARY_TARGET,
                    quality: 'hd',
                    viewerCount: 1,
                    targetKey: 'display:primary',
                    requestKeyFrame: true,
                },
            },
            {
                event: COMPUTER_STREAM_DEMAND_EVENT,
                payload: {
                    target: PRIMARY_TARGET,
                    quality: 'smooth',
                    viewerCount: 0,
                    targetKey: 'display:primary',
                },
            },
        ]);
    });

    it('ignores unsubscribe from a socket that never subscribed or malformed unsubscribe payloads', () => {
        const daemon = registerDaemon('m-unsub-noop');
        const stranger = registerClient('owner');
        const sendUnsubscribe = stranger.handlers.get(COMPUTER_UNSUBSCRIBE_EVENT)!;

        sendUnsubscribe({ machineId: 'm-unsub-noop', targetKey: 'display:primary' });
        sendUnsubscribe({ machineId: '', targetKey: 'display:primary' });
        sendUnsubscribe({ machineId: 'm-unsub-noop', targetKey: '' });
        sendUnsubscribe(null);
        sendUnsubscribe(undefined);

        expect(daemon.emitted).toEqual([]);
    });

    it('notifies a daemon immediately on connect when subscribers are already waiting', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const client1 = registerClient();
        const client2 = registerClient();
        await subscribe(client1, { machineId: 'm-reconnect', targetKey: 'display:primary', quality: 'hd' });
        await subscribe(client2, { machineId: 'm-reconnect', targetKey: 'display:primary', quality: 'native' });

        const daemon = registerDaemon('m-reconnect');

        expect(daemon.emitted).toEqual([
            {
                event: COMPUTER_STREAM_DEMAND_EVENT,
                payload: {
                    target: PRIMARY_TARGET,
                    quality: 'native',
                    viewerCount: 2,
                    targetKey: 'display:primary',
                    requestKeyFrame: true,
                },
            },
        ]);
    });

    it('cleans up multiple subscriptions on client disconnect and notifies each daemon', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const daemonA = registerDaemon('m-a');
        const daemonB = registerDaemon('m-b');
        const client = registerClient();

        await subscribe(client, { machineId: 'm-a', targetKey: 'display:primary', quality: 'hd' });
        await subscribe(client, { machineId: 'm-a', targetKey: 'window:Spotify:active', quality: 'standard' });
        await subscribe(client, { machineId: 'm-b', targetKey: 'display:2', quality: 'native' });

        daemonA.emitted.length = 0;
        daemonB.emitted.length = 0;

        disconnect(client);

        expect(daemonA.emitted).toEqual([
            {
                event: COMPUTER_STREAM_DEMAND_EVENT,
                payload: {
                    target: PRIMARY_TARGET,
                    quality: 'smooth',
                    viewerCount: 0,
                    targetKey: 'display:primary',
                },
            },
            {
                event: COMPUTER_STREAM_DEMAND_EVENT,
                payload: {
                    target: WINDOW_TARGET,
                    quality: 'smooth',
                    viewerCount: 0,
                    targetKey: 'window:Spotify:active',
                },
            },
        ]);
        expect(daemonB.emitted).toEqual([
            {
                event: COMPUTER_STREAM_DEMAND_EVENT,
                payload: {
                    target: { kind: 'display', displayId: '2' },
                    quality: 'smooth',
                    viewerCount: 0,
                    targetKey: 'display:2',
                },
            },
        ]);
    });
});

function clientUnsubscribe(fake: FakeSocket, machineId: string, targetKey: string): void {
    fake.handlers.get(COMPUTER_UNSUBSCRIBE_EVENT)!({ machineId, targetKey });
}

describe('computer-frame relay', () => {
    it('ignores frames emitted by non-machine-scoped sockets', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const client = registerClient();
        await subscribe(client, { machineId: 'm2', targetKey: 'display:primary' });

        client.handlers.get(COMPUTER_FRAME_EVENT)!({
            machineId: 'm2',
            targetKey: 'display:primary',
            seq: 1,
            codec: 'h264',
            payload: 'forged',
        });

        expect(client.emitted).toEqual([]);
    });

    it('stamps server-trusted machineId and ignores forged machineId in payload', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const clientM3 = registerClient();
        const clientM4 = registerClient();
        await subscribe(clientM3, { machineId: 'm3', targetKey: 'display:primary' });
        await subscribe(clientM4, { machineId: 'm4', targetKey: 'display:primary' });

        const daemonM4 = registerDaemon('m4');
        daemonM4.handlers.get(COMPUTER_FRAME_EVENT)!({
            machineId: 'm3',
            targetKey: 'display:primary',
            seq: 5,
            codec: 'jpeg',
            payload: 'from-m4',
        });

        expect(clientM3.emitted).toEqual([]);
        expect(clientM4.emitted).toEqual([
            {
                event: COMPUTER_FRAME_EVENT,
                payload: {
                    machineId: 'm4',
                    targetKey: 'display:primary',
                    seq: 5,
                    codec: 'jpeg',
                    payload: 'from-m4',
                },
            },
        ]);
    });

    it('prevents a machine-scoped socket from another account from injecting frames', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const ownerClient = registerClient('owner');
        await subscribe(ownerClient, { machineId: 'm-shared-id', targetKey: 'display:primary' });

        const attackerDaemon = registerDaemon('m-shared-id', 'attacker');
        attackerDaemon.handlers.get(COMPUTER_FRAME_EVENT)!({
            targetKey: 'display:primary',
            seq: 1,
            codec: 'h264',
            payload: 'spoofed',
        });

        expect(ownerClient.emitted).toEqual([]);
    });

    it('only relays frames to subscribers of the exact targetKey', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const primaryClient = registerClient();
        const windowClient = registerClient();
        await subscribe(primaryClient, { machineId: 'm-target', targetKey: 'display:primary' });
        await subscribe(windowClient, { machineId: 'm-target', targetKey: 'window:Spotify:active' });

        const daemon = registerDaemon('m-target');
        daemon.handlers.get(COMPUTER_FRAME_EVENT)!({
            targetKey: 'window:Spotify:active',
            seq: 1,
            codec: 'h264',
            payload: 'window-frame',
        });

        expect(primaryClient.emitted).toEqual([]);
        expect(windowClient.emitted).toHaveLength(1);
        expect(windowClient.emitted[0]!.event).toBe(COMPUTER_FRAME_EVENT);
    });

    it('drops frames for unwatched targets without throwing', () => {
        const daemon = registerDaemon('m5');

        expect(() =>
            daemon.handlers.get(COMPUTER_FRAME_EVENT)!({
                targetKey: 'display:unwatched',
                seq: 1,
                codec: 'h264',
                payload: 'x',
            }),
        ).not.toThrow();
    });

    it('rejects malformed frames', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const client = registerClient();
        await subscribe(client, { machineId: 'm6', targetKey: 'display:primary' });
        const daemon = registerDaemon('m6');
        const emitFrame = daemon.handlers.get(COMPUTER_FRAME_EVENT)!;

        emitFrame(null);
        emitFrame(undefined);
        emitFrame({ targetKey: '', seq: 1, codec: 'h264', payload: 'x' });
        emitFrame({ targetKey: 'display:primary', seq: '1', codec: 'h264', payload: 'x' });
        emitFrame({ targetKey: 'display:primary', seq: -1, codec: 'h264', payload: 'x' });
        emitFrame({ targetKey: 'display:primary', seq: 1.5, codec: 'h264', payload: 'x' });
        emitFrame({ targetKey: 'display:primary', seq: Number.NaN, codec: 'h264', payload: 'x' });
        emitFrame({ targetKey: 'display:primary', seq: 1, codec: 'vp9', payload: 'x' });
        emitFrame({ targetKey: 'display:primary', seq: 1, codec: 'h264', payload: '' });
        emitFrame({ targetKey: 'display:primary', seq: 1, codec: 'h264', payload: 1234 });
        emitFrame({ targetKey: 'display:primary', seq: 1, codec: 'h264', keyFrame: 'yes', payload: 'x' });
        emitFrame({ targetKey: 'display:primary', seq: 1, codec: 'h264', config: 1, payload: 'x' });

        expect(client.emitted).toEqual([]);
    });

    it('carries opaque encrypted payload untouched without inspecting it', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const client = registerClient();
        await subscribe(client, { machineId: 'm7', targetKey: 'display:primary' });
        const daemon = registerDaemon('m7');

        const opaque = 'not-json-=-binary-ish-\x00\x1b[31m';
        daemon.handlers.get(COMPUTER_FRAME_EVENT)!({
            targetKey: 'display:primary',
            seq: 3,
            codec: 'h264',
            payload: opaque,
        });

        expect((client.emitted[0]!.payload as { payload: string }).payload).toBe(opaque);
    });

    it('skips subscriber sockets that are no longer connected', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const live = registerClient();
        const dead = registerClient();
        await subscribe(live, { machineId: 'm10', targetKey: 'display:primary' });
        await subscribe(dead, { machineId: 'm10', targetKey: 'display:primary' });

        dead.connected = false;

        const daemon = registerDaemon('m10');
        daemon.handlers.get(COMPUTER_FRAME_EVENT)!({
            targetKey: 'display:primary',
            seq: 1,
            codec: 'jpeg',
            payload: 'frame-data',
        });

        expect(live.emitted).toHaveLength(1);
        expect(dead.emitted).toEqual([]);
    });
});

describe('computer-input fast relay', () => {
    it('forwards validated input from an authorized client to the machine daemon', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const daemon = registerDaemon('m-in');
        const client = registerClient();
        const opaqueInput = 'encrypted-pointer-event-\x00';

        await client.handlers.get(COMPUTER_INPUT_EVENT)!({
            machineId: 'm-in',
            targetKey: 'window:Spotify:active',
            payload: opaqueInput,
        });

        expect(activityCache.isMachineValid).toHaveBeenCalledWith('m-in', 'owner');
        expect(daemon.emitted).toEqual([
            {
                event: COMPUTER_INPUT_EVENT,
                payload: {
                    targetKey: 'window:Spotify:active',
                    payload: opaqueInput,
                },
            },
        ]);
    });

    it('blocks input from a user who does not own the machine', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(false);

        const daemon = registerDaemon('m-in-auth', 'owner');
        const outsider = registerClient('outsider');

        await outsider.handlers.get(COMPUTER_INPUT_EVENT)!({
            machineId: 'm-in-auth',
            targetKey: 'display:primary',
            payload: 'ciphertext',
        });

        expect(daemon.emitted).toEqual([]);
    });

    it('rejects malformed input payloads without calling the access check', async () => {
        const daemon = registerDaemon('m-in-bad');
        const client = registerClient();
        const sendInput = client.handlers.get(COMPUTER_INPUT_EVENT)!;

        await sendInput(null);
        await sendInput(undefined);
        await sendInput({ machineId: '', targetKey: 'display:primary', payload: 'x' });
        await sendInput({ machineId: 'm-in-bad', targetKey: '   ', payload: 'x' });
        await sendInput({ machineId: 'm-in-bad', targetKey: 'display:primary', payload: '' });
        await sendInput({ machineId: 'm-in-bad', targetKey: 'display:primary', payload: 42 });

        expect(activityCache.isMachineValid).not.toHaveBeenCalled();
        expect(daemon.emitted).toEqual([]);
    });

    it('drops input silently when the daemon is offline or disconnected', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const daemon = registerDaemon('m-offline');
        const client = registerClient();

        disconnect(daemon);

        await expect(
            client.handlers.get(COMPUTER_INPUT_EVENT)!({
                machineId: 'm-offline',
                targetKey: 'display:primary',
                payload: 'ciphertext',
            }),
        ).resolves.toBeUndefined();

        expect(daemon.emitted).toEqual([]);
    });

    it('keeps routing to the replacement daemon when an old daemon disconnects later', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const oldDaemon = registerDaemon('m-swap');
        const newDaemon = registerDaemon('m-swap');
        const client = registerClient();

        // Old socket finally disconnects after the replacement is already live.
        disconnect(oldDaemon);

        await client.handlers.get(COMPUTER_INPUT_EVENT)!({
            machineId: 'm-swap',
            targetKey: 'display:primary',
            payload: 'tap-ciphertext',
        });

        expect(oldDaemon.emitted).toEqual([]);
        expect(newDaemon.emitted).toEqual([
            {
                event: COMPUTER_INPUT_EVENT,
                payload: {
                    targetKey: 'display:primary',
                    payload: 'tap-ciphertext',
                },
            },
        ]);
    });
});

async function sendRtcSignal(
    fake: FakeSocket,
    payload: unknown,
    callback?: (response: { ok: boolean; error?: string }) => void,
): Promise<void> {
    await fake.handlers.get(COMPUTER_RTC_SIGNAL_EVENT)!(payload, callback);
}

describe('computer-rtc-signal WebRTC signaling relay', () => {
    it('relays client offer -> daemon and daemon answer -> client with server-trusted machineId', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const daemon = registerDaemon('m-rtc-1');
        const client = registerClient();
        const offerAck = vi.fn();

        await sendRtcSignal(
            client,
            {
                machineId: 'm-rtc-1',
                peerId: 'peer-1',
                targetKey: 'display:primary',
                signal: { type: 'offer', sdp: 'v=0\r\noffer-sdp', token: 'ephemeral-tok' },
            },
            offerAck,
        );

        expect(activityCache.isMachineValid).toHaveBeenCalledWith('m-rtc-1', 'owner');
        expect(offerAck).toHaveBeenCalledWith({ ok: true });
        expect(daemon.emitted).toEqual([
            {
                event: COMPUTER_RTC_SIGNAL_EVENT,
                payload: {
                    peerId: 'peer-1',
                    targetKey: 'display:primary',
                    signal: { type: 'offer', sdp: 'v=0\r\noffer-sdp', token: 'ephemeral-tok' },
                },
            },
        ]);

        // Daemon answers (including a forged machineId that must be ignored in favor of connection.machineId).
        await sendRtcSignal(daemon, {
            machineId: 'forged-machine',
            peerId: 'peer-1',
            targetKey: 'display:primary',
            signal: { type: 'answer', sdp: 'v=0\r\nanswer-sdp' },
        });

        expect(client.emitted).toEqual([
            {
                event: COMPUTER_RTC_SIGNAL_EVENT,
                payload: {
                    machineId: 'm-rtc-1',
                    peerId: 'peer-1',
                    targetKey: 'display:primary',
                    signal: { type: 'answer', sdp: 'v=0\r\nanswer-sdp' },
                },
            },
        ]);
    });

    it('relays bidirectional ICE candidates between client and daemon', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const daemon = registerDaemon('m-rtc-ice');
        const client = registerClient();
        const ackOffer = vi.fn();
        const ackIce = vi.fn();

        await sendRtcSignal(
            client,
            {
                machineId: 'm-rtc-ice',
                peerId: 'peer-ice',
                signal: { type: 'offer', sdp: 'offer-sdp' },
            },
            ackOffer,
        );
        daemon.emitted.length = 0;

        await sendRtcSignal(
            client,
            {
                machineId: 'm-rtc-ice',
                peerId: 'peer-ice',
                signal: {
                    type: 'ice',
                    candidate: 'candidate:1 1 UDP 2122252543 192.168.1.5 54321 typ host',
                    sdpMid: '0',
                    sdpMLineIndex: 0,
                },
            },
            ackIce,
        );

        expect(ackIce).toHaveBeenCalledWith({ ok: true });
        expect(daemon.emitted).toEqual([
            {
                event: COMPUTER_RTC_SIGNAL_EVENT,
                payload: {
                    peerId: 'peer-ice',
                    signal: {
                        type: 'ice',
                        candidate: 'candidate:1 1 UDP 2122252543 192.168.1.5 54321 typ host',
                        sdpMid: '0',
                        sdpMLineIndex: 0,
                    },
                },
            },
        ]);

        await sendRtcSignal(daemon, {
            peerId: 'peer-ice',
            signal: {
                type: 'ice',
                candidate: 'candidate:2 1 UDP 2122252543 192.168.1.10 60000 typ host',
                sdpMid: '0',
                sdpMLineIndex: 0,
            },
        });

        expect(client.emitted).toEqual([
            {
                event: COMPUTER_RTC_SIGNAL_EVENT,
                payload: {
                    machineId: 'm-rtc-ice',
                    peerId: 'peer-ice',
                    signal: {
                        type: 'ice',
                        candidate: 'candidate:2 1 UDP 2122252543 192.168.1.10 60000 typ host',
                        sdpMid: '0',
                        sdpMLineIndex: 0,
                    },
                },
            },
        ]);
    });

    it('rejects cross-account client signaling and isolates daemon signaling by account', async () => {
        vi.mocked(activityCache.isMachineValid).mockImplementation(async (_machineId, uid) => uid === 'owner');

        const ownerDaemon = registerDaemon('m-shared', 'owner');
        const ownerClient = registerClient('owner');
        const outsiderClient = registerClient('outsider');
        const attackerDaemon = registerDaemon('m-shared', 'attacker');

        // Outsider client is rejected by ownership check.
        const outsiderAck = vi.fn();
        await sendRtcSignal(
            outsiderClient,
            {
                machineId: 'm-shared',
                peerId: 'peer-x',
                signal: { type: 'offer', sdp: 'steal-sdp' },
            },
            outsiderAck,
        );
        expect(outsiderAck).toHaveBeenCalledWith({ ok: false, error: 'Forbidden' });
        expect(ownerDaemon.emitted).toEqual([]);

        // Owner establishes peer-x; attacker daemon with the same machineId cannot inject answer/ice/close.
        const ownerAck = vi.fn();
        await sendRtcSignal(
            ownerClient,
            {
                machineId: 'm-shared',
                peerId: 'peer-x',
                signal: { type: 'offer', sdp: 'owner-offer' },
            },
            ownerAck,
        );
        expect(ownerAck).toHaveBeenCalledWith({ ok: true });

        await sendRtcSignal(attackerDaemon, {
            peerId: 'peer-x',
            signal: { type: 'answer', sdp: 'spoofed-answer' },
        });
        await sendRtcSignal(attackerDaemon, {
            peerId: 'peer-x',
            signal: { type: 'close', reason: 'spoofed-close' },
        });

        expect(ownerClient.emitted).toEqual([]);

        // Legitimate owner daemon can still deliver its answer.
        await sendRtcSignal(ownerDaemon, {
            peerId: 'peer-x',
            signal: { type: 'answer', sdp: 'legit-answer' },
        });
        expect(ownerClient.emitted).toEqual([
            {
                event: COMPUTER_RTC_SIGNAL_EVENT,
                payload: {
                    machineId: 'm-shared',
                    peerId: 'peer-x',
                    signal: { type: 'answer', sdp: 'legit-answer' },
                },
            },
        ]);
    });

    it('rejects offer with Machine offline and echoes close signal when daemon is offline', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const client = registerClient();
        const offerAck = vi.fn();

        await sendRtcSignal(
            client,
            {
                machineId: 'm-offline-rtc',
                peerId: 'peer-off',
                signal: { type: 'offer', sdp: 'offer-sdp' },
            },
            offerAck,
        );

        expect(offerAck).toHaveBeenCalledWith({ ok: false, error: 'Machine offline' });
        expect(client.emitted).toEqual([
            {
                event: COMPUTER_RTC_SIGNAL_EVENT,
                payload: {
                    machineId: 'm-offline-rtc',
                    peerId: 'peer-off',
                    signal: { type: 'close', reason: 'Machine offline' },
                },
            },
        ]);

        // Non-offer signal (ice) while offline returns Machine offline without echoing close.
        client.emitted.length = 0;
        const iceAck = vi.fn();
        await sendRtcSignal(
            client,
            {
                machineId: 'm-offline-rtc',
                peerId: 'peer-off',
                signal: { type: 'ice', candidate: 'cand' },
            },
            iceAck,
        );
        expect(iceAck).toHaveBeenCalledWith({ ok: false, error: 'Machine offline' });
        expect(client.emitted).toEqual([]);

        // Because the failed offer was not registered, a later daemon connect + client disconnect sends nothing.
        const daemon = registerDaemon('m-offline-rtc');
        disconnect(client);
        expect(daemon.emitted).toEqual([]);
    });

    it('prevents cross-socket peerId hijacking while allowing same-socket renegotiation', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const daemon = registerDaemon('m-hijack');
        const client1 = registerClient();
        const client2 = registerClient();

        const c1Ack = vi.fn();
        await sendRtcSignal(
            client1,
            {
                machineId: 'm-hijack',
                peerId: 'peer-1',
                signal: { type: 'offer', sdp: 'c1-offer' },
            },
            c1Ack,
        );
        expect(c1Ack).toHaveBeenCalledWith({ ok: true });
        daemon.emitted.length = 0;

        // Client 2 cannot hijack peer-1 via offer, ice, or close.
        for (const signal of [
            { type: 'offer', sdp: 'c2-offer' },
            { type: 'ice', candidate: 'c2-cand' },
            { type: 'close', reason: 'hijack-close' },
        ]) {
            const c2Ack = vi.fn();
            await sendRtcSignal(
                client2,
                { machineId: 'm-hijack', peerId: 'peer-1', signal },
                c2Ack,
            );
            expect(c2Ack).toHaveBeenCalledWith({ ok: false, error: 'Peer ID conflict' });
        }
        expect(daemon.emitted).toEqual([]);

        // Same socket (client1) can re-offer with the same peerId (e.g. ICE restart).
        const reOfferAck = vi.fn();
        await sendRtcSignal(
            client1,
            {
                machineId: 'm-hijack',
                peerId: 'peer-1',
                signal: { type: 'offer', sdp: 'c1-reoffer' },
            },
            reOfferAck,
        );
        expect(reOfferAck).toHaveBeenCalledWith({ ok: true });
        expect(daemon.emitted).toEqual([
            {
                event: COMPUTER_RTC_SIGNAL_EVENT,
                payload: {
                    peerId: 'peer-1',
                    signal: { type: 'offer', sdp: 'c1-reoffer' },
                },
            },
        ]);

        // Daemon answer still routes to client1 and never to client2.
        await sendRtcSignal(daemon, {
            peerId: 'peer-1',
            signal: { type: 'answer', sdp: 'daemon-answer' },
        });
        expect(client1.emitted).toHaveLength(1);
        expect(client2.emitted).toEqual([]);
    });

    it('cleans up peer mapping on explicit client close and daemon close', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const daemon = registerDaemon('m-close');
        const client1 = registerClient();
        const client2 = registerClient();

        // 1. Client-initiated close
        await sendRtcSignal(client1, {
            machineId: 'm-close',
            peerId: 'peer-a',
            signal: { type: 'offer', sdp: 'offer-a' },
        });
        daemon.emitted.length = 0;

        const closeAck = vi.fn();
        await sendRtcSignal(
            client1,
            {
                machineId: 'm-close',
                peerId: 'peer-a',
                signal: { type: 'close', reason: 'done' },
            },
            closeAck,
        );
        expect(closeAck).toHaveBeenCalledWith({ ok: true });
        expect(daemon.emitted).toEqual([
            {
                event: COMPUTER_RTC_SIGNAL_EVENT,
                payload: { peerId: 'peer-a', signal: { type: 'close', reason: 'done' } },
            },
        ]);

        // Subsequent daemon message for peer-a is dropped and client2 can reuse peer-a.
        await sendRtcSignal(daemon, {
            peerId: 'peer-a',
            signal: { type: 'ice', candidate: 'late-cand' },
        });
        expect(client1.emitted).toEqual([]);

        const c2ReuseAck = vi.fn();
        await sendRtcSignal(
            client2,
            {
                machineId: 'm-close',
                peerId: 'peer-a',
                signal: { type: 'offer', sdp: 'offer-a-2' },
            },
            c2ReuseAck,
        );
        expect(c2ReuseAck).toHaveBeenCalledWith({ ok: true });

        // 2. Daemon-initiated close
        await sendRtcSignal(daemon, {
            peerId: 'peer-a',
            signal: { type: 'close', reason: 'daemon-closed' },
        });
        expect(client2.emitted).toEqual([
            {
                event: COMPUTER_RTC_SIGNAL_EVENT,
                payload: {
                    machineId: 'm-close',
                    peerId: 'peer-a',
                    signal: { type: 'close', reason: 'daemon-closed' },
                },
            },
        ]);

        // After daemon close, disconnecting client2 should not emit a duplicate Client disconnected close.
        daemon.emitted.length = 0;
        disconnect(client2);
        expect(daemon.emitted).toEqual([]);
    });

    it('cleans up all owned peers and notifies daemons on client disconnect', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const daemonA = registerDaemon('m-disc-a');
        const daemonB = registerDaemon('m-disc-b');
        const client = registerClient();

        await sendRtcSignal(client, {
            machineId: 'm-disc-a',
            peerId: 'p1',
            signal: { type: 'offer', sdp: 's1' },
        });
        await sendRtcSignal(client, {
            machineId: 'm-disc-a',
            peerId: 'p2',
            signal: { type: 'offer', sdp: 's2' },
        });
        await sendRtcSignal(client, {
            machineId: 'm-disc-b',
            peerId: 'p3',
            signal: { type: 'offer', sdp: 's3' },
        });

        daemonA.emitted.length = 0;
        daemonB.emitted.length = 0;

        disconnect(client);

        expect(daemonA.emitted).toEqual([
            {
                event: COMPUTER_RTC_SIGNAL_EVENT,
                payload: { peerId: 'p1', signal: { type: 'close', reason: 'Client disconnected' } },
            },
            {
                event: COMPUTER_RTC_SIGNAL_EVENT,
                payload: { peerId: 'p2', signal: { type: 'close', reason: 'Client disconnected' } },
            },
        ]);
        expect(daemonB.emitted).toEqual([
            {
                event: COMPUTER_RTC_SIGNAL_EVENT,
                payload: { peerId: 'p3', signal: { type: 'close', reason: 'Client disconnected' } },
            },
        ]);

        // Another client can immediately reuse the freed peerIds without conflict.
        const nextClient = registerClient();
        const reuseAck = vi.fn();
        await sendRtcSignal(
            nextClient,
            {
                machineId: 'm-disc-a',
                peerId: 'p1',
                signal: { type: 'offer', sdp: 's-reused' },
            },
            reuseAck,
        );
        expect(reuseAck).toHaveBeenCalledWith({ ok: true });
    });

    it('notifies all active clients and cleans up rtcPeers on daemon disconnect', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const daemon = registerDaemon('m-daemon-disc');
        const client1 = registerClient();
        const client2 = registerClient();

        await sendRtcSignal(client1, {
            machineId: 'm-daemon-disc',
            peerId: 'p1',
            signal: { type: 'offer', sdp: 's1' },
        });
        await sendRtcSignal(client2, {
            machineId: 'm-daemon-disc',
            peerId: 'p2',
            signal: { type: 'offer', sdp: 's2' },
        });

        disconnect(daemon);

        expect(client1.emitted).toEqual([
            {
                event: COMPUTER_RTC_SIGNAL_EVENT,
                payload: {
                    machineId: 'm-daemon-disc',
                    peerId: 'p1',
                    signal: { type: 'close', reason: 'Daemon disconnected' },
                },
            },
        ]);
        expect(client2.emitted).toEqual([
            {
                event: COMPUTER_RTC_SIGNAL_EVENT,
                payload: {
                    machineId: 'm-daemon-disc',
                    peerId: 'p2',
                    signal: { type: 'close', reason: 'Daemon disconnected' },
                },
            },
        ]);

        // When a new daemon connects and client1 later disconnects, no stale close is emitted.
        const newDaemon = registerDaemon('m-daemon-disc');
        disconnect(client1);
        expect(newDaemon.emitted).toEqual([]);
    });

    it('does not tear down active peers when an already-replaced old daemon disconnects', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const oldDaemon = registerDaemon('m-rtc-swap');
        const newDaemon = registerDaemon('m-rtc-swap');
        const client = registerClient();

        await sendRtcSignal(client, {
            machineId: 'm-rtc-swap',
            peerId: 'p-live',
            signal: { type: 'offer', sdp: 'offer-live' },
        });

        // Old daemon finishes disconnecting after replacement is already active.
        disconnect(oldDaemon);
        expect(client.emitted).toEqual([]);

        // Replacement daemon can still send answer to the live peer.
        await sendRtcSignal(newDaemon, {
            peerId: 'p-live',
            signal: { type: 'answer', sdp: 'answer-live' },
        });
        expect(client.emitted).toEqual([
            {
                event: COMPUTER_RTC_SIGNAL_EVENT,
                payload: {
                    machineId: 'm-rtc-swap',
                    peerId: 'p-live',
                    signal: { type: 'answer', sdp: 'answer-live' },
                },
            },
        ]);
    });

    it('enforces signal direction, validates schemas, handles auth errors, and handles mid-auth disconnect', async () => {
        const daemon = registerDaemon('m-val');
        const client = registerClient();

        // Malformed client payloads & disallowed client->daemon signal type ('answer').
        const badClientPayloads: unknown[] = [
            null,
            undefined,
            { machineId: '', peerId: 'p1', signal: { type: 'offer', sdp: 'x' } },
            { machineId: 'm-val', peerId: '', signal: { type: 'offer', sdp: 'x' } },
            { machineId: 'm-val', peerId: 'a'.repeat(129), signal: { type: 'offer', sdp: 'x' } },
            { machineId: 'm-val', peerId: 'p1', signal: { type: 'offer', sdp: '' } },
            { machineId: 'm-val', peerId: 'p1', signal: { type: 'answer', sdp: 'not-allowed' } },
            { machineId: 'm-val', peerId: 'p1', targetKey: '', signal: { type: 'offer', sdp: 'x' } },
        ];
        for (const payload of badClientPayloads) {
            const ack = vi.fn();
            await sendRtcSignal(client, payload, ack);
            expect(ack).toHaveBeenCalledWith({ ok: false, error: 'Invalid parameters' });
        }
        expect(activityCache.isMachineValid).not.toHaveBeenCalled();

        // Ownership validation failure on a valid payload.
        vi.mocked(activityCache.isMachineValid).mockResolvedValueOnce(false);
        const forbiddenAck = vi.fn();
        await sendRtcSignal(
            client,
            {
                machineId: 'm-val',
                peerId: 'p1',
                signal: { type: 'offer', sdp: 'x' },
            },
            forbiddenAck,
        );
        expect(forbiddenAck).toHaveBeenCalledWith({ ok: false, error: 'Forbidden' });

        // Ownership validation throwing returns Internal error.
        vi.mocked(activityCache.isMachineValid).mockRejectedValueOnce(new Error('db down'));
        const errorAck = vi.fn();
        await sendRtcSignal(
            client,
            {
                machineId: 'm-val',
                peerId: 'p1',
                signal: { type: 'offer', sdp: 'x' },
            },
            errorAck,
        );
        expect(errorAck).toHaveBeenCalledWith({ ok: false, error: 'Internal error' });

        // Register valid peer, then test disallowed/malformed daemon signals.
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);
        await sendRtcSignal(client, {
            machineId: 'm-val',
            peerId: 'p1',
            signal: { type: 'offer', sdp: 'ok-sdp' },
        });
        await sendRtcSignal(daemon, null);
        await sendRtcSignal(daemon, { peerId: 'p1', signal: { type: 'offer', sdp: 'not-allowed' } });
        await sendRtcSignal(daemon, { peerId: '', signal: { type: 'answer', sdp: 'x' } });
        expect(client.emitted).toEqual([]);

        // Mid-auth disconnect race does not register peer or forward to daemon.
        let resolveAuth!: (allowed: boolean) => void;
        vi.mocked(activityCache.isMachineValid).mockImplementation(
            () =>
                new Promise<boolean>((resolve) => {
                    resolveAuth = resolve;
                }),
        );
        const racingClient = registerClient();
        const raceAck = vi.fn();
        daemon.emitted.length = 0;

        const pending = sendRtcSignal(
            racingClient,
            {
                machineId: 'm-val',
                peerId: 'p-race',
                signal: { type: 'offer', sdp: 'race-sdp' },
            },
            raceAck,
        );
        disconnect(racingClient);
        resolveAuth(true);
        await pending;

        expect(raceAck).toHaveBeenCalledWith({ ok: false, error: 'Disconnected' });
        expect(daemon.emitted).toEqual([]);
    });
});
