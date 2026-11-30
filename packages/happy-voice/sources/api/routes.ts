import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { env } from '../runtime/env';
import { logError, logInfo } from '../runtime/log';
import { sessionStore } from '../runtime/sessionStore';
import { buildRtcToken } from '../runtime/rtcToken';
import { startVoiceChat, stopVoiceChat } from '../runtime/rtcOpenApi';
import { synthesize } from '../runtime/tts';
import { cleanForSpeech } from '../runtime/cleanForSpeech';
import { shortStreamId, ttsStreamSessionStore, type TtsByteRangeRequest } from '../runtime/ttsStreamSession';
import { regexCleanForSpeech } from '../runtime/textClean';
import { renderPrompt } from '../runtime/prompts';
import type { VoiceSessionRecord } from '../types/voice';
import { verifyVoiceAuthToken, type VoiceAuthClaims } from '../runtime/voiceAuth';

function getAuthClaims(request: FastifyRequest): VoiceAuthClaims | null {
    const authorization = request.headers.authorization;
    if (authorization?.startsWith('Bearer ')) {
        return verifyVoiceAuthToken(authorization.slice('Bearer '.length).trim(), env.VOICE_AUTH_SECRET);
    }
    return null;
}

/** A single-range `Range: bytes=…` header; anything else is ignored, as HTTP allows. */
function parseByteRange(header: string | undefined): TtsByteRangeRequest | undefined {
    const match = header?.trim().match(/^bytes=(\d*)-(\d*)$/);
    if (!match || (!match[1] && !match[2])) return undefined;
    if (!match[1]) return { suffix: Number(match[2]) };
    const start = Number(match[1]);
    const end = match[2] ? Number(match[2]) : undefined;
    if (end !== undefined && end < start) return undefined;
    return { start, end };
}

function rejectUnauthorized(reply: FastifyReply) {
    return reply.code(401).send({ error: 'unauthorized', message: 'Missing or invalid voice auth token.' });
}

const contextPayloadSchema = z.object({
    version: z.literal(1),
    format: z.literal('happy-app-context-v1'),
    contentType: z.literal('text/plain'),
    text: z.string().min(1),
    createdAt: z.string().min(1),
});

const startSchema = z.object({
    userId: z.string().min(1),
    sessionId: z.string().min(1),
    initialContextPayload: contextPayloadSchema.optional(),
    language: z.string().optional(),
    toolBridgeBaseUrl: z.string().optional(),
    welcomeMessage: z.string().max(500).optional(),
    voiceType: z.string().optional(),
    resourceId: z.string().optional(),
    speechRate: z.number().min(-50).max(100).optional(),
});

const stopSchema = z.object({ gatewaySessionId: z.string().uuid() });
const ttsSchema = z.object({
    text: z.string().min(1).max(5000),
    voiceType: z.string().optional(),
    speechRate: z.number().min(-50).max(100).optional(),
});
const ttsStreamPrepareSchema = z.object({
    text: z.string().min(1).max(20000),
    voiceType: z.string().optional(),
    speechRate: z.number().min(-50).max(100).optional(),
});

function firstForwardedHeader(value: string | string[] | undefined): string | undefined {
    const first = Array.isArray(value) ? value[0] : value?.split(',')[0];
    return first?.trim() || undefined;
}

function getPublicBaseUrl(request: FastifyRequest): string {
    if (env.PUBLIC_VOICE_BASE_URL) return env.PUBLIC_VOICE_BASE_URL.replace(/\/+$/, '');
    const protocol = firstForwardedHeader(request.headers['x-forwarded-proto']) || request.protocol;
    const host = firstForwardedHeader(request.headers['x-forwarded-host'])
        || request.headers.host
        || `localhost:${env.PORT}`;
    return `${protocol}://${host}`;
}

export function registerRoutes(app: FastifyInstance) {
    const typed = app.withTypeProvider<ZodTypeProvider>();

    typed.get('/healthz', async () => ({ ok: true, service: 'happy-voice' }));

    typed.post('/v1/voice/session/start', {
        schema: {
            body: startSchema,
            response: {
                200: z.object({
                    allowed: z.boolean(),
                    gatewaySessionId: z.string().uuid(),
                    provider: z.literal('volc-rtc'),
                    appId: z.string(),
                    roomId: z.string(),
                    uid: z.string(),
                    agentUid: z.string(),
                    rtcToken: z.string(),
                    expiresAt: z.string(),
                }),
                401: z.object({ error: z.string(), message: z.string() }),
                500: z.object({ error: z.string(), message: z.string() }),
            },
        },
    }, async (request, reply) => {
        const claims = getAuthClaims(request);
        if (!claims) return rejectUnauthorized(reply);
        const body = startSchema.parse(request.body);
        if (body.userId !== claims.userId || (claims.sessionId && body.sessionId !== claims.sessionId)) {
            return rejectUnauthorized(reply);
        }
        const gatewaySessionId = randomUUID();
        const suffix = randomBytes(6).toString('hex');
        const roomId = `happy_voice_${Date.now()}_${suffix}`;
        const uid = `human_${suffix}`;
        const agentUid = `bot_${suffix}`;
        const now = Date.now();
        const expiresAt = new Date(now + env.RTC_TOKEN_TTL_SECONDS * 1000).toISOString();
        const language = body.language || env.DEFAULT_LANGUAGE;
        const welcomeRaw = body.welcomeMessage || env.AGENT_WELCOME_MESSAGE;
        const welcomeOptions = welcomeRaw.split('|').map((s) => s.trim()).filter(Boolean);
        const welcomeMessage = welcomeOptions.length > 1
            ? welcomeOptions[Math.floor(Math.random() * welcomeOptions.length)]
            : welcomeRaw.trim();

        const systemPrompt = renderPrompt(env.PROMPT_VOICE_AGENT_FILE, {
            language_preference: language,
            app_session_id: body.sessionId,
        });

        const record: VoiceSessionRecord = {
            gatewaySessionId,
            userId: body.userId,
            appSessionId: body.sessionId,
            roomId,
            taskId: roomId,
            uid,
            agentUid,
            language,
            state: 'starting',
            createdAt: new Date(now).toISOString(),
            updatedAt: new Date(now).toISOString(),
            expiresAt,
        };
        sessionStore.set(record);

        try {
            const rtcToken = buildRtcToken({
                appId: env.VOLC_RTC_APP_ID,
                appKey: env.VOLC_RTC_APP_KEY,
                roomId,
                userId: uid,
                ttlSeconds: env.RTC_TOKEN_TTL_SECONDS,
            });

            await startVoiceChat({
                roomId,
                taskId: roomId,
                uid,
                agentUid,
                welcomeMessage,
                systemPrompt,
                voiceType: body.voiceType,
                resourceId: body.resourceId,
                speechRate: body.speechRate,
            });

            sessionStore.markState(gatewaySessionId, 'active');
            logInfo('Voice session started', { gatewaySessionId, roomId, userId: body.userId, appSessionId: body.sessionId });

            return reply.send({
                allowed: true,
                gatewaySessionId,
                provider: 'volc-rtc' as const,
                appId: env.VOLC_RTC_APP_ID,
                roomId,
                uid,
                agentUid,
                rtcToken,
                expiresAt,
            });
        } catch (error) {
            sessionStore.markState(gatewaySessionId, 'error', error instanceof Error ? error.message : String(error));
            logError('Failed to start voice session', { error, gatewaySessionId, roomId });
            return reply.code(500).send({
                error: 'start_failed',
                message: error instanceof Error ? error.message : 'Unknown error',
            });
        }
    });

    typed.post('/v1/voice/session/stop', {
        schema: {
            body: stopSchema,
            response: {
                200: z.object({ success: z.boolean() }),
                401: z.object({ error: z.string(), message: z.string() }),
            },
        },
    }, async (request, reply) => {
        if (!getAuthClaims(request)) return rejectUnauthorized(reply);
        const { gatewaySessionId } = stopSchema.parse(request.body);
        const record = sessionStore.get(gatewaySessionId);
        if (!record) return reply.send({ success: true });
        await stopVoiceChat(record.roomId, record.taskId);
        sessionStore.markState(gatewaySessionId, 'stopped');
        return reply.send({ success: true });
    });

    typed.get('/v1/voice/session/:gatewaySessionId/status', {
        schema: {
            params: z.object({ gatewaySessionId: z.string().uuid() }),
            response: {
                200: z.object({ found: z.boolean(), session: z.any().optional() }),
                401: z.object({ error: z.string(), message: z.string() }),
            },
        },
    }, async (request, reply) => {
        if (!getAuthClaims(request)) return rejectUnauthorized(reply);
        const { gatewaySessionId } = z.object({ gatewaySessionId: z.string().uuid() }).parse(request.params);
        const record = sessionStore.get(gatewaySessionId);
        return reply.send({ found: !!record, session: record });
    });

    typed.post('/v1/voice/tts', {
        schema: {
            body: ttsSchema,
            response: {
                200: z.object({ audioBase64: z.string(), mimeType: z.string() }),
                401: z.object({ error: z.string(), message: z.string() }),
                500: z.object({ error: z.string(), message: z.string() }),
            },
        },
    }, async (request, reply) => {
        if (!getAuthClaims(request)) return rejectUnauthorized(reply);
        const { text, voiceType, speechRate } = ttsSchema.parse(request.body);
        try {
            const result = await synthesize(text, { voiceType, speechRate });
            return reply.send(result);
        } catch (error) {
            logError('TTS synthesis failed', { error, chars: text.length });
            return reply.code(500).send({
                error: 'tts_failed',
                message: error instanceof Error ? error.message : 'Unknown error',
            });
        }
    });

    typed.post('/v1/voice/tts/stream/prepare', {
        schema: {
            body: ttsStreamPrepareSchema,
            response: {
                200: z.object({
                    streamId: z.string(),
                    url: z.string().url(),
                    hlsUrl: z.string().url(),
                    expiresAt: z.string(),
                }),
                401: z.object({ error: z.string(), message: z.string() }),
                429: z.object({ error: z.string(), message: z.string() }),
            },
        },
    }, async (request, reply) => {
        const claims = getAuthClaims(request);
        if (!claims) return rejectUnauthorized(reply);
        const input = ttsStreamPrepareSchema.parse(request.body);
        const prepared = ttsStreamSessionStore.prepare(input, claims.userId);
        if (!prepared) {
            return reply.code(429).send({
                error: 'tts_stream_capacity',
                message: 'Too many active TTS streams.',
            });
        }
        const streamBase = `${getPublicBaseUrl(request)}/v1/voice/tts/stream/${prepared.streamId}`;
        const url = `${streamBase}/audio.mp3`;
        const hlsUrl = `${streamBase}/playlist.m3u8`;
        return reply.send({ ...prepared, url, hlsUrl });
    });

    // HLS Event playlist for iOS AVPlayer: each sealed segment has a fixed byte
    // length, avoiding AVPlayer's mid-playback non-range restart on chunked mp3.
    typed.get('/v1/voice/tts/stream/:streamId/playlist.m3u8', {
        schema: {
            params: z.object({ streamId: z.string().min(1) }),
            querystring: z.object({ from: z.coerce.number().min(0).optional() }),
        },
    }, async (request, reply) => {
        const { streamId } = z.object({ streamId: z.string().min(1) }).parse(request.params);
        const { from } = z.object({ from: z.coerce.number().min(0).optional() }).parse(request.query);
        const startedAt = Date.now();
        const ac = new AbortController();
        const onClose = () => {
            if (!reply.raw.writableEnded) ac.abort();
        };
        reply.raw.once('close', onClose);
        try {
            const result = await ttsStreamSessionStore.waitForHlsPlaylist(streamId, { fromSeconds: from }, ac.signal);
            const ms = Date.now() - startedAt;
            if (result.status !== 'ok') {
                logInfo(`TTS stream hls id=${shortStreamId(streamId)} from=${from ?? 0} rejected=${result.status} ms=${ms}`);
                if (result.status === 'not_found') {
                    return reply.code(404).send({ error: 'not_found', message: 'TTS stream not found.' });
                }
                if (result.status === 'gone') {
                    return reply.code(410).send({ error: 'gone', message: 'TTS stream audio is no longer replayable.' });
                }
                if (result.status === 'failed') {
                    return reply.code(502).send({ error: 'synthesis_failed', message: 'TTS stream synthesis failed.' });
                }
                return;
            }
            if (result.firstRequest || result.ended || (from ?? 0) > 0) {
                logInfo(
                    `TTS stream hls id=${shortStreamId(streamId)} from=${from ?? 0} `
                    + `segs=${result.segmentCount} end=${result.ended} ms=${ms}`,
                );
            }
            return reply
                .header('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8')
                .header('Cache-Control', 'no-store')
                .send(result.playlist);
        } finally {
            reply.raw.off('close', onClose);
        }
    });

    // Immutable Packed Audio MP3 segment (ID3 PRIV timestamp + MPEG frames).
    typed.get('/v1/voice/tts/stream/:streamId/seg/:segmentFile', {
        schema: {
            params: z.object({ streamId: z.string().min(1), segmentFile: z.string().min(1) }),
            querystring: z.object({
                fromFrame: z.coerce.number().int().min(0).optional(),
                originFrame: z.coerce.number().int().min(0).optional(),
            }),
        },
    }, async (request, reply) => {
        const { streamId, segmentFile } = z.object({
            streamId: z.string().min(1),
            segmentFile: z.string().min(1),
        }).parse(request.params);
        const match = segmentFile.match(/^(\d+)\.mp3$/);
        if (!match) {
            return reply.code(404).send({ error: 'not_found', message: 'TTS HLS segment not found.' });
        }
        const index = Number(match[1]);
        const { fromFrame, originFrame } = z.object({
            fromFrame: z.coerce.number().int().min(0).optional(),
            originFrame: z.coerce.number().int().min(0).optional(),
        }).parse(request.query);
        const startedAt = Date.now();
        const rangeHeader = request.headers.range;
        const result = ttsStreamSessionStore.getHlsSegment(streamId, index, {
            fromFrame,
            originFrame,
            range: parseByteRange(rangeHeader),
        });
        if (result.status !== 'ok') {
            logInfo(
                `TTS stream hls-seg id=${shortStreamId(streamId)} seg=${index} `
                + `range=${rangeHeader?.replace(/\s+/g, '').slice(0, 40) || '-'} rejected=${result.status} ms=${Date.now() - startedAt}`,
            );
            if (result.status === 'not_found') {
                return reply.code(404).send({ error: 'not_found', message: 'TTS HLS segment not found.' });
            }
            if (result.status === 'gone') {
                return reply.code(410).send({ error: 'gone', message: 'TTS stream audio is no longer replayable.' });
            }
            return reply.code(416).header('Content-Range', `bytes */${result.length}`).send();
        }
        const statusCode = result.range ? 206 : 200;
        reply
            .code(statusCode)
            .header('Content-Type', 'audio/mpeg')
            .header('Accept-Ranges', 'bytes')
            .header('Cache-Control', 'private, max-age=3600')
            .header('Content-Length', String(result.body.length));
        if (result.range) {
            reply.header('Content-Range', `bytes ${result.range.start}-${result.range.end}/${result.length}`);
        }
        return reply.send(result.body);
    });

    // Capability URL like audio.mp3: a client whose stream dropped asks here
    // whether it was cut short (resume) or simply played to the end.
    typed.get('/v1/voice/tts/stream/:streamId/status', {
        schema: {
            params: z.object({ streamId: z.string().min(1) }),
        },
    }, async (request, reply) => {
        const { streamId } = z.object({ streamId: z.string().min(1) }).parse(request.params);
        const status = ttsStreamSessionStore.status(streamId);
        if (!status) {
            return reply.code(404).send({ error: 'not_found', message: 'TTS stream not found.' });
        }
        return reply.header('Cache-Control', 'no-store').send(status);
    });

    typed.get('/v1/voice/tts/stream/:streamId/audio.mp3', {
        schema: {
            params: z.object({ streamId: z.string().min(1) }),
            querystring: z.object({ from: z.coerce.number().min(0).optional() }),
        },
    }, async (request, reply) => {
        const { streamId } = z.object({ streamId: z.string().min(1) }).parse(request.params);
        const { from } = z.object({ from: z.coerce.number().min(0).optional() }).parse(request.query);
        // One line per request, so a playback that stopped early can be traced
        // to who closed the connection and how much audio went out.
        const startedAt = Date.now();
        const rangeHeader = request.headers.range;
        const logLine = (result: string) => logInfo(
            `TTS stream audio id=${shortStreamId(streamId)} from=${from ?? 0} `
            + `range=${rangeHeader?.replace(/\s+/g, '').slice(0, 40) || '-'} ${result} ms=${Date.now() - startedAt}`,
        );
        let sentBytes = 0;
        let closedBy: 'complete' | 'server' | undefined;
        const subscriber = {
            write: (chunk: Buffer) => {
                sentBytes += chunk.length;
                return reply.raw.write(chunk);
            },
            end: () => {
                closedBy ??= 'complete';
                if (!reply.raw.writableEnded) reply.raw.end();
            },
            destroy: () => {
                closedBy ??= 'server';
                if (!reply.raw.destroyed) reply.raw.destroy();
            },
            once: (event: 'drain', listener: () => void) => reply.raw.once(event, listener),
            off: (event: 'drain', listener: () => void) => reply.raw.off(event, listener),
            get bufferedBytes() {
                return reply.raw.writableLength;
            },
        };
        const subscription = ttsStreamSessionStore.subscribe(streamId, subscriber, {
            fromSeconds: from,
            range: parseByteRange(rangeHeader),
        });
        if (subscription.status !== 'ok') logLine(`rejected=${subscription.status}`);
        if (subscription.status === 'not_found') {
            return reply.code(404).send({ error: 'not_found', message: 'TTS stream not found.' });
        }
        if (subscription.status === 'gone') {
            return reply.code(410).send({ error: 'gone', message: 'TTS stream audio is no longer replayable.' });
        }
        if (subscription.status === 'capacity') {
            return reply.code(429).send({ error: 'too_many_subscribers', message: 'Too many subscribers for this TTS stream.' });
        }
        if (subscription.status === 'range_not_satisfiable') {
            return reply.code(416).header('Content-Range', `bytes */${subscription.length}`).send();
        }

        // Still synthesizing: an open-ended chunked stream that can't serve ranges.
        // Finished: a plain file with a length, which players can range into.
        const { length, range } = subscription;
        const statusCode = range ? 206 : 200;
        reply.hijack();
        reply.raw.writeHead(statusCode, {
            'Content-Type': 'audio/mpeg',
            'Cache-Control': 'no-store',
            ...(length === undefined
                ? { 'Accept-Ranges': 'none', 'Transfer-Encoding': 'chunked' }
                : {
                    'Accept-Ranges': 'bytes',
                    'Content-Length': String(range ? range.end - range.start + 1 : length),
                    ...(range && { 'Content-Range': `bytes ${range.start}-${range.end}/${length}` }),
                }),
        });

        const onClose = () => {
            subscription.unsubscribe();
            logLine(`status=${statusCode} bytes=${sentBytes} close=${closedBy ?? 'client'}`);
        };
        if (reply.raw.destroyed) {
            onClose();
            return;
        }
        reply.raw.once('close', onClose);
    });

    // Legacy SSE endpoint: keep sentence-splitting behavior for old clients.
    typed.post('/v1/voice/tts/stream', {
        schema: { body: ttsSchema },
    }, async (request, reply) => {
        if (!getAuthClaims(request)) return rejectUnauthorized(reply);
        const { text, voiceType, speechRate } = ttsSchema.parse(request.body);

        reply.hijack();
        reply.raw.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            'Access-Control-Allow-Origin': '*',
        });

        const controller = new AbortController();
        reply.raw.on('close', () => controller.abort());

        let seq = 0;
        const sendSentence = async (raw: string) => {
            const s = raw.trim();
            if (!s || controller.signal.aborted) return;
            try {
                const { audioBase64, mimeType } = await synthesize(s, { voiceType, speechRate });
                if (!reply.raw.writableEnded) {
                    reply.raw.write(`data: ${JSON.stringify({ seq: seq++, text: s, audioBase64, mimeType })}\n\n`);
                }
            } catch (error) {
                logError('TTS sentence failed', { error, preview: s.slice(0, 40) });
            }
        };

        const SENTENCE_BOUNDARY = /[。！？!?；;\n]/;
        const MAX_SENTENCE = 60;
        let buf = '';
        const drain = async (final: boolean) => {
            for (;;) {
                const m = buf.match(SENTENCE_BOUNDARY);
                if (m && m.index !== undefined) {
                    const cut = m.index + 1;
                    await sendSentence(buf.slice(0, cut));
                    buf = buf.slice(cut);
                    continue;
                }
                if (buf.length > MAX_SENTENCE) {
                    await sendSentence(buf.slice(0, MAX_SENTENCE));
                    buf = buf.slice(MAX_SENTENCE);
                    continue;
                }
                break;
            }
            if (final && buf.trim()) {
                await sendSentence(buf);
                buf = '';
            }
        };

        try {
            const complete = await cleanForSpeech(text, async (piece) => {
                buf += piece;
                await drain(false);
            }, controller.signal);
            await drain(true);
            // Partial cleaning means truncated audio; signal it instead of a clean EOF.
            if (!complete && !controller.signal.aborted && !reply.raw.writableEnded) {
                reply.raw.write(`data: ${JSON.stringify({ error: 'clean_interrupted' })}\n\n`);
            }
        } finally {
            if (!reply.raw.writableEnded) {
                reply.raw.write('data: [DONE]\n\n');
                reply.raw.end();
            }
        }
    });

    // Clean-only path used before ExternalTextToSpeech.
    typed.post('/v1/voice/clean', {
        schema: {
            body: ttsSchema,
            response: {
                200: z.object({ text: z.string() }),
                401: z.object({ error: z.string(), message: z.string() }),
            },
        },
    }, async (request, reply) => {
        if (!getAuthClaims(request)) return rejectUnauthorized(reply);
        const { text } = ttsSchema.parse(request.body);
        let out = '';
        const ok = await cleanForSpeech(text, (piece) => { out += piece; });
        const speech = ok ? out.trim() : '';
        return reply.send({ text: speech || regexCleanForSpeech(text) });
    });
}
