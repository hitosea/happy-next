import { afterEach, describe, expect, it, vi } from 'vitest';
import { RTCPeerConnection, type RTCDataChannel } from 'werift';
import {
  COMPUTER_RTC_DATACHANNEL_LABEL,
  ComputerDirectStreamChunkMessageSchema,
  ComputerDirectStreamServerMessageSchema,
  type ComputerDirectStreamChunkMessage,
  type ComputerDirectStreamServerMessage,
  type ComputerRelayedFrame,
  type ComputerRtcDaemonSignal,
  type ComputerStreamQualityPreset,
  type ComputerStreamTarget,
} from 'happy-wire';
import { COMPUTER_DIRECT_DISABLED_ENV } from './directStreamServer';
import {
  COMPUTER_ICE_SERVERS_ENV,
  COMPUTER_WEBRTC_DISABLED_ENV,
  ComputerWebRtcStreamServer,
  DEFAULT_COMPUTER_ICE_SERVERS,
  isComputerWebRtcStreamDisabled,
  parseComputerIceServers,
  type WebRtcDataChannelLike,
  type WebRtcPeerConnectionLike,
} from './webrtcStreamServer';

interface TestWebRtcClient {
  peerId: string;
  pc: RTCPeerConnection;
  dc: RTCDataChannel;
  rawMessages: string[];
  chunkMessages: ComputerDirectStreamChunkMessage[];
  messages: ComputerDirectStreamServerMessage[];
  send: (payload: unknown) => void;
  nextMessage: (timeoutMs?: number) => Promise<ComputerDirectStreamServerMessage>;
  close: () => Promise<void>;
}

async function connectLoopbackPeer(
  server: ComputerWebRtcStreamServer,
  peerId: string,
  outboundSignals: ComputerRtcDaemonSignal[],
  options: {
    token?: string;
    targetKey?: string;
    onSignal?: (env: ComputerRtcDaemonSignal) => void;
  } = {},
): Promise<TestWebRtcClient> {
  const pc = new RTCPeerConnection({ iceServers: [] });
  const dc = pc.createDataChannel(COMPUTER_RTC_DATACHANNEL_LABEL);

  const rawMessages: string[] = [];
  const chunkMessages: ComputerDirectStreamChunkMessage[] = [];
  const messages: ComputerDirectStreamServerMessage[] = [];
  const waiters: Array<(msg: ComputerDirectStreamServerMessage) => void> = [];
  const pendingChunks = new Map<
    number,
    { total: number; received: number; parts: Array<string | undefined> }
  >();

  const pushMessage = (parsed: ComputerDirectStreamServerMessage) => {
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
      const chunk = ComputerDirectStreamChunkMessageSchema.parse(decoded);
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
        pushMessage(
          ComputerDirectStreamServerMessageSchema.parse(JSON.parse(reassembled)),
        );
      }
      return;
    }
    pushMessage(ComputerDirectStreamServerMessageSchema.parse(decoded));
  });

  // Wire client -> server ICE candidates
  pc.onIceCandidate.subscribe((candidate) => {
    if (!candidate || !candidate.candidate) {
      return;
    }
    void server.handleSignal({
      peerId,
      ...(options.targetKey !== undefined ? { targetKey: options.targetKey } : {}),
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
  const handleServerSignal = async (env: ComputerRtcDaemonSignal) => {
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
      reject(
        new Error(
          `Timed out waiting for WebRTC DataChannel to open for peer ${peerId}`,
        ),
      );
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
    ...(options.targetKey !== undefined ? { targetKey: options.targetKey } : {}),
    signal: {
      type: 'offer',
      sdp: pc.localDescription?.sdp || offer.sdp,
      ...(options.token !== undefined ? { token: options.token } : {}),
    },
  });

  await openPromise;
  clearInterval(pollTimer);

  const nextMessage = (
    timeoutMs = 5_000,
  ): Promise<ComputerDirectStreamServerMessage> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onMsg);
        if (idx !== -1) {
          waiters.splice(idx, 1);
        }
        reject(new Error(`Timed out waiting for WebRTC message (${timeoutMs}ms)`));
      }, timeoutMs);
      const onMsg = (msg: ComputerDirectStreamServerMessage) => {
        clearTimeout(timer);
        resolve(msg);
      };
      waiters.push(onMsg);
    });

  const close = async (): Promise<void> => {
    clearInterval(pollTimer);
    try {
      if (dc.readyState !== 'closed') {
        const closedPromise = new Promise<void>((resolve) => {
          let settled = false;
          let sub: { unSubscribe: () => void } | undefined;
          const finish = () => {
            if (settled) {
              return;
            }
            settled = true;
            clearTimeout(timer);
            sub?.unSubscribe();
            resolve();
          };
          const timer = setTimeout(finish, 2_000);
          sub = dc.stateChanged.subscribe((state) => {
            if (state === 'closed') {
              finish();
            }
          });
        });
        dc.close();
        await closedPromise;
        // Let werift flush the SCTP close frame before tearing down the DTLS/UDP socket.
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } catch {
      // Ignore close errors.
    }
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
    nextMessage,
    close,
  };
}

function makeFrame(
  targetKey: string,
  overrides: Partial<ComputerRelayedFrame> = {},
): ComputerRelayedFrame {
  return {
    machineId: 'machine-rtc',
    targetKey,
    seq: 1,
    codec: 'h264',
    keyFrame: true,
    config: false,
    payload: 'ZW5jcnlwdGVk',
    ...overrides,
  };
}

describe('ComputerWebRtcStreamServer', () => {
  const serversToStop: ComputerWebRtcStreamServer[] = [];
  const clientsToClose: TestWebRtcClient[] = [];

  afterEach(async () => {
    for (const client of clientsToClose.splice(0)) {
      await client.close();
    }
    for (const server of serversToStop.splice(0)) {
      await server.stop();
    }
  });

  it('parses disabled env flags and HAPPY_COMPUTER_ICE_SERVERS cleanly', async () => {
    expect(isComputerWebRtcStreamDisabled({})).toBe(false);
    expect(
      isComputerWebRtcStreamDisabled({ [COMPUTER_DIRECT_DISABLED_ENV]: '1' }),
    ).toBe(true);
    expect(
      isComputerWebRtcStreamDisabled({ [COMPUTER_WEBRTC_DISABLED_ENV]: '1' }),
    ).toBe(true);
    expect(
      isComputerWebRtcStreamDisabled({ [COMPUTER_WEBRTC_DISABLED_ENV]: 'true' }),
    ).toBe(true);

    expect(parseComputerIceServers({})).toEqual(
      DEFAULT_COMPUTER_ICE_SERVERS.map((urls) => ({ urls })),
    );
    expect(
      parseComputerIceServers({
        [COMPUTER_ICE_SERVERS_ENV]:
          'stun:stun.example.com:3478, stun:stun2.example.com:3478 ',
      }),
    ).toEqual([
      { urls: 'stun:stun.example.com:3478' },
      { urls: 'stun:stun2.example.com:3478' },
    ]);
    expect(parseComputerIceServers({ [COMPUTER_ICE_SERVERS_ENV]: '' })).toEqual([]);
    expect(parseComputerIceServers({ [COMPUTER_ICE_SERVERS_ENV]: 'none' })).toEqual([]);

    const emitted: ComputerRtcDaemonSignal[] = [];
    const disabledServer = new ComputerWebRtcStreamServer({
      env: { [COMPUTER_WEBRTC_DISABLED_ENV]: '1' },
      onDirectDemandChange: vi.fn(),
      onEncryptedInput: vi.fn(),
      onSendSignal: (env) => emitted.push(env),
    });
    serversToStop.push(disabledServer);
    expect(disabledServer.isEnabled()).toBe(false);
    expect(disabledServer.getIceServers()).toEqual(
      DEFAULT_COMPUTER_ICE_SERVERS.map((urls) => ({ urls })),
    );

    await disabledServer.handleSignal({
      peerId: 'peer-disabled',
      targetKey: 'display:primary',
      signal: { type: 'offer', sdp: 'v=0\r\n' },
    });
    expect(emitted).toEqual([
      {
        peerId: 'peer-disabled',
        targetKey: 'display:primary',
        signal: { type: 'close', reason: 'disabled' },
      },
    ]);
  });

  it('rejects invalid or missing token and enforces maxPeers with close signals, echoing targetKey', async () => {
    const emitted: ComputerRtcDaemonSignal[] = [];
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

    const server = new ComputerWebRtcStreamServer({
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
      targetKey: 'display:primary',
      signal: { type: 'offer', sdp: 'v=0\r\n', token: 'wrong-token' },
    });
    expect(emitted).toEqual([
      {
        peerId: 'peer-bad',
        targetKey: 'display:primary',
        signal: { type: 'close', reason: 'unauthorized' },
      },
    ]);
    expect(server.getPeerCount()).toBe(0);

    // Missing token -> rejected with close when expectedToken is configured
    emitted.length = 0;
    await server.handleSignal({
      peerId: 'peer-missing',
      signal: { type: 'offer', sdp: 'v=0\r\n' },
    });
    expect(emitted).toEqual([
      {
        peerId: 'peer-missing',
        signal: { type: 'close', reason: 'unauthorized' },
      },
    ]);
    expect(server.getPeerCount()).toBe(0);

    // Valid token -> accepted; answer echoes offer's targetKey
    emitted.length = 0;
    await server.handleSignal({
      peerId: 'peer-1',
      targetKey: 'window:Terminal:active',
      signal: { type: 'offer', sdp: 'v=0\r\n', token: 'secret-daemon-token-1234' },
    });
    expect(emitted).toEqual([
      {
        peerId: 'peer-1',
        targetKey: 'window:Terminal:active',
        signal: { type: 'answer', sdp: 'v=0\r\nanswer\r\n' },
      },
    ]);
    expect(server.getPeerCount()).toBe(1);

    // Second peer exceeds maxPeers=1 -> rejected with close
    emitted.length = 0;
    await server.handleSignal({
      peerId: 'peer-2',
      targetKey: 'display:primary',
      signal: { type: 'offer', sdp: 'v=0\r\n', token: 'secret-daemon-token-1234' },
    });
    expect(emitted).toEqual([
      {
        peerId: 'peer-2',
        targetKey: 'display:primary',
        signal: { type: 'close', reason: 'max_peers_reached' },
      },
    ]);
    expect(server.getPeerCount()).toBe(1);
    expect(createdPcs).toHaveLength(1);
  });

  it('completes real werift-to-werift loopback handshake, tracks per-target demand, chunks large frames, relays input, and cleans up on disconnect', async () => {
    const demandEvents: Array<{
      targetKey: string;
      count: number;
      requestKeyFrame: boolean;
      target?: ComputerStreamTarget;
      quality?: ComputerStreamQualityPreset;
    }> = [];
    const inputEvents: Array<{ targetKey: string; payload: string }> = [];
    const emittedSignals: ComputerRtcDaemonSignal[] = [];
    const token = 'a'.repeat(64);

    const server = new ComputerWebRtcStreamServer({
      expectedToken: token,
      iceServers: [],
      onDirectDemandChange: (targetKey, count, requestKeyFrame, target, quality) => {
        demandEvents.push({ targetKey, count, requestKeyFrame, target, quality });
      },
      onEncryptedInput: (input) => {
        inputEvents.push(input);
      },
      onSendSignal: (env) => {
        emittedSignals.push(env);
      },
    });
    serversToStop.push(server);
    expect(server.isEnabled()).toBe(true);

    const client = await connectLoopbackPeer(server, 'peer-e2e-1', emittedSignals, {
      token,
      targetKey: 'display:primary',
    });
    clientsToClose.push(client);

    // Verify answer was emitted before any trickled ICE candidates and echoed targetKey
    const peerSignals = emittedSignals.filter((s) => s.peerId === 'peer-e2e-1');
    expect(peerSignals[0]?.signal.type).toBe('answer');
    expect(peerSignals[0]?.targetKey).toBe('display:primary');
    expect(peerSignals.every((s) => s.targetKey === 'display:primary')).toBe(true);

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

    // Invalid subscribe targetKey -> rejected ack and no subscriber/demand
    const invalidAckPromise = client.nextMessage();
    client.send({ type: 'subscribe', targetKey: 'bogus-target' });
    expect(await invalidAckPromise).toEqual({
      type: 'subscribed',
      targetKey: 'bogus-target',
      ok: false,
      error: 'invalid_target',
    });
    expect(server.getSubscriberCount('bogus-target')).toBe(0);
    expect(demandEvents).toEqual([]);

    // Subscribe -> ack includes quality + demand count = 1 + requestKeyFrame = true
    const subAckPromise = client.nextMessage();
    client.send({
      type: 'subscribe',
      targetKey: 'display:primary',
      quality: 'hd',
    });
    expect(await subAckPromise).toEqual({
      type: 'subscribed',
      targetKey: 'display:primary',
      ok: true,
      quality: 'hd',
    });
    expect(server.getSubscriberCount('display:primary')).toBe(1);
    expect(demandEvents).toEqual([
      {
        targetKey: 'display:primary',
        count: 1,
        requestKeyFrame: true,
        target: { kind: 'display' },
        quality: 'hd',
      },
    ]);

    // Broadcast a >120KB frame -> must be chunked across >=3 chunk messages and reassembled byte-for-byte
    const largePayload = Buffer.alloc(105 * 1024, 0x5a).toString('base64'); // ~140 KB base64
    expect(Buffer.byteLength(largePayload, 'utf8')).toBeGreaterThan(120 * 1024);

    const largeFrame = makeFrame('display:primary', {
      seq: 42,
      codec: 'jpeg',
      keyFrame: true,
      config: false,
      payload: largePayload,
    });

    const framePromise = client.nextMessage(5_000);
    expect(server.broadcastFrame(largeFrame)).toBe(true);
    const receivedFrameMsg = await framePromise;
    expect(receivedFrameMsg).toEqual({ type: 'frame', frame: largeFrame });
    expect(client.chunkMessages.length).toBeGreaterThanOrEqual(3);
    expect(client.chunkMessages.every((c) => c.total === client.chunkMessages.length)).toBe(
      true,
    );

    // Broadcast for unsubscribed target -> false
    expect(server.broadcastFrame(makeFrame('display:other'))).toBe(false);

    // Direct input over DataChannel (both plain JSON and chunked JSON)
    client.send({
      type: 'input',
      targetKey: 'display:primary',
      payload: 'ZW5jLXRvdWNoLTE=',
    });
    await vi.waitFor(() => {
      expect(inputEvents).toEqual([
        { targetKey: 'display:primary', payload: 'ZW5jLXRvdWNoLTE=' },
      ]);
    });

    const chunkedInputSerialized = JSON.stringify({
      type: 'input',
      targetKey: 'display:primary',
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
      targetKey: 'display:primary',
      payload: 'ZW5jLXRvdWNoLWNodW5rZWQ=',
    });

    // Unsubscribe -> count drops to 0
    client.send({ type: 'unsubscribe', targetKey: 'display:primary' });
    await vi.waitFor(() => {
      expect(server.getSubscriberCount('display:primary')).toBe(0);
    });
    expect(demandEvents[1]).toEqual({
      targetKey: 'display:primary',
      count: 0,
      requestKeyFrame: false,
      target: { kind: 'display' },
      quality: 'hd',
    });

    // Re-subscribe and close client peer -> automatic cleanup resets subscriber count to 0
    const resubAck = client.nextMessage();
    client.send({
      type: 'subscribe',
      targetKey: 'display:primary',
      quality: 'hd',
    });
    await resubAck;
    expect(server.getSubscriberCount('display:primary')).toBe(1);

    await client.close();
    await vi.waitFor(
      () => {
        expect(server.getSubscriberCount('display:primary')).toBe(0);
        expect(server.getPeerCount()).toBe(0);
      },
      { timeout: 15_000 },
    );
    expect(demandEvents[demandEvents.length - 1]).toEqual({
      targetKey: 'display:primary',
      count: 0,
      requestKeyFrame: false,
      target: { kind: 'display' },
      quality: 'hd',
    });
  }, 30_000);

  it('drops H.264 delta and JPEG frames under backpressure while preserving state and H.264 config/keyFrame packets', async () => {
    const emittedSignals: ComputerRtcDaemonSignal[] = [];
    const server = new ComputerWebRtcStreamServer({
      iceServers: [],
      highWaterBytes: 100,
      onDirectDemandChange: vi.fn(),
      onEncryptedInput: vi.fn(),
      onSendSignal: (env) => emittedSignals.push(env),
    });
    serversToStop.push(server);

    const client = await connectLoopbackPeer(server, 'peer-bp', emittedSignals, {
      targetKey: 'display:primary',
    });
    clientsToClose.push(client);

    const ackPromise = client.nextMessage();
    client.send({ type: 'subscribe', targetKey: 'display:primary' });
    await ackPromise;

    // Simulate DataChannel write buffer exceeding highWaterBytes on the server-side channel.
    const serverPeers = (
      server as unknown as {
        peers: Map<string, { dataChannel: WebRtcDataChannelLike | null }>;
      }
    ).peers;
    const serverDc = serverPeers.get('peer-bp')!.dataChannel!;
    Object.defineProperty(serverDc, 'bufferedAmount', { value: 512, configurable: true });

    const pFrame = makeFrame('display:primary', {
      seq: 1,
      codec: 'h264',
      config: false,
      keyFrame: false,
      payload: 'cC1mcmFtZQ==',
    });
    const jpegFrame = makeFrame('display:primary', {
      seq: 2,
      codec: 'jpeg',
      config: false,
      keyFrame: true,
      payload: 'anBlZy1mcmFtZQ==',
    });
    const statePacket = makeFrame('display:primary', {
      seq: 3,
      codec: 'jpeg',
      payload: 'c3RhdGUtcGFja2V0',
    });
    delete (statePacket as Partial<ComputerRelayedFrame>).config;
    delete (statePacket as Partial<ComputerRelayedFrame>).keyFrame;
    const configFrame = makeFrame('display:primary', {
      seq: 4,
      codec: 'h264',
      config: true,
      keyFrame: false,
      payload: 'Y29uZmln',
    });
    const keyFrame = makeFrame('display:primary', {
      seq: 5,
      codec: 'h264',
      config: false,
      keyFrame: true,
      payload: 'a2V5ZnJhbWU=',
    });

    expect(server.broadcastFrame(pFrame)).toBe(false);
    expect(server.broadcastFrame(jpegFrame)).toBe(false);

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
    const demandEvents: Array<{
      targetKey: string;
      count: number;
      requestKeyFrame: boolean;
      target?: ComputerStreamTarget;
      quality?: ComputerStreamQualityPreset;
    }> = [];
    const emittedSignals: ComputerRtcDaemonSignal[] = [];

    const server = new ComputerWebRtcStreamServer({
      iceServers: [],
      onDirectDemandChange: (targetKey, count, requestKeyFrame, target, quality) => {
        demandEvents.push({ targetKey, count, requestKeyFrame, target, quality });
      },
      onEncryptedInput: vi.fn(),
      onSendSignal: (env) => emittedSignals.push(env),
    });
    serversToStop.push(server);

    const client1 = await connectLoopbackPeer(server, 'peer-close-1', emittedSignals, {
      targetKey: 'display:primary',
    });
    const client2 = await connectLoopbackPeer(server, 'peer-close-2', emittedSignals, {
      targetKey: 'display:primary',
    });
    clientsToClose.push(client1, client2);

    const ack1 = client1.nextMessage();
    client1.send({ type: 'subscribe', targetKey: 'display:primary' });
    await ack1;

    const ack2 = client2.nextMessage();
    client2.send({ type: 'subscribe', targetKey: 'display:primary' });
    await ack2;

    expect(server.getSubscriberCount('display:primary')).toBe(2);

    // Remote close signal for peer-close-1 -> drops count from 2 to 1
    await server.handleSignal({
      peerId: 'peer-close-1',
      targetKey: 'display:primary',
      signal: { type: 'close', reason: 'client_closed' },
    });
    expect(server.getSubscriberCount('display:primary')).toBe(1);
    expect(server.getPeerCount()).toBe(1);
    expect(demandEvents[demandEvents.length - 1]).toEqual({
      targetKey: 'display:primary',
      count: 1,
      requestKeyFrame: false,
      target: { kind: 'display' },
      quality: 'smooth',
    });

    // Server stop -> closes remaining peer and drops count to 0
    await server.stop();
    expect(server.getSubscriberCount('display:primary')).toBe(0);
    expect(server.getPeerCount()).toBe(0);
    expect(demandEvents[demandEvents.length - 1]).toEqual({
      targetKey: 'display:primary',
      count: 0,
      requestKeyFrame: false,
      target: { kind: 'display' },
      quality: 'smooth',
    });
  }, 15_000);
});
