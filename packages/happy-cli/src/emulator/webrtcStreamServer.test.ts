import { afterEach, describe, expect, it, vi } from 'vitest';
import { RTCPeerConnection, type RTCDataChannel } from 'werift';
import {
  EMULATOR_RTC_DATACHANNEL_LABEL,
  EMULATOR_RTC_SIGNAL_EVENT,
  EmulatorDirectStreamChunkMessageSchema,
  EmulatorDirectStreamServerMessageSchema,
  type EmulatorDirectStreamChunkMessage,
  type EmulatorDirectStreamServerMessage,
  type EmulatorRelayedFrame,
  type EmulatorRtcDaemonSignal,
} from 'happy-wire';
import { ApiMachineClient } from '@/api/apiMachine';
import type { Machine } from '@/api/types';
import { EMULATOR_DIRECT_DISABLED_ENV } from './directStreamServer';
import {
  DEFAULT_EMULATOR_ICE_SERVERS,
  EMULATOR_ICE_SERVERS_ENV,
  EMULATOR_WEBRTC_DISABLED_ENV,
  EmulatorWebRtcStreamServer,
  isEmulatorWebRtcStreamDisabled,
  parseEmulatorIceServers,
  type WebRtcDataChannelLike,
  type WebRtcPeerConnectionLike,
} from './webrtcStreamServer';

interface TestWebRtcClient {
  peerId: string;
  pc: RTCPeerConnection;
  dc: RTCDataChannel;
  rawMessages: string[];
  chunkMessages: EmulatorDirectStreamChunkMessage[];
  messages: EmulatorDirectStreamServerMessage[];
  send: (payload: unknown) => void;
  sendRaw: (raw: string | Buffer) => void;
  nextMessage: (timeoutMs?: number) => Promise<EmulatorDirectStreamServerMessage>;
  closeDataChannel: () => void;
  close: () => Promise<void>;
}

async function connectLoopbackPeer(
  server: EmulatorWebRtcStreamServer,
  peerId: string,
  outboundSignals: EmulatorRtcDaemonSignal[],
  options: { token?: string; onSignal?: (env: EmulatorRtcDaemonSignal) => void } = {},
): Promise<TestWebRtcClient> {
  const pc = new RTCPeerConnection({ iceServers: [] });
  const dc = pc.createDataChannel(EMULATOR_RTC_DATACHANNEL_LABEL);

  const rawMessages: string[] = [];
  const chunkMessages: EmulatorDirectStreamChunkMessage[] = [];
  const messages: EmulatorDirectStreamServerMessage[] = [];
  const waiters: Array<(msg: EmulatorDirectStreamServerMessage) => void> = [];
  const pendingChunks = new Map<number, { total: number; received: number; parts: Array<string | undefined> }>();

  const pushMessage = (parsed: EmulatorDirectStreamServerMessage) => {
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
      const chunk = EmulatorDirectStreamChunkMessageSchema.parse(decoded);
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
        pushMessage(EmulatorDirectStreamServerMessageSchema.parse(JSON.parse(reassembled)));
      }
      return;
    }
    pushMessage(EmulatorDirectStreamServerMessageSchema.parse(decoded));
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
  const queuedServerIce: Array<{ candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null }> = [];
  const handleServerSignal = async (env: EmulatorRtcDaemonSignal) => {
    if (env.peerId !== peerId) {
      return;
    }
    if (env.signal.type === 'answer') {
      await pc.setRemoteDescription({ type: 'answer', sdp: env.signal.sdp });
      remoteReady = true;
      for (const ice of queuedServerIce.splice(0)) {
        await pc.addIceCandidate({
          candidate: ice.candidate,
          sdpMid: ice.sdpMid ?? undefined,
          sdpMLineIndex: ice.sdpMLineIndex ?? undefined,
        }).catch(() => {});
      }
    } else if (env.signal.type === 'ice') {
      if (!remoteReady) {
        queuedServerIce.push(env.signal);
      } else {
        await pc.addIceCandidate({
          candidate: env.signal.candidate,
          sdpMid: env.signal.sdpMid ?? undefined,
          sdpMLineIndex: env.signal.sdpMLineIndex ?? undefined,
        }).catch(() => {});
      }
    }
  };

  // Observe signals emitted by the server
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
      ...(options.token !== undefined ? { token: options.token } : {}),
    },
  });

  await openPromise;
  clearInterval(pollTimer);

  const nextMessage = (timeoutMs = 5_000): Promise<EmulatorDirectStreamServerMessage> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onMsg);
        if (idx !== -1) {
          waiters.splice(idx, 1);
        }
        reject(new Error(`Timed out waiting for WebRTC message (${timeoutMs}ms)`));
      }, timeoutMs);
      const onMsg = (msg: EmulatorDirectStreamServerMessage) => {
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

describe('EmulatorWebRtcStreamServer', () => {
  const serversToStop: EmulatorWebRtcStreamServer[] = [];
  const clientsToClose: TestWebRtcClient[] = [];

  afterEach(async () => {
    for (const client of clientsToClose.splice(0)) {
      await client.close();
    }
    for (const server of serversToStop.splice(0)) {
      await server.stop();
    }
  });

  it('parses disabled env flags and HAPPY_EMULATOR_ICE_SERVERS cleanly', async () => {
    expect(isEmulatorWebRtcStreamDisabled({})).toBe(false);
    expect(isEmulatorWebRtcStreamDisabled({ [EMULATOR_DIRECT_DISABLED_ENV]: '1' })).toBe(true);
    expect(isEmulatorWebRtcStreamDisabled({ [EMULATOR_WEBRTC_DISABLED_ENV]: '1' })).toBe(true);
    expect(isEmulatorWebRtcStreamDisabled({ [EMULATOR_WEBRTC_DISABLED_ENV]: 'true' })).toBe(true);

    expect(parseEmulatorIceServers({})).toEqual(
      DEFAULT_EMULATOR_ICE_SERVERS.map((urls) => ({ urls })),
    );
    expect(
      parseEmulatorIceServers({
        [EMULATOR_ICE_SERVERS_ENV]: 'stun:stun.example.com:3478, stun:stun2.example.com:3478 ',
      }),
    ).toEqual([
      { urls: 'stun:stun.example.com:3478' },
      { urls: 'stun:stun2.example.com:3478' },
    ]);
    expect(parseEmulatorIceServers({ [EMULATOR_ICE_SERVERS_ENV]: '' })).toEqual([]);

    const emitted: EmulatorRtcDaemonSignal[] = [];
    const disabledServer = new EmulatorWebRtcStreamServer({
      env: { [EMULATOR_WEBRTC_DISABLED_ENV]: '1' },
      onDirectDemandChange: vi.fn(),
      onEncryptedInput: vi.fn(),
      onSendSignal: (env) => emitted.push(env),
    });
    serversToStop.push(disabledServer);
    expect(disabledServer.isEnabled()).toBe(false);

    await disabledServer.handleSignal({
      peerId: 'peer-disabled',
      signal: { type: 'offer', sdp: 'v=0\r\n' },
    });
    expect(emitted).toEqual([
      { peerId: 'peer-disabled', signal: { type: 'close', reason: 'disabled' } },
    ]);
  });

  it('rejects invalid or missing token and enforces maxPeers with close signals', async () => {
    const emitted: EmulatorRtcDaemonSignal[] = [];
    const createdPcs: WebRtcPeerConnectionLike[] = [];

    const createFakePc = (): WebRtcPeerConnectionLike => {
      const pc: WebRtcPeerConnectionLike = {
        localDescription: { type: 'answer', sdp: 'v=0\r\nanswer\r\n' },
        onIceCandidate: { subscribe: () => () => {} },
        onDataChannel: { subscribe: () => () => {} },
        connectionStateChange: { subscribe: () => () => {} },
        iceConnectionStateChange: { subscribe: () => () => {} },
        setRemoteDescription: vi.fn(async () => {}),
        createAnswer: vi.fn(async () => ({ type: 'answer', sdp: 'v=0\r\nanswer\r\n' })),
        setLocalDescription: vi.fn(async () => {}),
        addIceCandidate: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
      };
      createdPcs.push(pc);
      return pc;
    };

    const server = new EmulatorWebRtcStreamServer({
      expectedToken: 'secret-daemon-token-1234',
      maxPeers: 1,
      iceServers: [],
      onDirectDemandChange: vi.fn(),
      onEncryptedInput: vi.fn(),
      onSendSignal: (env) => emitted.push(env),
      createPeerConnection: createFakePc,
    });
    serversToStop.push(server);

    // Wrong token -> rejected with close
    await server.handleSignal({
      peerId: 'peer-bad',
      signal: { type: 'offer', sdp: 'v=0\r\n', token: 'wrong-token' },
    });
    expect(emitted).toEqual([
      { peerId: 'peer-bad', signal: { type: 'close', reason: 'unauthorized' } },
    ]);
    expect(server.getPeerCount()).toBe(0);

    // Missing token -> rejected with close when expectedToken is configured
    emitted.length = 0;
    await server.handleSignal({
      peerId: 'peer-missing',
      signal: { type: 'offer', sdp: 'v=0\r\n' },
    });
    expect(emitted).toEqual([
      { peerId: 'peer-missing', signal: { type: 'close', reason: 'unauthorized' } },
    ]);
    expect(server.getPeerCount()).toBe(0);

    // Valid token -> accepted
    emitted.length = 0;
    await server.handleSignal({
      peerId: 'peer-1',
      signal: { type: 'offer', sdp: 'v=0\r\n', token: 'secret-daemon-token-1234' },
    });
    expect(emitted).toEqual([
      { peerId: 'peer-1', signal: { type: 'answer', sdp: 'v=0\r\nanswer\r\n' } },
    ]);
    expect(server.getPeerCount()).toBe(1);

    // Second peer exceeds maxPeers=1 -> rejected with close
    emitted.length = 0;
    await server.handleSignal({
      peerId: 'peer-2',
      signal: { type: 'offer', sdp: 'v=0\r\n', token: 'secret-daemon-token-1234' },
    });
    expect(emitted).toEqual([
      { peerId: 'peer-2', signal: { type: 'close', reason: 'max_peers_reached' } },
    ]);
    expect(server.getPeerCount()).toBe(1);
    expect(createdPcs).toHaveLength(1);
  });

  it('completes real werift-to-werift loopback handshake, tracks subscribe/unsubscribe demand, chunks >120KB MJPEG frames, relays input, and cleans up on disconnect', async () => {
    const demandEvents: Array<{ deviceId: string; count: number; requestKeyFrame: boolean }> = [];
    const inputEvents: Array<{ deviceId: string; payload: string }> = [];
    const emittedSignals: EmulatorRtcDaemonSignal[] = [];
    const token = 'a'.repeat(64);

    const server = new EmulatorWebRtcStreamServer({
      expectedToken: token,
      iceServers: [],
      onDirectDemandChange: (deviceId, count, requestKeyFrame) => {
        demandEvents.push({ deviceId, count, requestKeyFrame });
      },
      onEncryptedInput: (input) => {
        inputEvents.push(input);
      },
      onSendSignal: (env) => {
        emittedSignals.push(env);
      },
    });
    serversToStop.push(server);

    const client = await connectLoopbackPeer(server, 'peer-e2e-1', emittedSignals, { token });
    clientsToClose.push(client);

    // Verify answer was emitted before any trickled ICE candidates for this peer
    const peerSignals = emittedSignals.filter((s) => s.peerId === 'peer-e2e-1');
    expect(peerSignals[0]?.signal.type).toBe('answer');

    // Malformed / unparseable remote ICE candidate should be ignored silently
    await expect(
      server.handleSignal({
        peerId: 'peer-e2e-1',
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
    client.send({ type: 'ping', ts: 987654 });
    expect(await pongPromise).toEqual({ type: 'pong', ts: 987654 });

    // Subscribe -> ack + demand count = 1 + requestKeyFrame = true
    const subAckPromise = client.nextMessage();
    client.send({ type: 'subscribe', deviceId: 'ios-sim-1' });
    expect(await subAckPromise).toEqual({
      type: 'subscribed',
      deviceId: 'ios-sim-1',
      ok: true,
    });
    expect(server.getSubscriberCount('ios-sim-1')).toBe(1);
    expect(demandEvents).toEqual([
      { deviceId: 'ios-sim-1', count: 1, requestKeyFrame: true },
    ]);

    // Broadcast a >120KB MJPEG frame -> must be chunked across >=3 chunk messages and reassembled byte-for-byte
    const largePayload = Buffer.alloc(105 * 1024, 0x5a).toString('base64'); // ~140 KB base64
    expect(Buffer.byteLength(largePayload, 'utf8')).toBeGreaterThan(120 * 1024);

    const largeMjpegFrame: EmulatorRelayedFrame = {
      machineId: 'machine-rtc',
      deviceId: 'ios-sim-1',
      seq: 42,
      codec: 'mjpeg',
      keyFrame: true,
      config: false,
      payload: largePayload,
    };

    const framePromise = client.nextMessage(5_000);
    expect(server.broadcastFrame(largeMjpegFrame)).toBe(true);
    const receivedFrameMsg = await framePromise;
    expect(receivedFrameMsg).toEqual({ type: 'frame', frame: largeMjpegFrame });
    expect(client.chunkMessages.length).toBeGreaterThanOrEqual(3);
    expect(client.chunkMessages.every((c) => c.total === client.chunkMessages.length)).toBe(true);

    // Direct input over DataChannel (both plain JSON and chunked JSON)
    client.send({ type: 'input', deviceId: 'ios-sim-1', payload: 'ZW5jLXRvdWNoLTE=' });
    await vi.waitFor(() => {
      expect(inputEvents).toEqual([{ deviceId: 'ios-sim-1', payload: 'ZW5jLXRvdWNoLTE=' }]);
    });

    const chunkedInputSerialized = JSON.stringify({
      type: 'input',
      deviceId: 'ios-sim-1',
      payload: 'ZW5jLXRvdWNoLWNodW5rZWQ=',
    });
    const splitAt = Math.floor(chunkedInputSerialized.length / 2);
    client.send({
      type: 'chunk',
      id: 7,
      index: 1,
      total: 2,
      data: chunkedInputSerialized.slice(splitAt),
    });
    client.send({
      type: 'chunk',
      id: 7,
      index: 0,
      total: 2,
      data: chunkedInputSerialized.slice(0, splitAt),
    });
    await vi.waitFor(() => {
      expect(inputEvents).toHaveLength(2);
    });
    expect(inputEvents[1]).toEqual({
      deviceId: 'ios-sim-1',
      payload: 'ZW5jLXRvdWNoLWNodW5rZWQ=',
    });

    // Unsubscribe -> count drops to 0
    client.send({ type: 'unsubscribe', deviceId: 'ios-sim-1' });
    await vi.waitFor(() => {
      expect(server.getSubscriberCount('ios-sim-1')).toBe(0);
    });
    expect(demandEvents[1]).toEqual({
      deviceId: 'ios-sim-1',
      count: 0,
      requestKeyFrame: false,
    });

    // Re-subscribe and close client peer -> automatic cleanup resets subscriber count to 0
    const resubAck = client.nextMessage();
    client.send({ type: 'subscribe', deviceId: 'ios-sim-1' });
    await resubAck;
    expect(server.getSubscriberCount('ios-sim-1')).toBe(1);

    // Close only the DataChannel first so its close notification can reach the server before the
    // PeerConnection is torn down; tearing down the PC immediately races with the SCTP reset and
    // leaves the server waiting for an ICE timeout instead of cleaning up promptly.
    client.closeDataChannel();
    await vi.waitFor(
      () => {
        expect(server.getSubscriberCount('ios-sim-1')).toBe(0);
        expect(server.getPeerCount()).toBe(0);
      },
      { timeout: 10_000 },
    );
    expect(demandEvents[demandEvents.length - 1]).toEqual({
      deviceId: 'ios-sim-1',
      count: 0,
      requestKeyFrame: false,
    });
  }, 20_000);

  it('drops MJPEG and H.264 P-frames under backpressure while preserving state and H.264 config/keyFrame packets', async () => {
    const emittedSignals: EmulatorRtcDaemonSignal[] = [];
    const server = new EmulatorWebRtcStreamServer({
      iceServers: [],
      highWaterBytes: 100,
      onDirectDemandChange: vi.fn(),
      onEncryptedInput: vi.fn(),
      onSendSignal: (env) => emittedSignals.push(env),
    });
    serversToStop.push(server);

    const client = await connectLoopbackPeer(server, 'peer-bp', emittedSignals);
    clientsToClose.push(client);

    const ackPromise = client.nextMessage();
    client.send({ type: 'subscribe', deviceId: 'dev-bp' });
    await ackPromise;

    // Simulate DataChannel write buffer exceeding highWaterBytes on the server-side channel.
    const serverPeers = (
      server as unknown as {
        peers: Map<string, { dataChannel: WebRtcDataChannelLike | null }>;
      }
    ).peers;
    const serverDc = serverPeers.get('peer-bp')!.dataChannel!;
    Object.defineProperty(serverDc, 'bufferedAmount', { value: 512, configurable: true });

    const pFrame: EmulatorRelayedFrame = {
      machineId: 'm1',
      deviceId: 'dev-bp',
      seq: 1,
      codec: 'h264',
      config: false,
      keyFrame: false,
      payload: 'cC1mcmFtZQ==',
    };
    const mjpegFrame: EmulatorRelayedFrame = {
      machineId: 'm1',
      deviceId: 'dev-bp',
      seq: 2,
      codec: 'mjpeg',
      config: false,
      keyFrame: true,
      payload: 'bWpwZWctZnJhbWU=',
    };
    const statePacket: EmulatorRelayedFrame = {
      machineId: 'm1',
      deviceId: 'dev-bp',
      seq: 3,
      codec: 'mjpeg',
      payload: 'c3RhdGUtcGFja2V0',
    };
    const configFrame: EmulatorRelayedFrame = {
      machineId: 'm1',
      deviceId: 'dev-bp',
      seq: 4,
      codec: 'h264',
      config: true,
      keyFrame: false,
      payload: 'Y29uZmln',
    };
    const keyFrame: EmulatorRelayedFrame = {
      machineId: 'm1',
      deviceId: 'dev-bp',
      seq: 5,
      codec: 'h264',
      config: false,
      keyFrame: true,
      payload: 'a2V5ZnJhbWU=',
    };

    expect(server.broadcastFrame(pFrame)).toBe(false);
    expect(server.broadcastFrame(mjpegFrame)).toBe(false);

    const statePromise = client.nextMessage();
    expect(server.broadcastFrame(statePacket)).toBe(true);
    expect(await statePromise).toEqual({ type: 'frame', frame: statePacket });

    const configPromise = client.nextMessage();
    expect(server.broadcastFrame(configFrame)).toBe(true);
    expect(await configPromise).toEqual({ type: 'frame', frame: configFrame });

    const keyPromise = client.nextMessage();
    expect(server.broadcastFrame(keyFrame)).toBe(true);
    expect(await keyPromise).toEqual({ type: 'frame', frame: keyFrame });
  }, 15_000);

  it('cleans up peer subscriptions on remote close signal and on server.stop()', async () => {
    const demandEvents: Array<{ deviceId: string; count: number; requestKeyFrame: boolean }> = [];
    const emittedSignals: EmulatorRtcDaemonSignal[] = [];

    const server = new EmulatorWebRtcStreamServer({
      iceServers: [],
      onDirectDemandChange: (deviceId, count, requestKeyFrame) => {
        demandEvents.push({ deviceId, count, requestKeyFrame });
      },
      onEncryptedInput: vi.fn(),
      onSendSignal: (env) => emittedSignals.push(env),
    });
    serversToStop.push(server);

    const client1 = await connectLoopbackPeer(server, 'peer-close-1', emittedSignals);
    const client2 = await connectLoopbackPeer(server, 'peer-close-2', emittedSignals);
    clientsToClose.push(client1, client2);

    const ack1 = client1.nextMessage();
    client1.send({ type: 'subscribe', deviceId: 'dev-shared' });
    await ack1;

    const ack2 = client2.nextMessage();
    client2.send({ type: 'subscribe', deviceId: 'dev-shared' });
    await ack2;

    expect(server.getSubscriberCount('dev-shared')).toBe(2);

    // Remote close signal for peer-close-1 -> drops count from 2 to 1
    await server.handleSignal({
      peerId: 'peer-close-1',
      signal: { type: 'close', reason: 'client_closed' },
    });
    expect(server.getSubscriberCount('dev-shared')).toBe(1);
    expect(server.getPeerCount()).toBe(1);

    // Server stop -> closes remaining peer and drops count to 0
    await server.stop();
    expect(server.getSubscriberCount('dev-shared')).toBe(0);
    expect(server.getPeerCount()).toBe(0);
    expect(demandEvents[demandEvents.length - 1]).toEqual({
      deviceId: 'dev-shared',
      count: 0,
      requestKeyFrame: false,
    });
  }, 15_000);

  it('wires emulator-rtc-signal receive validation and emit through ApiMachineClient', async () => {
    const machine: Machine = {
      id: 'machine-rtc-api',
      encryptionKey: new Uint8Array(32).fill(7),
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

    const receivedSignals: EmulatorRtcDaemonSignal[] = [];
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
      emulatorRtcSignal: (signal) => {
        receivedSignals.push(signal);
      },
    });

    // Invalid payload is silently ignored
    machineClient.handleEmulatorRtcSignal({ peerId: '', signal: { type: 'unknown' } });
    expect(receivedSignals).toHaveLength(0);

    // Valid signal is dispatched to handler
    const incoming: EmulatorRtcDaemonSignal = {
      peerId: 'peer-api-1',
      signal: { type: 'close', reason: 'done' },
    };
    machineClient.handleEmulatorRtcSignal(incoming);
    expect(receivedSignals).toEqual([incoming]);

    // Outbound signal emits EMULATOR_RTC_SIGNAL_EVENT
    const outgoing: EmulatorRtcDaemonSignal = {
      peerId: 'peer-api-1',
      signal: { type: 'answer', sdp: 'v=0\r\n' },
    };
    machineClient.sendEmulatorRtcSignal(outgoing);
    expect(emitted).toEqual([{ event: EMULATOR_RTC_SIGNAL_EVENT, payload: outgoing }]);

    machineClient.shutdown();
  });
});
