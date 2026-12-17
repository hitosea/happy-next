import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Socket } from 'socket.io';
import { TERMINAL_RTC_SIGNAL_EVENT } from 'happy-wire';

vi.mock('@/utils/log', () => ({ log: vi.fn() }));
vi.mock('@/app/presence/sessionCache', () => ({
    activityCache: { isMachineValid: vi.fn() },
}));

import { terminalStreamHandler } from './terminalStreamHandler';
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

/** Registers a user-scoped client socket and returns its handler map. */
function registerClient(userId = 'owner'): FakeSocket {
    const fake = createSocket('client');
    const connection: ClientConnection = { connectionType: 'user-scoped', socket: fake.socket, userId };
    terminalStreamHandler(userId, fake.socket, connection);
    return fake;
}

/** Registers a machine-scoped daemon socket and returns its handler map. */
function registerDaemon(machineId: string, userId = 'owner'): FakeSocket {
    const fake = createSocket('daemon');
    const connection: ClientConnection = {
        connectionType: 'machine-scoped',
        socket: fake.socket,
        userId,
        machineId,
    };
    terminalStreamHandler(userId, fake.socket, connection);
    return fake;
}

async function subscribe(fake: FakeSocket, machineId: string, terminalId: string): Promise<void> {
    await fake.handlers.get('terminal-subscribe')!({ machineId, terminalId }, vi.fn());
}

/** Fires the disconnect handler so module-level subscriptions do not leak. */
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

describe('terminal-subscribe', () => {
    it('rejects a subscriber who does not own the machine', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(false);

        const client = registerClient('outsider');
        const callback = vi.fn();
        await client.handlers.get('terminal-subscribe')!({ machineId: 'm1', terminalId: 't1' }, callback);

        expect(callback).toHaveBeenCalledWith({ ok: false, error: 'Forbidden' });
    });

    it('rejects malformed requests without touching the access check', async () => {
        const client = registerClient();
        const callback = vi.fn();
        await client.handlers.get('terminal-subscribe')!({ machineId: 'm1' }, callback);

        expect(callback).toHaveBeenCalledWith({ ok: false, error: 'Invalid parameters' });
        expect(activityCache.isMachineValid).not.toHaveBeenCalled();
    });

    it('accepts an owner and then relays the daemon’s frames', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const client = registerClient();
        const callback = vi.fn();
        await client.handlers.get('terminal-subscribe')!({ machineId: 'm1', terminalId: 't1' }, callback);
        expect(callback).toHaveBeenCalledWith({ ok: true });

        const daemon = registerDaemon('m1');
        daemon.handlers.get('terminal-frame')!({ machineId: 'm1', terminalId: 't1', revision: 7, payload: 'ciphertext' });

        expect(client.emitted).toEqual([
            {
                event: 'terminal-frame',
                payload: { machineId: 'm1', terminalId: 't1', revision: 7, payload: 'ciphertext' },
            },
        ]);
    });
});

describe('terminal-frame', () => {
    it('ignores frames from a socket that is not the machine daemon', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        // A user-scoped client injecting output into its own stream.
        const client = registerClient();
        await subscribe(client, 'm2', 't2');
        client.handlers.get('terminal-frame')!({ machineId: 'm2', terminalId: 't2', revision: 1, payload: 'forged' });

        expect(client.emitted).toEqual([]);
    });

    it('does not leak one machine’s output into another machine’s subscriber', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const clientA = registerClient();
        await subscribe(clientA, 'm3', 't3');

        // Daemon B claims machineId m3 in the payload but is connected as m4.
        const daemonB = registerDaemon('m4');
        daemonB.handlers.get('terminal-frame')!({ machineId: 'm3', terminalId: 't3', revision: 1, payload: 'from-b' });

        expect(clientA.emitted).toEqual([]);
    });

    it('drops frames for terminals nobody is watching', () => {
        const daemon = registerDaemon('m5');

        expect(() =>
            daemon.handlers.get('terminal-frame')!({ machineId: 'm5', terminalId: 'unwatched', revision: 1, payload: 'x' }),
        ).not.toThrow();
    });

    it('ignores malformed frames', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const client = registerClient();
        await subscribe(client, 'm6', 't6');
        const daemon = registerDaemon('m6');

        daemon.handlers.get('terminal-frame')!({ machineId: 'm6', terminalId: 't6', revision: 'NaN', payload: 'x' });
        daemon.handlers.get('terminal-frame')!({ machineId: 'm6', terminalId: 't6', revision: 1 });
        daemon.handlers.get('terminal-frame')!({ machineId: 'm6', revision: 1, payload: 'x' });

        expect(client.emitted).toEqual([]);
    });

    it('carries an opaque payload the server never inspects', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const client = registerClient();
        await subscribe(client, 'm7', 't7');
        const daemon = registerDaemon('m7');

        // Any string passes through untouched — the relay must not require the
        // payload to be valid JSON or base64.
        const opaque = 'not-json-=-binary-ish-\x00\x1b[31m';
        daemon.handlers.get('terminal-frame')!({ machineId: 'm7', terminalId: 't7', revision: 3, payload: opaque });

        expect((client.emitted[0]!.payload as { payload: string }).payload).toBe(opaque);
    });
});

describe('terminal-unsubscribe and disconnect', () => {
    it('stops delivering after unsubscribe', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const client = registerClient();
        await subscribe(client, 'm8', 't8');
        const daemon = registerDaemon('m8');

        daemon.handlers.get('terminal-frame')!({ machineId: 'm8', terminalId: 't8', revision: 1, payload: 'before' });
        client.handlers.get('terminal-unsubscribe')!({ machineId: 'm8', terminalId: 't8' });
        daemon.handlers.get('terminal-frame')!({ machineId: 'm8', terminalId: 't8', revision: 2, payload: 'after' });

        expect(client.emitted).toHaveLength(1);
        expect((client.emitted[0]!.payload as { payload: string }).payload).toBe('before');
    });

    it('stops delivering once the subscriber disconnects', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const client = registerClient();
        await subscribe(client, 'm9', 't9');
        const daemon = registerDaemon('m9');

        disconnect(client);
        daemon.handlers.get('terminal-frame')!({ machineId: 'm9', terminalId: 't9', revision: 1, payload: 'after-leave' });

        expect(client.emitted).toEqual([]);
    });

    it('skips a subscriber socket that is no longer connected', async () => {
        vi.mocked(activityCache.isMachineValid).mockResolvedValue(true);

        const live = registerClient();
        const dead = registerClient();
        await subscribe(live, 'm10', 't10');
        await subscribe(dead, 'm10', 't10');

        // The dead socket drops without its disconnect handler having run yet.
        dead.connected = false;

        const daemon = registerDaemon('m10');
        daemon.handlers.get('terminal-frame')!({ machineId: 'm10', terminalId: 't10', revision: 1, payload: 'x' });

        expect(live.emitted).toHaveLength(1);
        expect(dead.emitted).toEqual([]);
    });
});

async function sendRtcSignal(
    fake: FakeSocket,
    payload: unknown,
    callback?: (response: { ok: boolean; error?: string }) => void,
): Promise<void> {
    await fake.handlers.get(TERMINAL_RTC_SIGNAL_EVENT)!(payload, callback);
}

describe('terminal-rtc-signal WebRTC signaling relay', () => {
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
                signal: { type: 'offer', sdp: 'v=0\r\noffer-sdp' },
            },
            offerAck,
        );

        expect(activityCache.isMachineValid).toHaveBeenCalledWith('m-rtc-1', 'owner');
        expect(offerAck).toHaveBeenCalledWith({ ok: true });
        expect(daemon.emitted).toEqual([
            {
                event: TERMINAL_RTC_SIGNAL_EVENT,
                payload: {
                    peerId: 'peer-1',
                    signal: { type: 'offer', sdp: 'v=0\r\noffer-sdp' },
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
                event: TERMINAL_RTC_SIGNAL_EVENT,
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
                event: TERMINAL_RTC_SIGNAL_EVENT,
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
                event: TERMINAL_RTC_SIGNAL_EVENT,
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
                event: TERMINAL_RTC_SIGNAL_EVENT,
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
                event: TERMINAL_RTC_SIGNAL_EVENT,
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
                event: TERMINAL_RTC_SIGNAL_EVENT,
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
                event: TERMINAL_RTC_SIGNAL_EVENT,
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
                event: TERMINAL_RTC_SIGNAL_EVENT,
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
                event: TERMINAL_RTC_SIGNAL_EVENT,
                payload: { peerId: 'p1', signal: { type: 'close', reason: 'Client disconnected' } },
            },
            {
                event: TERMINAL_RTC_SIGNAL_EVENT,
                payload: { peerId: 'p2', signal: { type: 'close', reason: 'Client disconnected' } },
            },
        ]);
        expect(daemonB.emitted).toEqual([
            {
                event: TERMINAL_RTC_SIGNAL_EVENT,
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
                event: TERMINAL_RTC_SIGNAL_EVENT,
                payload: {
                    machineId: 'm-daemon-disc',
                    peerId: 'p1',
                    signal: { type: 'close', reason: 'Daemon disconnected' },
                },
            },
        ]);
        expect(client2.emitted).toEqual([
            {
                event: TERMINAL_RTC_SIGNAL_EVENT,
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
                event: TERMINAL_RTC_SIGNAL_EVENT,
                payload: {
                    machineId: 'm-rtc-swap',
                    peerId: 'p-live',
                    signal: { type: 'answer', sdp: 'answer-live' },
                },
            },
        ]);
    });

    it('enforces signal direction, validates schemas, handles mid-auth disconnect, and catches auth errors', async () => {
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

        // Auth failure returns Internal error without throwing.
        vi.mocked(activityCache.isMachineValid).mockRejectedValue(new Error('db down'));
        const errAck = vi.fn();
        await sendRtcSignal(
            client,
            {
                machineId: 'm-val',
                peerId: 'p-err',
                signal: { type: 'offer', sdp: 'err-sdp' },
            },
            errAck,
        );
        expect(errAck).toHaveBeenCalledWith({ ok: false, error: 'Internal error' });
    });
});
