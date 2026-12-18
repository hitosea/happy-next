import { afterEach, describe, expect, it, vi } from 'vitest';
import { RTCPeerConnection, type RTCDataChannel } from 'werift';
import {
    TERMINAL_RTC_DATACHANNEL_LABEL,
    TERMINAL_RTC_SIGNAL_EVENT,
    TerminalDirectChunkMessageSchema,
    type LocalTerminalServerMessage,
    type TerminalDirectChunkMessage,
    type TerminalFrame,
    type TerminalRtcDaemonSignal,
} from 'happy-wire';
import { ApiMachineClient } from '@/api/apiMachine';
import type { Machine } from '@/api/types';
import {
    DEFAULT_TERMINAL_ICE_SERVERS,
    TERMINAL_ICE_SERVERS_ENV,
    TERMINAL_WEBRTC_DISABLED_ENV,
    TerminalWebRtcServer,
    isTerminalWebRtcDisabled,
    parseTerminalIceServers,
    type TerminalWebRtcDataChannelLike,
    type TerminalWebRtcPeerConnectionLike,
} from './terminalWebRtcServer';

interface TestTerminalWebRtcClient {
    peerId: string;
    pc: RTCPeerConnection;
    dc: RTCDataChannel;
    rawMessages: string[];
    chunkMessages: TerminalDirectChunkMessage[];
    messages: LocalTerminalServerMessage[];
    send: (payload: unknown) => void;
    sendRaw: (raw: string | Buffer) => void;
    nextMessage: (timeoutMs?: number) => Promise<LocalTerminalServerMessage>;
    closeDataChannel: () => void;
    close: () => Promise<void>;
}

async function connectLoopbackPeer(
    server: TerminalWebRtcServer,
    peerId: string,
    outboundSignals: TerminalRtcDaemonSignal[],
    options: { onSignal?: (env: TerminalRtcDaemonSignal) => void } = {},
): Promise<TestTerminalWebRtcClient> {
    const pc = new RTCPeerConnection({ iceServers: [] });
    const dc = pc.createDataChannel(TERMINAL_RTC_DATACHANNEL_LABEL);

    const rawMessages: string[] = [];
    const chunkMessages: TerminalDirectChunkMessage[] = [];
    const messages: LocalTerminalServerMessage[] = [];
    const waiters: Array<(msg: LocalTerminalServerMessage) => void> = [];
    const pendingChunks = new Map<
        number,
        { total: number; received: number; parts: Array<string | undefined> }
    >();

    const pushMessage = (parsed: LocalTerminalServerMessage) => {
        messages.push(parsed);
        const waiter = waiters.shift();
        if (waiter) {
            waiter(parsed);
        }
    };

    dc.onMessage.subscribe((raw) => {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        rawMessages.push(text);
        const decoded = JSON.parse(text) as { type?: string };
        if (decoded.type === 'chunk') {
            const chunk = TerminalDirectChunkMessageSchema.parse(decoded);
            chunkMessages.push(chunk);
            let entry = pendingChunks.get(chunk.id);
            if (!entry) {
                entry = {
                    total: chunk.total,
                    received: 0,
                    parts: new Array<string | undefined>(chunk.total),
                };
                pendingChunks.set(chunk.id, entry);
            }
            if (entry.parts[chunk.index] === undefined) {
                entry.parts[chunk.index] = chunk.data;
                entry.received += 1;
            }
            if (entry.received === entry.total) {
                pendingChunks.delete(chunk.id);
                const reassembled = entry.parts.join('');
                pushMessage(JSON.parse(reassembled) as LocalTerminalServerMessage);
            }
            return;
        }
        pushMessage(decoded as LocalTerminalServerMessage);
    });

    // Wire client -> server ICE candidates
    pc.onIceCandidate.subscribe((candidate) => {
        if (!candidate || !candidate.candidate) {
            return;
        }
        void server.handleSignal({
            peerId,
            signal: {
                type: 'ice',
                candidate: candidate.candidate,
                sdpMid: candidate.sdpMid,
                sdpMLineIndex: candidate.sdpMLineIndex,
            },
        });
    });

    // Route server -> client signals for this peerId
    let remoteReady = false;
    const queuedServerIce: Array<{
        candidate: string;
        sdpMid?: string | null;
        sdpMLineIndex?: number | null;
    }> = [];
    const handleServerSignal = async (env: TerminalRtcDaemonSignal) => {
        if (env.peerId !== peerId) {
            return;
        }
        if (env.signal.type === 'answer') {
            await pc.setRemoteDescription({ type: 'answer', sdp: env.signal.sdp });
            remoteReady = true;
            for (const ice of queuedServerIce.splice(0)) {
                await pc
                    .addIceCandidate({
                        candidate: ice.candidate,
                        sdpMid: ice.sdpMid ?? undefined,
                        sdpMLineIndex: ice.sdpMLineIndex ?? undefined,
                    })
                    .catch(() => {});
            }
        } else if (env.signal.type === 'ice') {
            if (!remoteReady) {
                queuedServerIce.push(env.signal);
            } else {
                await pc
                    .addIceCandidate({
                        candidate: env.signal.candidate,
                        sdpMid: env.signal.sdpMid ?? undefined,
                        sdpMLineIndex: env.signal.sdpMLineIndex ?? undefined,
                    })
                    .catch(() => {});
            }
        }
    };

    let processedIndex = outboundSignals.length;
    const pollTimer = setInterval(() => {
        while (processedIndex < outboundSignals.length) {
            const env = outboundSignals[processedIndex++];
            options.onSignal?.(env);
            void handleServerSignal(env);
        }
    }, 5);

    const openPromise = new Promise<void>((resolve, reject) => {
        if (dc.readyState === 'open') {
            resolve();
            return;
        }
        const timer = setTimeout(() => {
            reject(new Error(`Timed out waiting for WebRTC DataChannel to open for peer ${peerId}`));
        }, 8_000);
        dc.stateChanged.subscribe((state) => {
            if (state === 'open') {
                clearTimeout(timer);
                resolve();
            }
        });
    });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await server.handleSignal({
        peerId,
        signal: {
            type: 'offer',
            sdp: pc.localDescription?.sdp || offer.sdp,
        },
    });

    await openPromise;
    clearInterval(pollTimer);

    const nextMessage = (timeoutMs = 5_000): Promise<LocalTerminalServerMessage> =>
        new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                const idx = waiters.indexOf(onMsg);
                if (idx !== -1) {
                    waiters.splice(idx, 1);
                }
                reject(new Error(`Timed out waiting for WebRTC message (${timeoutMs}ms)`));
            }, timeoutMs);
            const onMsg = (msg: LocalTerminalServerMessage) => {
                clearTimeout(timer);
                resolve(msg);
            };
            waiters.push(onMsg);
        });

    const closeDataChannel = (): void => {
        try {
            dc.close();
        } catch {
            // Ignore close errors.
        }
    };

    const close = async (): Promise<void> => {
        clearInterval(pollTimer);
        closeDataChannel();
        try {
            await pc.close();
        } catch {
            // Ignore close errors.
        }
    };

    return {
        peerId,
        pc,
        dc,
        rawMessages,
        chunkMessages,
        messages,
        send: (payload: unknown) => dc.send(JSON.stringify(payload)),
        sendRaw: (raw: string | Buffer) => dc.send(raw),
        nextMessage,
        closeDataChannel,
        close,
    };
}

describe('TerminalWebRtcServer', () => {
    const serversToStop: TerminalWebRtcServer[] = [];
    const clientsToClose: TestTerminalWebRtcClient[] = [];

    afterEach(async () => {
        for (const client of clientsToClose.splice(0)) {
            await client.close();
        }
        for (const server of serversToStop.splice(0)) {
            await server.stop();
        }
    });

    it('parses disabled env flags and ICE server overrides cleanly', async () => {
        expect(isTerminalWebRtcDisabled({})).toBe(false);
        expect(isTerminalWebRtcDisabled({ [TERMINAL_WEBRTC_DISABLED_ENV]: '1' })).toBe(true);
        expect(isTerminalWebRtcDisabled({ [TERMINAL_WEBRTC_DISABLED_ENV]: 'true' })).toBe(true);
        expect(isTerminalWebRtcDisabled({ HAPPY_EMULATOR_WEBRTC_DISABLED: '1' })).toBe(true);

        expect(parseTerminalIceServers({})).toEqual(
            DEFAULT_TERMINAL_ICE_SERVERS.map((urls) => ({ urls })),
        );
        expect(
            parseTerminalIceServers({
                HAPPY_EMULATOR_ICE_SERVERS: 'stun:fallback.example.com:3478',
            }),
        ).toEqual([{ urls: 'stun:fallback.example.com:3478' }]);
        expect(
            parseTerminalIceServers({
                [TERMINAL_ICE_SERVERS_ENV]: 'stun:term1.example.com:3478, stun:term2.example.com:3478 ',
                HAPPY_EMULATOR_ICE_SERVERS: 'stun:ignored.example.com:3478',
            }),
        ).toEqual([
            { urls: 'stun:term1.example.com:3478' },
            { urls: 'stun:term2.example.com:3478' },
        ]);
        expect(parseTerminalIceServers({ [TERMINAL_ICE_SERVERS_ENV]: '' })).toEqual([]);
        expect(parseTerminalIceServers({ [TERMINAL_ICE_SERVERS_ENV]: 'none' })).toEqual([]);

        const onFrame = vi.fn(() => () => {});
        const emitted: TerminalRtcDaemonSignal[] = [];
        const disabledServer = new TerminalWebRtcServer({
            env: { [TERMINAL_WEBRTC_DISABLED_ENV]: '1' },
            handleRequest: vi.fn(),
            onFrame,
            onSendSignal: (env) => emitted.push(env),
        });
        serversToStop.push(disabledServer);

        expect(disabledServer.isEnabled()).toBe(false);
        expect(onFrame).not.toHaveBeenCalled();

        await disabledServer.handleSignal({
            peerId: 'peer-disabled',
            signal: { type: 'offer', sdp: 'v=0\r\n' },
        });
        expect(emitted).toEqual([
            { peerId: 'peer-disabled', signal: { type: 'close', reason: 'disabled' } },
        ]);
    });

    it('enforces maxPeers, replaces same peerId, queues early remote ICE, and ignores .local mDNS candidates', async () => {
        const emitted: TerminalRtcDaemonSignal[] = [];
        const createdPcs: Array<{
            pc: TerminalWebRtcPeerConnectionLike;
            releaseRemoteDesc: () => void;
            triggerState: (state: string) => void;
        }> = [];

        const createFakePc = (): TerminalWebRtcPeerConnectionLike => {
            let releaseRemoteDesc!: () => void;
            const remoteDescGate = new Promise<void>((resolve) => {
                releaseRemoteDesc = resolve;
            });
            const stateListeners: Array<(state: string) => void> = [];

            const pc: TerminalWebRtcPeerConnectionLike = {
                localDescription: { type: 'answer', sdp: 'v=0\r\nanswer\r\n' },
                onIceCandidate: { subscribe: () => () => {} },
                onDataChannel: { subscribe: () => () => {} },
                connectionStateChange: {
                    subscribe: (cb) => {
                        stateListeners.push(cb);
                        return () => {
                            const idx = stateListeners.indexOf(cb);
                            if (idx !== -1) stateListeners.splice(idx, 1);
                        };
                    },
                },
                iceConnectionStateChange: { subscribe: () => () => {} },
                setRemoteDescription: vi.fn(async () => {
                    await remoteDescGate;
                }),
                createAnswer: vi.fn(async () => ({ type: 'answer', sdp: 'v=0\r\nanswer\r\n' })),
                setLocalDescription: vi.fn(async () => {}),
                addIceCandidate: vi.fn(async () => {}),
                close: vi.fn(async () => {}),
            };
            createdPcs.push({
                pc,
                releaseRemoteDesc,
                triggerState: (s) => stateListeners.forEach((cb) => cb(s)),
            });
            return pc;
        };

        const server = new TerminalWebRtcServer({
            maxPeers: 1,
            iceServers: [],
            handleRequest: vi.fn(),
            onFrame: () => () => {},
            onSendSignal: (env) => emitted.push(env),
            createPeerConnection: createFakePc,
        });
        serversToStop.push(server);

        // Start offer negotiation (paused at setRemoteDescription)
        const offerPromise = server.handleSignal({
            peerId: 'peer-1',
            signal: { type: 'offer', sdp: 'v=0\r\n' },
        });
        expect(server.getPeerCount()).toBe(1);

        // Early ICE candidates arrive before remoteDescription is ready: one valid IP and one .local mDNS
        await server.handleSignal({
            peerId: 'peer-1',
            signal: {
                type: 'ice',
                candidate: 'candidate:1 1 udp 2122260223 192.168.1.50 54321 typ host',
                sdpMid: '0',
                sdpMLineIndex: 0,
            },
        });
        await server.handleSignal({
            peerId: 'peer-1',
            signal: {
                type: 'ice',
                candidate: 'candidate:2 1 udp 2122260223 abcdef12-3456.local 54322 typ host',
                sdpMid: '0',
                sdpMLineIndex: 0,
            },
        });
        expect(createdPcs[0].pc.addIceCandidate).not.toHaveBeenCalled();

        // Release setRemoteDescription -> flushes valid candidate, silently ignores .local mDNS
        createdPcs[0].releaseRemoteDesc();
        await offerPromise;
        await vi.waitFor(() => {
            expect(createdPcs[0].pc.addIceCandidate).toHaveBeenCalledTimes(1);
        });
        expect(createdPcs[0].pc.addIceCandidate).toHaveBeenCalledWith({
            candidate: 'candidate:1 1 udp 2122260223 192.168.1.50 54321 typ host',
            sdpMid: '0',
            sdpMLineIndex: 0,
        });
        expect(emitted).toEqual([
            { peerId: 'peer-1', signal: { type: 'answer', sdp: 'v=0\r\nanswer\r\n' } },
        ]);

        // Second distinct peer exceeds maxPeers=1 -> rejected with close
        emitted.length = 0;
        await server.handleSignal({
            peerId: 'peer-2',
            signal: { type: 'offer', sdp: 'v=0\r\n' },
        });
        expect(emitted).toEqual([
            { peerId: 'peer-2', signal: { type: 'close', reason: 'max_peers_reached' } },
        ]);
        expect(server.getPeerCount()).toBe(1);
        expect(createdPcs).toHaveLength(1);

        // Same peerId reconnects -> old PC closed first, new PC accepted
        emitted.length = 0;
        const reconnectPromise = server.handleSignal({
            peerId: 'peer-1',
            signal: { type: 'offer', sdp: 'v=0\r\nreconnect\r\n' },
        });
        expect(createdPcs[0].pc.close).toHaveBeenCalledTimes(1);
        createdPcs[1].releaseRemoteDesc();
        await reconnectPromise;
        expect(server.getPeerCount()).toBe(1);
        expect(emitted).toEqual([
            { peerId: 'peer-1', signal: { type: 'answer', sdp: 'v=0\r\nanswer\r\n' } },
        ]);

        // Connection state failure triggers automatic cleanup
        createdPcs[1].triggerState('failed');
        await vi.waitFor(() => {
            expect(server.getPeerCount()).toBe(0);
        });
        expect(createdPcs[1].pc.close).toHaveBeenCalledTimes(1);
    });

    it('completes real werift-to-werift loopback handshake, handles encrypted RPC, >120KB chunking, subscribe/unsubscribe frames, security checks, ping/pong, and cleanup', async () => {
        const frameListeners = new Set<(frame: TerminalFrame) => void>();
        const pushFrame = (frame: TerminalFrame) => {
            for (const listener of frameListeners) {
                listener(frame);
            }
        };
        const unsubscribedOnStop = vi.fn();

        // >120 KB encrypted snapshot response payload (including multi-byte UTF-8)
        const largeRpcResult = `${'快照🔥'.repeat(8_000)}:${Buffer.alloc(70 * 1024, 0x61).toString('base64')}`;
        expect(Buffer.byteLength(largeRpcResult, 'utf8')).toBeGreaterThan(120 * 1024);

        const handleRequest = vi.fn(async (method: string, params: string) => {
            if (method === 'terminal-attach') {
                return largeRpcResult;
            }
            if (method === 'terminal-close') {
                throw new Error('terminal not found');
            }
            return `encrypted-answer:${method}:${params}`;
        });

        const emittedSignals: TerminalRtcDaemonSignal[] = [];
        const server = new TerminalWebRtcServer({
            iceServers: [],
            handleRequest,
            onFrame: (listener) => {
                frameListeners.add(listener);
                return () => {
                    frameListeners.delete(listener);
                    unsubscribedOnStop();
                };
            },
            onSendSignal: (env) => emittedSignals.push(env),
        });
        serversToStop.push(server);

        const client = await connectLoopbackPeer(server, 'peer-term-1', emittedSignals);
        clientsToClose.push(client);

        // Answer emitted before trickled ICE candidates
        const peerSignals = emittedSignals.filter((s) => s.peerId === 'peer-term-1');
        expect(peerSignals[0]?.signal.type).toBe('answer');

        // Unparseable and .local mDNS remote ICE candidates are silently ignored without tearing down the peer
        await expect(
            server.handleSignal({
                peerId: 'peer-term-1',
                signal: {
                    type: 'ice',
                    candidate: 'candidate:1 1 udp 2122260223 12345678-aaaa.local 54321 typ host',
                    sdpMid: '0',
                    sdpMLineIndex: 0,
                },
            }),
        ).resolves.toBeUndefined();
        await expect(
            server.handleSignal({
                peerId: 'peer-term-1',
                signal: {
                    type: 'ice',
                    candidate: 'not-a-valid-ice-candidate',
                    sdpMid: '0',
                    sdpMLineIndex: 0,
                },
            }),
        ).resolves.toBeUndefined();

        // Ping / pong
        const pongPromise = client.nextMessage();
        client.send({ type: 'ping', ts: 123456789 });
        expect(await pongPromise).toEqual({ type: 'pong', ts: 123456789 });

        // Allowed encrypted RPC call
        const rpcReplyPromise = client.nextMessage();
        client.send({
            type: 'rpc',
            id: 7,
            method: 'terminal-input',
            params: 'ciphertext-keystroke',
        });
        expect(await rpcReplyPromise).toEqual({
            type: 'rpc-result',
            id: 7,
            result: 'encrypted-answer:terminal-input:ciphertext-keystroke',
        });
        expect(handleRequest).toHaveBeenCalledWith('terminal-input', 'ciphertext-keystroke');

        // Inbound chunked RPC request (out-of-order chunks)
        const chunkedRpcReply = client.nextMessage();
        const chunkedRpcJson = JSON.stringify({
            type: 'rpc',
            id: 8,
            method: 'terminal-list',
            params: 'ciphertext-list-chunked',
        });
        const mid = Math.floor(chunkedRpcJson.length / 2);
        client.send({
            type: 'chunk',
            id: 42,
            index: 1,
            total: 2,
            data: chunkedRpcJson.slice(mid),
        });
        client.send({
            type: 'chunk',
            id: 42,
            index: 0,
            total: 2,
            data: chunkedRpcJson.slice(0, mid),
        });
        expect(await chunkedRpcReply).toEqual({
            type: 'rpc-result',
            id: 8,
            result: 'encrypted-answer:terminal-list:ciphertext-list-chunked',
        });

        // >120 KB RPC response chunking & UTF-8 boundary reassembly
        client.chunkMessages.length = 0;
        const largeRpcReplyPromise = client.nextMessage(5_000);
        client.send({
            type: 'rpc',
            id: 9,
            method: 'terminal-attach',
            params: 'ciphertext-attach',
        });
        const largeRpcReply = await largeRpcReplyPromise;
        expect(largeRpcReply).toEqual({
            type: 'rpc-result',
            id: 9,
            result: largeRpcResult,
        });
        expect(client.chunkMessages.length).toBeGreaterThanOrEqual(3);
        expect(
            client.chunkMessages.every((c) => c.total === client.chunkMessages.length),
        ).toBe(true);

        // Non-whitelisted RPC method rejected
        const disallowedMethodCallsBefore = handleRequest.mock.calls.length;
        const disallowedMethodReply = client.nextMessage();
        client.send({
            type: 'rpc',
            id: 10,
            method: 'spawn-happy-session',
            params: 'ciphertext',
        });
        expect(await disallowedMethodReply).toEqual({
            type: 'rpc-result',
            id: 10,
            error: 'Method not available locally',
        });
        expect(handleRequest).toHaveBeenCalledTimes(disallowedMethodCallsBefore);

        // Non-string (plaintext object) params rejected
        const plaintextParamsReply = client.nextMessage();
        client.send({
            type: 'rpc',
            id: 11,
            method: 'terminal-list',
            params: { plaintext: true },
        });
        expect(await plaintextParamsReply).toEqual({
            type: 'rpc-result',
            id: 11,
            error: 'Method not available locally',
        });
        expect(handleRequest).toHaveBeenCalledTimes(disallowedMethodCallsBefore);

        // Handler rejection returns rpc-result error
        const handlerErrorReply = client.nextMessage();
        client.send({
            type: 'rpc',
            id: 12,
            method: 'terminal-close',
            params: 'ciphertext-close',
        });
        expect(await handlerErrorReply).toEqual({
            type: 'rpc-result',
            id: 12,
            error: 'terminal not found',
        });

        // Subscribe / unsubscribe frame delivery (including >120 KB snapshot frame)
        client.send({ type: 'subscribe', terminalId: 'term-a' });
        const syncPong1 = client.nextMessage();
        client.send({ type: 'ping', ts: 1 });
        await syncPong1;
        expect(server.getSubscriberCount('term-a')).toBe(1);

        // Unsubscribed terminal frame is ignored; subscribed terminal frame is delivered
        const largeFramePayload = Buffer.alloc(105 * 1024, 0x42).toString('base64'); // ~140 KB
        expect(Buffer.byteLength(largeFramePayload, 'utf8')).toBeGreaterThan(120 * 1024);
        client.chunkMessages.length = 0;

        const framePromise = client.nextMessage(5_000);
        pushFrame({ terminalId: 'term-other', revision: 1, payload: 'ignored' });
        pushFrame({ terminalId: 'term-a', revision: 3, payload: largeFramePayload });
        expect(await framePromise).toEqual({
            type: 'frame',
            frame: { terminalId: 'term-a', revision: 3, payload: largeFramePayload },
        });
        expect(client.chunkMessages.length).toBeGreaterThanOrEqual(3);

        // Unsubscribe stops further frames
        client.send({ type: 'unsubscribe', terminalId: 'term-a' });
        const syncPong2 = client.nextMessage();
        client.send({ type: 'ping', ts: 2 });
        await syncPong2;
        expect(server.getSubscriberCount('term-a')).toBe(0);

        const countBeforeUnsubFrame = client.messages.length;
        pushFrame({ terminalId: 'term-a', revision: 4, payload: 'late' });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(client.messages.length).toBe(countBeforeUnsubFrame);

        // Re-subscribe and disconnect client -> auto cleanup
        client.send({ type: 'subscribe', terminalId: 'term-a' });
        const syncPong3 = client.nextMessage();
        client.send({ type: 'ping', ts: 3 });
        await syncPong3;
        expect(server.getSubscriberCount('term-a')).toBe(1);

        // Close only the DataChannel first so its close notification can reach the server before the
        // PeerConnection is torn down; tearing down the PC immediately races with the SCTP reset and
        // leaves the server waiting for an ICE timeout instead of cleaning up promptly.
        client.closeDataChannel();
        await vi.waitFor(
            () => {
                expect(server.getSubscriberCount('term-a')).toBe(0);
                expect(server.getPeerCount()).toBe(0);
            },
            { timeout: 10_000 },
        );

        // Server stop releases onFrame listener
        await server.stop();
        expect(unsubscribedOnStop).toHaveBeenCalledTimes(1);
        expect(frameListeners.size).toBe(0);
    }, 20_000);

    it('closes a stalled peer exceeding highWaterBytes without affecting healthy peers, and cleans up on stop()', async () => {
        const frameListeners = new Set<(frame: TerminalFrame) => void>();
        const pushFrame = (frame: TerminalFrame) => {
            for (const listener of frameListeners) {
                listener(frame);
            }
        };

        const emittedSignals: TerminalRtcDaemonSignal[] = [];
        const server = new TerminalWebRtcServer({
            iceServers: [],
            highWaterBytes: 256,
            handleRequest: vi.fn(async () => 'ok'),
            onFrame: (listener) => {
                frameListeners.add(listener);
                return () => frameListeners.delete(listener);
            },
            onSendSignal: (env) => emittedSignals.push(env),
        });
        serversToStop.push(server);

        const stalledClient = await connectLoopbackPeer(server, 'peer-stalled', emittedSignals);
        const healthyClient = await connectLoopbackPeer(server, 'peer-healthy', emittedSignals);
        clientsToClose.push(stalledClient, healthyClient);

        stalledClient.send({ type: 'subscribe', terminalId: 'term-shared' });
        const p1 = stalledClient.nextMessage();
        stalledClient.send({ type: 'ping', ts: 10 });
        await p1;

        healthyClient.send({ type: 'subscribe', terminalId: 'term-shared' });
        const p2 = healthyClient.nextMessage();
        healthyClient.send({ type: 'ping', ts: 20 });
        await p2;

        expect(server.getPeerCount()).toBe(2);
        expect(server.getSubscriberCount('term-shared')).toBe(2);

        // Simulate severe backpressure on stalledClient's server-side DataChannel
        const serverPeers = (
            server as unknown as {
                peers: Map<string, { dataChannel: TerminalWebRtcDataChannelLike | null }>;
            }
        ).peers;
        const stalledDc = serverPeers.get('peer-stalled')!.dataChannel!;
        Object.defineProperty(stalledDc, 'bufferedAmount', { value: 1024, configurable: true });

        const healthyFramePromise = healthyClient.nextMessage();
        const frame: TerminalFrame = {
            terminalId: 'term-shared',
            revision: 10,
            payload: 'diff-frame',
        };
        pushFrame(frame);

        // Healthy peer still gets the frame; stalled peer is proactively closed and unsubscribed
        expect(await healthyFramePromise).toEqual({ type: 'frame', frame });
        expect(server.getPeerCount()).toBe(1);
        expect(server.getSubscriberCount('term-shared')).toBe(1);

        // stop() closes remaining healthy peer and clears everything
        await server.stop();
        expect(server.getPeerCount()).toBe(0);
        expect(server.getSubscriberCount('term-shared')).toBe(0);
        expect(frameListeners.size).toBe(0);
    }, 15_000);

    it('wires terminal-rtc-signal receive validation and emit through ApiMachineClient', () => {
        const machine: Machine = {
            id: 'machine-term-rtc',
            encryptionKey: new Uint8Array(32).fill(9),
            encryptionVariant: 'dataKey',
            metadata: {
                host: 'test-host',
                platform: 'linux',
                happyCliVersion: '0.1.0',
                homeDir: '/home/test',
                happyHomeDir: '/home/test/.happy',
                happyLibDir: '/home/test/happy',
            },
            metadataVersion: 1,
            daemonState: null,
            daemonStateVersion: 0,
        };

        const machineClient = new ApiMachineClient('test-token', machine);
        const emitted: Array<{ event: string; payload: unknown }> = [];
        const fakeSocket = {
            connected: true,
            emit: vi.fn((event: string, payload: unknown) => {
                emitted.push({ event, payload });
            }),
            close: vi.fn(),
        };
        (machineClient as unknown as { socket: typeof fakeSocket }).socket = fakeSocket;

        const receivedSignals: TerminalRtcDaemonSignal[] = [];
        machineClient.setRPCHandlers({
            spawnSession: vi.fn(),
            stopSession: vi.fn(),
            requestShutdown: vi.fn(),
            orchestratorCancel: vi.fn(),
            orchestratorReconcile: vi.fn(async () => {}),
            updateCli: vi.fn(),
            checkCliUpdate: vi.fn(),
            updateAgentCli: vi.fn(),
            cliUpdatePreflight: vi.fn(),
            terminalRtcSignal: (signal) => {
                receivedSignals.push(signal);
            },
        });

        // Invalid payload is ignored
        machineClient.handleTerminalRtcSignal({ peerId: '', signal: { type: 'invalid' } });
        expect(receivedSignals).toHaveLength(0);

        // Valid incoming signal is dispatched
        const incoming: TerminalRtcDaemonSignal = {
            peerId: 'peer-term-api-1',
            signal: { type: 'close', reason: 'done' },
        };
        machineClient.handleTerminalRtcSignal(incoming);
        expect(receivedSignals).toEqual([incoming]);

        // Outbound signal emits TERMINAL_RTC_SIGNAL_EVENT
        const outgoing: TerminalRtcDaemonSignal = {
            peerId: 'peer-term-api-1',
            signal: { type: 'answer', sdp: 'v=0\r\n' },
        };
        machineClient.sendTerminalRtcSignal(outgoing);
        expect(emitted).toEqual([{ event: TERMINAL_RTC_SIGNAL_EVENT, payload: outgoing }]);

        machineClient.shutdown();
    });
});
