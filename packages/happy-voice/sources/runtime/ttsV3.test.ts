import { beforeEach, describe, expect, it, vi } from 'vitest';

const { sockets, MockWebSocket } = await vi.hoisted(async () => {
    const { EventEmitter } = await import('node:events');
    const socketsList: any[] = [];

    class HoistedMockWebSocket extends EventEmitter {
        static readonly CONNECTING = 0;
        static readonly OPEN = 1;
        static readonly CLOSING = 2;
        static readonly CLOSED = 3;

        readyState = HoistedMockWebSocket.CONNECTING;
        readonly url: string;
        readonly options: { headers?: Record<string, string> };
        readonly sent: Record<string, unknown>[] = [];
        closed = false;

        constructor(url: string, options: { headers?: Record<string, string> } = {}) {
            super();
            this.url = url;
            this.options = options;
            socketsList.push(this);
        }

        open(headers: Record<string, string> = {}) {
            this.readyState = HoistedMockWebSocket.OPEN;
            this.emit('upgrade', { headers });
            this.emit('open');
        }

        send(data: string, cb?: (err?: Error) => void) {
            this.sent.push(JSON.parse(data));
            cb?.();
        }

        receive(payload: Record<string, unknown>) {
            this.emit('message', Buffer.from(JSON.stringify(payload), 'utf8'), false);
        }

        close() {
            this.closed = true;
            this.readyState = HoistedMockWebSocket.CLOSED;
            this.emit('close', 1000, Buffer.alloc(0));
        }
    }

    return { sockets: socketsList, MockWebSocket: HoistedMockWebSocket };
});

vi.mock('ws', () => ({ default: MockWebSocket }));
vi.mock('./env', () => ({
    env: {
        VOLC_SPEECH_API_KEY: 'speech-api-key',
        VOLC_TTS_MODEL: 'doubao-seed-tts-3.0',
        VOLC_TTS_VOICE: 'multi_female_tuanzi_v3_uranus_bigtts',
    },
}));

import { buildTtsV3Url, speechRateToTts3Speed, synthesizeTtsV3, TtsV3Error } from './ttsV3';

async function flush() {
    for (let i = 0; i < 10; i++) await Promise.resolve();
}

beforeEach(() => {
    sockets.length = 0;
});

describe('speechRateToTts3Speed', () => {
    it('maps -50..100 onto 0.5..2.0 with clamping', () => {
        expect(speechRateToTts3Speed(undefined)).toBe(1.0);
        expect(speechRateToTts3Speed(0)).toBe(1.0);
        expect(speechRateToTts3Speed(-50)).toBe(0.5);
        expect(speechRateToTts3Speed(25)).toBe(1.25);
        expect(speechRateToTts3Speed(100)).toBe(2.0);
        expect(speechRateToTts3Speed(-90)).toBe(0.5);
        expect(speechRateToTts3Speed(200)).toBe(2.0);
    });
});

describe('buildTtsV3Url', () => {
    it('encodes the voice id in the streaming-input path', () => {
        expect(buildTtsV3Url('multi_female_vv_v3_uranus_bigtts')).toBe(
            'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech/multi_female_vv_v3_uranus_bigtts/streaming-input',
        );
    });
});

describe('synthesizeTtsV3', () => {
    it('authenticates with X-Api-Key, overlaps producer with ready handshake, and decodes base64 audio', async () => {
        const audioChunks: Buffer[] = [];
        let readyCalled = false;
        let releaseSecondDelta!: () => void;
        const secondDeltaGate = new Promise<void>((r) => { releaseSecondDelta = r; });

        const promise = synthesizeTtsV3({
            voiceType: 'multi_female_tuanzi_v3_uranus_bigtts',
            speechRate: 20,
            onAudio: (chunk) => { audioChunks.push(chunk); },
            onSessionStarted: () => { readyCalled = true; },
            produceText: async (sendText) => {
                // Emitted before `ready` arrives — should be buffered in heldText.
                await sendText('第一句，');
                await secondDeltaGate;
                await sendText('第二句。');
            },
        });

        await flush();
        expect(sockets).toHaveLength(1);
        const ws = sockets[0];
        expect(ws.url).toContain('/multi_female_tuanzi_v3_uranus_bigtts/streaming-input');
        expect(ws.options.headers?.['X-Api-Key']).toBe('speech-api-key');
        expect(ws.options.headers?.['X-Request-Id']).toBeTruthy();

        ws.open({ 'x-tt-logid': 'log-123' });
        await flush();
        expect(ws.sent).toEqual([{
            event: 'init',
            model_id: 'doubao-seed-tts-3.0',
            output_format: { format: 'mp3', sample_rate: 24_000, bit_rate: 64_000 },
            voice_settings: { speed: 1.2 },
            enable_inline_tag: false,
        }]);

        ws.receive({ event: 'ready', session_id: 'sess-1' });
        await flush();
        expect(readyCalled).toBe(true);
        // Buffered delta flushed immediately upon ready.
        expect(ws.sent[1]).toEqual({ event: 'text', content: '第一句，' });

        // Server streams first audio chunk while producer is still running.
        ws.receive({ event: 'audio', audio: Buffer.from('mp3-1').toString('base64') });
        await flush();
        expect(Buffer.concat(audioChunks).toString()).toBe('mp3-1');

        // Producer finishes and sends second delta + close.
        releaseSecondDelta();
        await flush();
        expect(ws.sent[2]).toEqual({ event: 'text', content: '第二句。' });
        expect(ws.sent[3]).toEqual({ event: 'close' });

        ws.receive({ event: 'audio', audio: Buffer.from('mp3-2').toString('base64') });
        ws.receive({ event: 'final', is_final: true, reason: 'TTS_STREAM_FINAL_REASON_CLOSED' });

        await promise;
        expect(Buffer.concat(audioChunks).toString()).toBe('mp3-1mp3-2');
        expect(ws.closed).toBe(true);
    });

    it('rejects with TtsV3Error and metadata when server returns an error event', async () => {
        const promise = synthesizeTtsV3({
            onAudio: () => undefined,
            produceText: async () => undefined,
        });

        await flush();
        const ws = sockets[0];
        ws.open({ 'x-tt-logid': 'hdr-log' });
        ws.receive({
            event: 'error',
            error: {
                type: 'authorization_error',
                code: 'forbidden',
                message: 'speaker unauthorized',
                request_id: 'req-403',
                log_id: 'err-log',
            },
        });

        await expect(promise).rejects.toMatchObject({
            name: 'TtsV3Error',
            code: 'forbidden',
            requestId: 'req-403',
            logId: 'err-log',
        });
        expect(await promise.catch((e) => e)).toBeInstanceOf(TtsV3Error);
    });

    it('sends interrupt and rejects with AbortError when aborted after ready', async () => {
        const ac = new AbortController();
        const promise = synthesizeTtsV3({
            signal: ac.signal,
            onAudio: () => undefined,
            produceText: () => new Promise(() => undefined),
        });

        await flush();
        const ws = sockets[0];
        ws.open();
        ws.receive({ event: 'ready', session_id: 's1' });
        await flush();

        ac.abort();
        await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
        expect(ws.sent.some((m: Record<string, unknown>) => m.event === 'interrupt')).toBe(true);
        expect(ws.closed).toBe(true);
    });
});
