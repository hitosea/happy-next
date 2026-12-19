import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Socket } from 'socket.io';
import {
    EMULATOR_FRAME_EVENT,
    EMULATOR_INPUT_EVENT,
    EMULATOR_RTC_SIGNAL_EVENT,
    EMULATOR_STREAM_DEMAND_EVENT,
    EMULATOR_SUBSCRIBE_EVENT,
    EMULATOR_UNSUBSCRIBE_EVENT,
} from 'happy-wire';

vi.mock('@/utils/log', () => ({ log: vi.fn() }));
vi.mock('@/app/presence/sessionCache', () => ({
    activityCache: { isMachineValid: vi.fn() },
}));

import { emulatorStreamHandler } from './emulatorStreamHandler';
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
    emulatorStreamHandler(userId, fake.socket, connection);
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
    emulatorStreamHandler(userId, fake.socket, connection);
    return fake;
}

async function subscribe(
    fake: FakeSocket,
    machineId: string,
    deviceId: string,
    callback: (response: { ok: boolean; error?: string }) => void = vi.fn(),
): Promise<void> {
    await fake.handlers.get(EMULATOR_SUBSCRIBE_EVENT)!({ machineId, deviceId }, callback);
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

describe('emulator-subscribe & ownership gating', () => {
    it('rejects a subscriber who does not own the machine without notifying the daemon', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(false);

        const daemon = registerDaemon('m1', 'owner');
        const client = registerClient('outsider');
        const callback = vi.fn();

        await subscribe(client, 'm1', 'emulator-5554', callback);

        expect(callback).toHaveBeenCalledWith({ ok: false, error: 'Forbidden' });
        expect(daemon.emitted).toEqual([]);
    });

    it('rejects malformed subscribe requests without calling the access check', async () => {
        const client = registerClient();
        const cases: unknown[] = [
            null,
            undefined,
            { machineId: 'm1' },
            { deviceId: 'dev1' },
            { machineId: '   ', deviceId: 'dev1' },
            { machineId: 'm1', deviceId: '' },
            { machineId: 123, deviceId: 'dev1' },
        ];

        for (const payload of cases) {
            const callback = vi.fn();
            await client.handlers.get(EMULATOR_SUBSCRIBE_EVENT)!(payload, callback);
            expect(callback).toHaveBeenCalledWith({ ok: false, error: 'Invalid parameters' });
        }

        expect(activityCache.isMachineValid).not.toHaveBeenCalled();
    });

    it('returns Internal error if ownership validation throws', async () => {
        vi.mocked(activityCache.isMachineValid).mockRejectedValue(new Error('db down'));

        const client = registerClient();
        const callback = vi.fn();
        await subscribe(client, 'm1', 'dev1', callback);

        expect(callback).toHaveBeenCalledWith({ ok: false, error: 'Internal error' });
    });

    it('does not leak subscriber or emit demand if socket disconnects mid-auth', async () => {
        let resolveAuth!: (allowed: boolean) => void;
        vi.mocked(activityCache.isMachineValid).mockImplementation(
            () => new Promise<boolean>((resolve) => {
                resolveAuth = resolve;
            }),
        );

        const daemon = registerDaemon('m-race');
        const client = registerClient();
        const callback = vi.fn();

        const pending = subscribe(client, 'm-race', 'dev1', callback);
        disconnect(client);
        resolveAuth(true);
        await pending;

        expect(callback).toHaveBeenCalledWith({ ok: false, error: 'Disconnected' });
        expect(daemon.emitted).toEqual([]);
    });

    it('cancels a pending subscribe when unsubscribe arrives during ownership validation', async () => {
        let resolveAuth!: (allowed: boolean) => void;
        vi.mocked(activityCache.isMachineValid).mockImplementation(
            () => new Promise<boolean>((resolve) => {
                resolveAuth = resolve;
            }),
        );

        const daemon = registerDaemon('m-pending-unsub');
        const client = registerClient();
        const callback = vi.fn();

        const pending = subscribe(client, 'm-pending-unsub', 'dev-1', callback);
        client.handlers.get(EMULATOR_UNSUBSCRIBE_EVENT)!({
            machineId: 'm-pending-unsub',
            deviceId: 'dev-1',
        });
        resolveAuth(true);
        await pending;

        expect(callback).toHaveBeenCalledWith({ ok: false, error: 'Cancelled' });
        expect(daemon.emitted).toEqual([]);

        // The cancelled attempt must not leak a subscriber entry or subscription slot.
        daemon.handlers.get(EMULATOR_FRAME_EVENT)!({
            deviceId: 'dev-1',
            seq: 1,
            codec: 'h264',
            payload: 'should-not-arrive',
        });
        expect(client.emitted).toEqual([]);

        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);
        const retryAck = vi.fn();
        await subscribe(client, 'm-pending-unsub', 'dev-1', retryAck);
        expect(retryAck).toHaveBeenCalledWith({ ok: true });
        expect(daemon.emitted).toEqual([
            {
                event: EMULATOR_STREAM_DEMAND_EVENT,
                payload: { deviceId: 'dev-1', subscriberCount: 1, requestKeyFrame: true },
            },
        ]);
    });

    it('accepts an owner and relays the daemon frames with server-trusted machineId', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const daemon = registerDaemon('m1');
        const client = registerClient();
        const callback = vi.fn();
        await subscribe(client, 'm1', 'emulator-5554', callback);
        expect(callback).toHaveBeenCalledWith({ ok: true });

        daemon.handlers.get(EMULATOR_FRAME_EVENT)!({
            deviceId: 'emulator-5554',
            seq: 42,
            codec: 'h264',
            keyFrame: true,
            config: true,
            payload: 'ciphertext-frame',
        });

        expect(client.emitted).toEqual([
            {
                event: EMULATOR_FRAME_EVENT,
                payload: {
                    machineId: 'm1',
                    deviceId: 'emulator-5554',
                    seq: 42,
                    codec: 'h264',
                    keyFrame: true,
                    config: true,
                    payload: 'ciphertext-frame',
                },
            },
        ]);
    });

    it('handles deviceIds containing colons (e.g. ADB TCP serials)', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const daemon = registerDaemon('m-tcp');
        const client = registerClient();
        const tcpDevice = '192.168.1.42:5555';

        await subscribe(client, 'm-tcp', tcpDevice);
        daemon.handlers.get(EMULATOR_FRAME_EVENT)!({
            deviceId: tcpDevice,
            seq: 0,
            codec: 'mjpeg',
            payload: 'enc-jpeg',
        });
        disconnect(client);

        expect(client.emitted).toEqual([
            {
                event: EMULATOR_FRAME_EVENT,
                payload: {
                    machineId: 'm-tcp',
                    deviceId: tcpDevice,
                    seq: 0,
                    codec: 'mjpeg',
                    payload: 'enc-jpeg',
                },
            },
        ]);
        expect(daemon.emitted).toEqual([
            {
                event: EMULATOR_STREAM_DEMAND_EVENT,
                payload: { deviceId: tcpDevice, subscriberCount: 1, requestKeyFrame: true },
            },
            {
                event: EMULATOR_STREAM_DEMAND_EVENT,
                payload: { deviceId: tcpDevice, subscriberCount: 0 },
            },
        ]);
    });
});

describe('emulator-stream-demand notifications', () => {
    it('tracks 0 -> 1 -> 2 -> 1 -> 0 across subscribe, unsubscribe, and disconnect', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const daemon = registerDaemon('m-demand');
        const client1 = registerClient();
        const client2 = registerClient();

        // 0 -> 1
        await subscribe(client1, 'm-demand', 'dev-a');
        // 1 -> 2 (must request keyFrame for late joiner)
        await subscribe(client2, 'm-demand', 'dev-a');
        // 2 -> 1 via explicit unsubscribe
        client1.handlers.get(EMULATOR_UNSUBSCRIBE_EVENT)!({ machineId: 'm-demand', deviceId: 'dev-a' });
        // 1 -> 0 via disconnect
        disconnect(client2);

        expect(daemon.emitted).toEqual([
            {
                event: EMULATOR_STREAM_DEMAND_EVENT,
                payload: { deviceId: 'dev-a', subscriberCount: 1, requestKeyFrame: true },
            },
            {
                event: EMULATOR_STREAM_DEMAND_EVENT,
                payload: { deviceId: 'dev-a', subscriberCount: 2, requestKeyFrame: true },
            },
            {
                event: EMULATOR_STREAM_DEMAND_EVENT,
                payload: { deviceId: 'dev-a', subscriberCount: 1 },
            },
            {
                event: EMULATOR_STREAM_DEMAND_EVENT,
                payload: { deviceId: 'dev-a', subscriberCount: 0 },
            },
        ]);
    });

    it('does not double-count duplicate subscriptions from the same socket', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const daemon = registerDaemon('m-dup');
        const client = registerClient();

        await subscribe(client, 'm-dup', 'dev-1');
        await subscribe(client, 'm-dup', 'dev-1');
        client.handlers.get(EMULATOR_UNSUBSCRIBE_EVENT)!({ machineId: 'm-dup', deviceId: 'dev-1' });
        // Second unsubscribe should be a no-op
        client.handlers.get(EMULATOR_UNSUBSCRIBE_EVENT)!({ machineId: 'm-dup', deviceId: 'dev-1' });

        expect(daemon.emitted).toEqual([
            {
                event: EMULATOR_STREAM_DEMAND_EVENT,
                payload: { deviceId: 'dev-1', subscriberCount: 1, requestKeyFrame: true },
            },
            {
                event: EMULATOR_STREAM_DEMAND_EVENT,
                payload: { deviceId: 'dev-1', subscriberCount: 1, requestKeyFrame: true },
            },
            {
                event: EMULATOR_STREAM_DEMAND_EVENT,
                payload: { deviceId: 'dev-1', subscriberCount: 0 },
            },
        ]);
    });

    it('ignores unsubscribe from a socket that never subscribed', () => {
        const daemon = registerDaemon('m-unsub-noop');
        const stranger = registerClient('owner');

        stranger.handlers.get(EMULATOR_UNSUBSCRIBE_EVENT)!({ machineId: 'm-unsub-noop', deviceId: 'dev-1' });
        stranger.handlers.get(EMULATOR_UNSUBSCRIBE_EVENT)!({ machineId: '', deviceId: 'dev-1' });

        expect(daemon.emitted).toEqual([]);
    });

    it('notifies a daemon immediately on connect when subscribers are already waiting', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const client1 = registerClient();
        const client2 = registerClient();
        await subscribe(client1, 'm-reconnect', 'dev-1');
        await subscribe(client2, 'm-reconnect', 'dev-1');

        const daemon = registerDaemon('m-reconnect');

        expect(daemon.emitted).toEqual([
            {
                event: EMULATOR_STREAM_DEMAND_EVENT,
                payload: { deviceId: 'dev-1', subscriberCount: 2, requestKeyFrame: true },
            },
        ]);
    });

    it('cleans up multiple subscriptions on client disconnect and notifies each daemon', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const daemonA = registerDaemon('m-a');
        const daemonB = registerDaemon('m-b');
        const client = registerClient();

        await subscribe(client, 'm-a', 'dev-1');
        await subscribe(client, 'm-a', 'dev-2');
        await subscribe(client, 'm-b', 'dev-3');

        daemonA.emitted.length = 0;
        daemonB.emitted.length = 0;

        disconnect(client);

        expect(daemonA.emitted).toEqual([
            { event: EMULATOR_STREAM_DEMAND_EVENT, payload: { deviceId: 'dev-1', subscriberCount: 0 } },
            { event: EMULATOR_STREAM_DEMAND_EVENT, payload: { deviceId: 'dev-2', subscriberCount: 0 } },
        ]);
        expect(daemonB.emitted).toEqual([
            { event: EMULATOR_STREAM_DEMAND_EVENT, payload: { deviceId: 'dev-3', subscriberCount: 0 } },
        ]);
    });
});

describe('emulator-frame relay', () => {
    it('ignores frames emitted by non-machine-scoped sockets', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const client = registerClient();
        await subscribe(client, 'm2', 'dev2');

        client.handlers.get(EMULATOR_FRAME_EVENT)!({
            machineId: 'm2',
            deviceId: 'dev2',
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
        await subscribe(clientM3, 'm3', 'dev3');
        await subscribe(clientM4, 'm4', 'dev3');

        const daemonM4 = registerDaemon('m4');
        daemonM4.handlers.get(EMULATOR_FRAME_EVENT)!({
            machineId: 'm3',
            deviceId: 'dev3',
            seq: 5,
            codec: 'mjpeg',
            payload: 'from-m4',
        });

        expect(clientM3.emitted).toEqual([]);
        expect(clientM4.emitted).toEqual([
            {
                event: EMULATOR_FRAME_EVENT,
                payload: {
                    machineId: 'm4',
                    deviceId: 'dev3',
                    seq: 5,
                    codec: 'mjpeg',
                    payload: 'from-m4',
                },
            },
        ]);
    });

    it('prevents a machine-scoped socket from another account from injecting frames', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const ownerClient = registerClient('owner');
        await subscribe(ownerClient, 'm-shared-id', 'dev1');

        const attackerDaemon = registerDaemon('m-shared-id', 'attacker');
        attackerDaemon.handlers.get(EMULATOR_FRAME_EVENT)!({
            deviceId: 'dev1',
            seq: 1,
            codec: 'h264',
            payload: 'spoofed',
        });

        expect(ownerClient.emitted).toEqual([]);
    });

    it('drops frames for unwatched devices without throwing', () => {
        const daemon = registerDaemon('m5');

        expect(() =>
            daemon.handlers.get(EMULATOR_FRAME_EVENT)!({
                deviceId: 'unwatched',
                seq: 1,
                codec: 'h264',
                payload: 'x',
            }),
        ).not.toThrow();
    });

    it('rejects malformed frames', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const client = registerClient();
        await subscribe(client, 'm6', 'dev6');
        const daemon = registerDaemon('m6');
        const emitFrame = daemon.handlers.get(EMULATOR_FRAME_EVENT)!;

        emitFrame(null);
        emitFrame({ deviceId: '', seq: 1, codec: 'h264', payload: 'x' });
        emitFrame({ deviceId: 'dev6', seq: '1', codec: 'h264', payload: 'x' });
        emitFrame({ deviceId: 'dev6', seq: -1, codec: 'h264', payload: 'x' });
        emitFrame({ deviceId: 'dev6', seq: 1.5, codec: 'h264', payload: 'x' });
        emitFrame({ deviceId: 'dev6', seq: Number.NaN, codec: 'h264', payload: 'x' });
        emitFrame({ deviceId: 'dev6', seq: 1, codec: 'vp9', payload: 'x' });
        emitFrame({ deviceId: 'dev6', seq: 1, codec: 'h264', payload: '' });
        emitFrame({ deviceId: 'dev6', seq: 1, codec: 'h264', payload: 1234 });
        emitFrame({ deviceId: 'dev6', seq: 1, codec: 'h264', keyFrame: 'yes', payload: 'x' });
        emitFrame({ deviceId: 'dev6', seq: 1, codec: 'h264', config: 1, payload: 'x' });

        expect(client.emitted).toEqual([]);
    });

    it('carries opaque encrypted payload untouched without inspecting it', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const client = registerClient();
        await subscribe(client, 'm7', 'dev7');
        const daemon = registerDaemon('m7');

        const opaque = 'not-json-=-binary-ish-\x00\x1b[31m';
        daemon.handlers.get(EMULATOR_FRAME_EVENT)!({
            deviceId: 'dev7',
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
        await subscribe(live, 'm10', 'dev10');
        await subscribe(dead, 'm10', 'dev10');

        dead.connected = false;

        const daemon = registerDaemon('m10');
        daemon.handlers.get(EMULATOR_FRAME_EVENT)!({
            deviceId: 'dev10',
            seq: 1,
            codec: 'mjpeg',
            payload: 'frame-data',
        });

        expect(live.emitted).toHaveLength(1);
        expect(dead.emitted).toEqual([]);
    });
});

describe('emulator-input fast relay', () => {
    it('forwards validated input from an authorized client to the machine daemon', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const daemon = registerDaemon('m-in');
        const client = registerClient();
        const opaqueInput = 'encrypted-touch-event-\x00';

        await client.handlers.get(EMULATOR_INPUT_EVENT)!({
            machineId: 'm-in',
            deviceId: 'emulator-5554',
            payload: opaqueInput,
        });

        expect(activityCache.isMachineValid).toHaveBeenCalledWith('m-in', 'owner');
        expect(daemon.emitted).toEqual([
            {
                event: EMULATOR_INPUT_EVENT,
                payload: {
                    deviceId: 'emulator-5554',
                    payload: opaqueInput,
                },
            },
        ]);
    });

    it('blocks input from a user who does not own the machine', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(false);

        const daemon = registerDaemon('m-in-auth', 'owner');
        const outsider = registerClient('outsider');

        await outsider.handlers.get(EMULATOR_INPUT_EVENT)!({
            machineId: 'm-in-auth',
            deviceId: 'dev1',
            payload: 'ciphertext',
        });

        expect(daemon.emitted).toEqual([]);
    });

    it('rejects malformed input payloads without calling the access check', async () => {
        const daemon = registerDaemon('m-in-bad');
        const client = registerClient();
        const sendInput = client.handlers.get(EMULATOR_INPUT_EVENT)!;

        await sendInput(null);
        await sendInput({ machineId: '', deviceId: 'dev1', payload: 'x' });
        await sendInput({ machineId: 'm-in-bad', deviceId: '   ', payload: 'x' });
        await sendInput({ machineId: 'm-in-bad', deviceId: 'dev1', payload: '' });
        await sendInput({ machineId: 'm-in-bad', deviceId: 'dev1', payload: 42 });

        expect(activityCache.isMachineValid).not.toHaveBeenCalled();
        expect(daemon.emitted).toEqual([]);
    });

    it('drops input silently when the daemon is offline or disconnected', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const daemon = registerDaemon('m-offline');
        const client = registerClient();

        disconnect(daemon);

        await expect(
            client.handlers.get(EMULATOR_INPUT_EVENT)!({
                machineId: 'm-offline',
                deviceId: 'dev1',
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

        await client.handlers.get(EMULATOR_INPUT_EVENT)!({
            machineId: 'm-swap',
            deviceId: 'dev1',
            payload: 'tap-ciphertext',
        });

        expect(oldDaemon.emitted).toEqual([]);
        expect(newDaemon.emitted).toEqual([
            {
                event: EMULATOR_INPUT_EVENT,
                payload: {
                    deviceId: 'dev1',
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
    await fake.handlers.get(EMULATOR_RTC_SIGNAL_EVENT)!(payload, callback);
}

describe('emulator-rtc-signal WebRTC signaling relay', () => {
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
                signal: { type: 'offer', sdp: 'v=0\r\noffer-sdp', token: 'ephemeral-tok' },
            },
            offerAck,
        );

        expect(activityCache.isMachineValid).toHaveBeenCalledWith('m-rtc-1', 'owner');
        expect(offerAck).toHaveBeenCalledWith({ ok: true });
        expect(daemon.emitted).toEqual([
            {
                event: EMULATOR_RTC_SIGNAL_EVENT,
                payload: {
                    peerId: 'peer-1',
                    signal: { type: 'offer', sdp: 'v=0\r\noffer-sdp', token: 'ephemeral-tok' },
                },
            },
        ]);

        // Daemon answers (including a forged machineId that must be ignored in favor of connection.machineId).
        await sendRtcSignal(daemon, {
            machineId: 'forged-machine',
            peerId: 'peer-1',
            signal: { type: 'answer', sdp: 'v=0\r\nanswer-sdp' },
        });

        expect(client.emitted).toEqual([
            {
                event: EMULATOR_RTC_SIGNAL_EVENT,
                payload: {
                    machineId: 'm-rtc-1',
                    peerId: 'peer-1',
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
                event: EMULATOR_RTC_SIGNAL_EVENT,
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
                event: EMULATOR_RTC_SIGNAL_EVENT,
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
                event: EMULATOR_RTC_SIGNAL_EVENT,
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
                event: EMULATOR_RTC_SIGNAL_EVENT,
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
                event: EMULATOR_RTC_SIGNAL_EVENT,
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
                event: EMULATOR_RTC_SIGNAL_EVENT,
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
                event: EMULATOR_RTC_SIGNAL_EVENT,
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
                event: EMULATOR_RTC_SIGNAL_EVENT,
                payload: { peerId: 'p1', signal: { type: 'close', reason: 'Client disconnected' } },
            },
            {
                event: EMULATOR_RTC_SIGNAL_EVENT,
                payload: { peerId: 'p2', signal: { type: 'close', reason: 'Client disconnected' } },
            },
        ]);
        expect(daemonB.emitted).toEqual([
            {
                event: EMULATOR_RTC_SIGNAL_EVENT,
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
                event: EMULATOR_RTC_SIGNAL_EVENT,
                payload: {
                    machineId: 'm-daemon-disc',
                    peerId: 'p1',
                    signal: { type: 'close', reason: 'Daemon disconnected' },
                },
            },
        ]);
        expect(client2.emitted).toEqual([
            {
                event: EMULATOR_RTC_SIGNAL_EVENT,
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
                event: EMULATOR_RTC_SIGNAL_EVENT,
                payload: {
                    machineId: 'm-rtc-swap',
                    peerId: 'p-live',
                    signal: { type: 'answer', sdp: 'answer-live' },
                },
            },
        ]);
    });

    it('enforces signal direction, validates schemas, and handles mid-auth disconnect', async () => {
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
        ];
        for (const payload of badClientPayloads) {
            const ack = vi.fn();
            await sendRtcSignal(client, payload, ack);
            expect(ack).toHaveBeenCalledWith({ ok: false, error: 'Invalid parameters' });
        }
        expect(activityCache.isMachineValid).not.toHaveBeenCalled();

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
            () => new Promise<boolean>((resolve) => {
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
