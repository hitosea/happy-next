import { describe, expect, it } from 'vitest';
import {
  TERMINAL_RTC_CHUNK_SIZE,
  TERMINAL_RTC_DATACHANNEL_LABEL,
  TERMINAL_RTC_SIGNAL_EVENT,
  TerminalDirectChunkMessageSchema,
  TerminalRtcClientSignalSchema,
  TerminalRtcDaemonSignalSchema,
  TerminalRtcSignalPayloadSchema,
} from './index';

describe('terminal WebRTC wire contract', () => {
  it('validates terminal WebRTC signaling envelopes and chunk framing', () => {
    expect(TERMINAL_RTC_SIGNAL_EVENT).toBe('terminal-rtc-signal');
    expect(TERMINAL_RTC_DATACHANNEL_LABEL).toBe('terminal');
    expect(TERMINAL_RTC_CHUNK_SIZE).toBe(48 * 1024);

    const offer = TerminalRtcClientSignalSchema.parse({
      machineId: 'mac-1',
      peerId: 'term-rtc-1',
      signal: { type: 'offer', sdp: 'v=0\r\n...' },
    });
    expect(offer.signal.type).toBe('offer');

    const answer = TerminalRtcDaemonSignalSchema.parse({
      peerId: 'term-rtc-1',
      signal: { type: 'answer', sdp: 'v=0\r\n...' },
    });
    expect(answer.signal.type).toBe('answer');

    const ice = TerminalRtcSignalPayloadSchema.parse({
      type: 'ice',
      candidate: 'candidate:1 1 udp 2122260223 192.168.1.10 54321 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    });
    expect(ice.type).toBe('ice');

    const chunk = TerminalDirectChunkMessageSchema.parse({
      type: 'chunk',
      id: 2,
      index: 0,
      total: 4,
      data: 'chunk-slice',
    });
    expect(chunk.total).toBe(4);
    expect(
      TerminalDirectChunkMessageSchema.safeParse({
        type: 'chunk',
        id: 2,
        index: 0,
        total: 0,
        data: 'bad',
      }).success,
    ).toBe(false);
  });
});
