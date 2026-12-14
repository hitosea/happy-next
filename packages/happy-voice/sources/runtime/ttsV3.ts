import { randomUUID } from 'node:crypto';
import WebSocket, { type RawData } from 'ws';
import { env } from './env';

const TTS_V3_BASE_URL = 'wss://voice.cn-beijing.volces.com/api/v3/text-to-speech';
const STARTUP_TIMEOUT_MS = 15_000;
const RUNNING_IDLE_TIMEOUT_MS = 60_000;
const MP3_SAMPLE_RATE = 24_000;
const MP3_BIT_RATE = 64_000;

export class TtsV3Error extends Error {
    readonly logId?: string;
    readonly requestId?: string;
    readonly code?: string;

    constructor(
        message: string,
        options: { cause?: unknown; logId?: string; requestId?: string; code?: string } = {},
    ) {
        super(message, options.cause ? { cause: options.cause } : undefined);
        this.name = 'TtsV3Error';
        this.logId = options.logId;
        this.requestId = options.requestId;
        this.code = options.code;
    }
}

export interface TtsV3SynthesisOptions {
    voiceType?: string;
    /** Legacy/RTC speech rate scale (-50..100, 0 = normal). Converted to 0.5..2.0 multiplier. */
    speechRate?: number;
    signal?: AbortSignal;
    onAudio: (chunk: Buffer) => Promise<void> | void;
    onSessionStarted?: () => void;
    produceText: (sendText: (delta: string) => Promise<void>, signal: AbortSignal) => Promise<void>;
}

/**
 * Convert the shared App/RTC speechRate (-50..100, 0 = 1.0x) to TTS 3.0's
 * `voice_settings.speed` multiplier (0.5..2.0, 1.0 = normal).
 */
export function speechRateToTts3Speed(speechRate?: number): number {
    if (speechRate === undefined || !Number.isFinite(speechRate)) return 1.0;
    const raw = 1 + speechRate / 100;
    const clamped = Math.min(2.0, Math.max(0.5, raw));
    return Math.round(clamped * 100) / 100;
}

export function buildTtsV3Url(voiceId: string): string {
    return `${TTS_V3_BASE_URL}/${encodeURIComponent(voiceId)}/streaming-input`;
}

function createAbortError(): Error {
    const error = new Error('TTS 3.0 synthesis aborted');
    error.name = 'AbortError';
    return error;
}

function rawDataToString(data: RawData): string {
    if (typeof data === 'string') return data;
    if (Buffer.isBuffer(data)) return data.toString('utf8');
    if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
    return Buffer.from(data).toString('utf8');
}

interface TtsV3ServerEvent {
    event?: string;
    session_id?: string;
    audio?: string;
    is_final?: boolean;
    reason?: string;
    error?: {
        type?: string;
        code?: string;
        message?: string;
        param?: string | null;
        request_id?: string;
        log_id?: string;
    };
}

/**
 * Stream incremental text through Doubao Seed-TTS 3.0 bidirectional WebSocket
 * (`init` → `text`... → `close`) and emit decoded MP3 chunks via `onAudio`.
 *
 * NOTE: We intentionally send a single `close` (never `flush`) so the entire
 * session produces one contiguous MP3 stream with a single file header —
 * required by `Mp3FrameIndex` and HLS segmenting.
 */
export async function synthesizeTtsV3(options: TtsV3SynthesisOptions): Promise<void> {
    const requestId = randomUUID();
    const voiceId = options.voiceType || env.VOLC_TTS_VOICE;
    let logId: string | undefined;
    let sessionReady = false;
    let sessionClosed = false;
    let settled = false;
    const producerController = new AbortController();

    await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(buildTtsV3Url(voiceId), {
            headers: {
                'X-Api-Key': env.VOLC_SPEECH_API_KEY,
                'X-Request-Id': requestId,
            },
        });

        const startupTimer = setTimeout(() => {
            fail(new Error('TTS 3.0 WS startup timed out'));
        }, STARTUP_TIMEOUT_MS);
        startupTimer.unref();
        let runningIdleTimer: ReturnType<typeof setTimeout> | undefined;

        const cleanup = () => {
            clearTimeout(startupTimer);
            if (runningIdleTimer) clearTimeout(runningIdleTimer);
            options.signal?.removeEventListener('abort', onAbort);
        };

        const refreshRunningIdleTimer = () => {
            if (!sessionReady || settled) return;
            if (runningIdleTimer) clearTimeout(runningIdleTimer);
            runningIdleTimer = setTimeout(() => {
                fail(new Error('TTS 3.0 WS running idle timed out'));
            }, RUNNING_IDLE_TIMEOUT_MS);
            runningIdleTimer.unref();
        };

        const closeSocket = () => {
            if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
                ws.close();
            }
        };

        const finish = () => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve();
        };

        function fail(error: unknown, meta?: { code?: string; requestId?: string; logId?: string }) {
            if (settled) return;
            settled = true;
            producerController.abort();
            cleanup();
            closeSocket();
            if (error instanceof Error && error.name === 'AbortError') {
                reject(error);
                return;
            }
            if (error instanceof TtsV3Error) {
                reject(error);
                return;
            }
            const message = error instanceof Error ? error.message : String(error);
            reject(new TtsV3Error(message, {
                cause: error,
                logId: meta?.logId ?? logId,
                requestId: meta?.requestId ?? requestId,
                code: meta?.code,
            }));
        }

        const sendJson = (payload: Record<string, unknown>) => new Promise<void>((resolveSend, rejectSend) => {
            if (ws.readyState !== WebSocket.OPEN) {
                rejectSend(new Error(`TTS 3.0 socket is not open (state=${ws.readyState})`));
                return;
            }
            ws.send(JSON.stringify(payload), (error) => {
                if (error) rejectSend(error);
                else resolveSend();
            });
        });

        function onAbort() {
            if (settled) return;
            const shouldInterrupt = sessionReady && !sessionClosed && ws.readyState === WebSocket.OPEN;
            settled = true;
            producerController.abort();
            cleanup();
            if (shouldInterrupt) {
                ws.send(JSON.stringify({ event: 'interrupt' }), () => closeSocket());
            } else {
                closeSocket();
            }
            reject(createAbortError());
        }

        if (options.signal?.aborted) {
            onAbort();
            return;
        }
        options.signal?.addEventListener('abort', onAbort, { once: true });

        // Start text cleaning concurrently with WS connect + init handshake so
        // ready latency overlaps with Ark LLM cleaning.
        const heldText: string[] = [];
        let textLive = false;
        const sendTextChunk = (content: string) => sendJson({ event: 'text', content });
        const producerDone = options.produceText(async (delta) => {
            if (!delta) return;
            if (!textLive) {
                heldText.push(delta);
                return;
            }
            await sendTextChunk(delta);
        }, producerController.signal);
        producerDone.catch((error) => {
            fail(error);
        });

        ws.on('upgrade', (response) => {
            const value = response.headers['x-tt-logid'];
            logId = Array.isArray(value) ? value[0] : value;
        });

        ws.on('unexpected-response', (_request, response) => {
            const headerLogId = response.headers['x-tt-logid'];
            logId = Array.isArray(headerLogId) ? headerLogId[0] : headerLogId;
            let body = '';
            response.on('data', (chunk: Buffer | string) => {
                if (body.length < 1024) body += chunk.toString();
            });
            response.on('end', () => {
                const detail = body.trim();
                fail(new Error(`TTS 3.0 handshake failed: HTTP ${response.statusCode ?? 0}${detail ? ` ${detail}` : ''}`));
            });
        });

        ws.on('open', () => {
            void sendJson({
                event: 'init',
                model_id: env.VOLC_TTS_MODEL,
                output_format: {
                    format: 'mp3',
                    sample_rate: MP3_SAMPLE_RATE,
                    bit_rate: MP3_BIT_RATE,
                },
                voice_settings: {
                    speed: speechRateToTts3Speed(options.speechRate),
                },
                // Technical/Markdown messages may contain [...] brackets; disable inline emotion tags.
                enable_inline_tag: false,
            }).catch(fail);
        });

        ws.on('error', (error) => fail(error));
        ws.on('close', (code, reason) => {
            if (!settled && !sessionClosed) {
                fail(new Error(`TTS 3.0 socket closed early: code=${code} reason=${reason.toString() || '-'}`));
            }
        });

        // Serialize async message processing so audio chunks and `final` stay strictly ordered.
        let messageChain = Promise.resolve();
        ws.on('message', (data, isBinary) => {
            messageChain = messageChain.then(async () => {
                if (settled) return;
                refreshRunningIdleTimer();
                if (isBinary) return;

                const parsed = JSON.parse(rawDataToString(data)) as TtsV3ServerEvent;
                switch (parsed.event) {
                    case 'ready':
                        sessionReady = true;
                        clearTimeout(startupTimer);
                        options.onSessionStarted?.();
                        refreshRunningIdleTimer();
                        while (heldText.length > 0) {
                            const next = heldText.shift()!;
                            if (next) await sendTextChunk(next);
                        }
                        textLive = true;
                        // Kick off producer drain without blocking subsequent incoming audio events.
                        void (async () => {
                            try {
                                await producerDone;
                                if (settled || options.signal?.aborted) return;
                                await sendJson({ event: 'close' });
                            } catch (error) {
                                fail(error);
                            }
                        })();
                        break;

                    case 'audio':
                        if (parsed.audio) {
                            const chunk = Buffer.from(parsed.audio, 'base64');
                            if (chunk.length > 0) await options.onAudio(chunk);
                        }
                        break;

                    case 'final':
                        if (parsed.reason === 'TTS_STREAM_FINAL_REASON_CLOSED' || parsed.is_final) {
                            sessionClosed = true;
                            finish();
                            closeSocket();
                        }
                        break;

                    case 'error': {
                        const err = parsed.error;
                        const detail = err?.message || err?.code || 'unknown TTS 3.0 error';
                        fail(
                            new Error(`TTS 3.0 error (${err?.code ?? err?.type ?? 'unknown'}): ${detail}`),
                            {
                                code: err?.code,
                                requestId: err?.request_id ?? requestId,
                                logId: err?.log_id ?? logId,
                            },
                        );
                        break;
                    }
                }
            }).catch(fail);
        });
    });
}
