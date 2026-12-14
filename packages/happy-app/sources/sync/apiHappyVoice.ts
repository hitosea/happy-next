import { getHappyVoiceGatewayUrl } from './voiceConfig';
import { TokenStorage } from '@/auth/tokenStorage';
import { getServerUrl } from './serverConfig';
import { storage } from './storage';
import { cleanForSpeech } from '@/realtime/happyVoiceProtocol';
import { findVoiceByType } from '@/constants/Voices';
import type { HappyVoiceContextPayload } from '@/realtime/HappyVoiceContextSerializer';

/**
 * Read the user's voice/speech-rate preferences from synced settings and resolve
 * the gateway request fields. When no voice is selected (or a legacy 2.0 voice
 * id is no longer in the 3.0 catalog), voiceType is left undefined so the
 * gateway falls back to its default 3.0 voice. speechRate is omitted when 0.
 */
function getVoicePrefs(): { voiceType?: string; speechRate?: number } {
    const settings = storage.getState().settings;
    const voice = findVoiceByType(settings.voiceAssistantVoice);
    const speechRate = settings.voiceAssistantSpeechRate;
    return {
        voiceType: voice?.voiceType,
        speechRate: speechRate && speechRate !== 0 ? speechRate : undefined,
    };
}

export interface HappyVoiceStartResponse {
    allowed: boolean;
    gatewaySessionId: string;
    /** 'volc-rtc' for the Volcano Engine gateway. */
    provider: 'volc-rtc';
    /** Volcano RTC application id. */
    appId: string;
    /** RTC room id to join. */
    roomId: string;
    /** Human participant RTC uid. */
    uid: string;
    /** AIGC agent (bot) RTC uid — target for control messages. */
    agentUid: string;
    /** RTC join token (AppId + AppKey). */
    rtcToken: string;
    expiresAt: string;
}

interface VoiceAuthTokenResponse {
    voiceBaseUrl: string;
    token: string;
    expiresAt: string;
}

const VOICE_TOKEN_REFRESH_BUFFER_MS = 30_000;

let cachedVoiceAuth: { cacheKey: string; auth: VoiceAuthTokenResponse; expiresAtMs: number } | null = null;
let inflightVoiceAuth: { cacheKey: string; promise: Promise<VoiceAuthTokenResponse> } | null = null;

/** Clear the cached session-less voice gateway auth token (e.g. after 401 or in tests). */
export function clearVoiceAuthTokenCache(): void {
    cachedVoiceAuth = null;
    inflightVoiceAuth = null;
}

async function fetchVoiceAuthToken(
    serverUrl: string,
    authToken: string,
    sessionId?: string,
    signal?: AbortSignal,
): Promise<VoiceAuthTokenResponse> {
    const response = await fetch(`${serverUrl}/v1/voice/token`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${authToken}`,
        },
        body: JSON.stringify(sessionId ? { sessionId } : {}),
        signal,
    });

    if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Failed to get voice token: ${response.status} ${errorText}`);
    }

    return await response.json();
}

async function getVoiceAuthToken(
    sessionId?: string,
    options?: { forceRefresh?: boolean; signal?: AbortSignal },
): Promise<VoiceAuthTokenResponse> {
    const credentials = await TokenStorage.getCredentials();
    if (!credentials) {
        throw new Error('Not authenticated');
    }

    const serverUrl = getServerUrl();
    if (sessionId) {
        return await fetchVoiceAuthToken(serverUrl, credentials.token, sessionId, options?.signal);
    }

    const cacheKey = `${serverUrl}::${credentials.token}`;
    if (!options?.forceRefresh && cachedVoiceAuth && cachedVoiceAuth.cacheKey === cacheKey) {
        if (Date.now() + VOICE_TOKEN_REFRESH_BUFFER_MS < cachedVoiceAuth.expiresAtMs) {
            return cachedVoiceAuth.auth;
        }
    }

    if (!options?.forceRefresh && inflightVoiceAuth && inflightVoiceAuth.cacheKey === cacheKey) {
        return await inflightVoiceAuth.promise;
    }

    const promise = fetchVoiceAuthToken(serverUrl, credentials.token, undefined, options?.signal)
        .then((auth) => {
            const expiresAtMs = Date.parse(auth.expiresAt);
            if (Number.isFinite(expiresAtMs)) {
                cachedVoiceAuth = { cacheKey, auth, expiresAtMs };
            }
            return auth;
        })
        .finally(() => {
            if (inflightVoiceAuth?.promise === promise) {
                inflightVoiceAuth = null;
            }
        });

    inflightVoiceAuth = { cacheKey, promise };
    return await promise;
}

function getVoiceGatewayUrlFromAuth(auth: VoiceAuthTokenResponse) {
    const baseUrl = auth.voiceBaseUrl || getHappyVoiceGatewayUrl();
    if (!baseUrl) {
        throw new Error('voiceBaseUrl is not configured');
    }
    return baseUrl.replace(/\/+$/, '');
}

function getVoiceGatewayHeaders(auth: VoiceAuthTokenResponse) {
    return {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${auth.token}`,
    };
}

/**
 * POST JSON to the voice gateway using the cached session-less auth token,
 * transparently refreshing once on 401 so long calls never fail stop/clean.
 */
async function postVoiceGatewayWithAuthRetry(
    path: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
): Promise<Response> {
    let voiceAuth = await getVoiceAuthToken(undefined, { signal });
    let response = await fetch(`${getVoiceGatewayUrlFromAuth(voiceAuth)}${path}`, {
        method: 'POST',
        headers: getVoiceGatewayHeaders(voiceAuth),
        body: JSON.stringify(body),
        signal,
    });
    if (response.status === 401) {
        clearVoiceAuthTokenCache();
        voiceAuth = await getVoiceAuthToken(undefined, { forceRefresh: true, signal });
        response = await fetch(`${getVoiceGatewayUrlFromAuth(voiceAuth)}${path}`, {
            method: 'POST',
            headers: getVoiceGatewayHeaders(voiceAuth),
            body: JSON.stringify(body),
            signal,
        });
    }
    return response;
}

export async function startHappyVoiceSession(
    sessionId: string,
    initialContextPayload?: HappyVoiceContextPayload,
    language?: string,
    welcomeMessage?: string,
): Promise<HappyVoiceStartResponse> {
    const userId = storage.getState().profile.id;
    if (!userId) {
        throw new Error('profile.id is missing');
    }

    const toolBridgeBaseUrl = process.env.EXPO_PUBLIC_VOICE_TOOL_BRIDGE_BASE_URL || getServerUrl();
    const voicePrefs = getVoicePrefs();

    const voiceAuth = await getVoiceAuthToken(sessionId);
    const response = await fetch(`${getVoiceGatewayUrlFromAuth(voiceAuth)}/v1/voice/session/start`, {
        method: 'POST',
        headers: getVoiceGatewayHeaders(voiceAuth),
        body: JSON.stringify({
            userId,
            sessionId,
            initialContextPayload,
            language,
            toolBridgeBaseUrl,
            welcomeMessage,
            ...voicePrefs,
        }),
    });

    if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Failed to start voice session: ${response.status} ${errorText}`);
    }

    return await response.json();
}

export async function stopHappyVoiceSession(gatewaySessionId: string): Promise<void> {
    const response = await postVoiceGatewayWithAuthRetry('/v1/voice/session/stop', { gatewaySessionId });

    if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Failed to stop voice session: ${response.status} ${errorText}`);
    }
}

// NOTE: mid-session text/context injection now happens client-side over RTC
// control messages (see HappyVoiceSession.web.tsx), so the gateway no longer
// exposes /session/text or /session/context.

/**
 * Prepare "read message aloud": the gateway LLM-cleans the text and returns
 * capability URLs for the synthesized audio — a chunked audio/mpeg stream
 * (`url`) and an HLS Event playlist (`hlsUrl`) for iOS AVPlayer. Both embed
 * their own token so players GET them directly with no extra headers.
 */
export async function prepareSpeechStream(text: string, signal?: AbortSignal): Promise<{ url: string; hlsUrl?: string }> {
    const { voiceType, speechRate } = getVoicePrefs();
    const t0 = Date.now();
    let voiceAuth = await getVoiceAuthToken(undefined, { signal });
    const t1 = Date.now();
    let response = await fetch(`${getVoiceGatewayUrlFromAuth(voiceAuth)}/v1/voice/tts/stream/prepare`, {
        method: 'POST',
        headers: getVoiceGatewayHeaders(voiceAuth),
        body: JSON.stringify({ text, voiceType, speechRate }),
        signal,
    });
    if (response.status === 401) {
        clearVoiceAuthTokenCache();
        voiceAuth = await getVoiceAuthToken(undefined, { forceRefresh: true, signal });
        response = await fetch(`${getVoiceGatewayUrlFromAuth(voiceAuth)}/v1/voice/tts/stream/prepare`, {
            method: 'POST',
            headers: getVoiceGatewayHeaders(voiceAuth),
            body: JSON.stringify({ text, voiceType, speechRate }),
            signal,
        });
    }
    if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Failed to prepare speech stream: ${response.status} ${errorText}`);
    }
    const data = (await response.json()) as { streamId: string; url: string; hlsUrl?: string; expiresAt: string };
    // Latency tracing; pairs with the gateway's "TTS stream timing" line.
    console.log(`[tts] prepared: token=${t1 - t0}ms prepare=${Date.now() - t1}ms`);
    return { url: data.url, hlsUrl: data.hlsUrl };
}

export interface SpeechStreamStatus {
    state: 'pending' | 'running' | 'complete' | 'failed';
    /** Seconds of audio synthesized so far (the total once complete/failed). */
    durationSeconds: number;
    /** Whether the stream can still be replayed or resumed. */
    replayable: boolean;
}

/** Audio URL of a prepared stream, resumed `fromSeconds` in (0 = from the start). */
export function speechStreamUrlFrom(audioUrl: string, fromSeconds: number): string {
    if (!(fromSeconds > 0)) return audioUrl;
    return `${audioUrl}${audioUrl.includes('?') ? '&' : '?'}from=${fromSeconds.toFixed(3)}`;
}

/**
 * Status of a prepared stream, addressed by its capability audio URL.
 * Resolves null once the gateway no longer knows the stream; throws on
 * network errors so the caller can retry.
 */
export async function fetchSpeechStreamStatus(audioUrl: string, signal?: AbortSignal): Promise<SpeechStreamStatus | null> {
    const statusUrl = audioUrl.replace(/\/(?:audio\.mp3|playlist\.m3u8)(\?.*)?$/, '/status');
    const response = await fetch(statusUrl, { signal });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Failed to fetch speech stream status: ${response.status}`);
    return (await response.json()) as SpeechStreamStatus;
}

// Keep safely under happy-voice `/v1/voice/clean` schema cap (5000 chars) so
// long replies still get LLM-cleaned instead of hitting 400 and degrading to regex.
const MAX_CLEAN_SPEECH_INPUT_CHARS = 4800;

/**
 * LLM-clean text for speech via the gateway (regex fallback). Used by the in-call
 * "announce Happy's reply" path before handing text to ExternalTextToSpeech.
 * Always resolves to speakable text — falls back to client-side regex on any error.
 */
export async function cleanSpeechText(text: string): Promise<string> {
    const trimmedInput = text.length > MAX_CLEAN_SPEECH_INPUT_CHARS
        ? text.slice(0, MAX_CLEAN_SPEECH_INPUT_CHARS)
        : text;
    try {
        const response = await postVoiceGatewayWithAuthRetry('/v1/voice/clean', { text: trimmedInput });
        if (!response.ok) {
            throw new Error(`Failed to clean speech: ${response.status}`);
        }
        const data = (await response.json()) as { text?: string };
        return (data.text && data.text.trim()) || cleanForSpeech(trimmedInput);
    } catch {
        return cleanForSpeech(trimmedInput);
    }
}
