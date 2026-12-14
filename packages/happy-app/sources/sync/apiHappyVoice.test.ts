import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockGetCredentials = vi.fn();
const mockGetServerUrl = vi.fn();

vi.mock('@/auth/tokenStorage', () => ({
    TokenStorage: { getCredentials: (...args: unknown[]) => mockGetCredentials(...args) },
}));
vi.mock('./serverConfig', () => ({
    getServerUrl: () => mockGetServerUrl(),
}));
vi.mock('./voiceConfig', () => ({
    getHappyVoiceGatewayUrl: () => 'https://voice.example.com',
}));
vi.mock('./storage', () => ({
    storage: {
        getState: () => ({
            profile: { id: 'user-1' },
            settings: { voiceAssistantVoice: null, voiceAssistantSpeechRate: 0 },
        }),
    },
}));
vi.mock('@/constants/Voices', () => ({
    findVoiceByType: () => undefined,
}));
vi.mock('@/realtime/happyVoiceProtocol', () => ({
    cleanForSpeech: (t: string) => t,
}));

import { clearVoiceAuthTokenCache, prepareSpeechStream, stopHappyVoiceSession, cleanSpeechText } from './apiHappyVoice';

function jsonResponse(body: unknown, status = 200): Response {
    return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
        text: async () => JSON.stringify(body),
    } as unknown as Response;
}

const fetchMock = vi.fn();

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-04T00:00:00.000Z'));
    clearVoiceAuthTokenCache();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    mockGetServerUrl.mockReturnValue('https://api.example.com');
    mockGetCredentials.mockResolvedValue({ token: 'auth-token-1', secret: 's' });
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('apiHappyVoice voice token cache', () => {
    it('caches the session-less voice token across prepareSpeechStream calls', async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse({
                voiceBaseUrl: 'https://voice.example.com',
                token: 'voice-jwt-1',
                expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            }))
            .mockResolvedValueOnce(jsonResponse({
                streamId: 's1',
                url: 'https://voice.example.com/v1/voice/tts/stream/s1/audio.mp3',
                hlsUrl: 'https://voice.example.com/v1/voice/tts/stream/s1/playlist.m3u8',
                expiresAt: new Date(Date.now() + 600_000).toISOString(),
            }))
            .mockResolvedValueOnce(jsonResponse({
                streamId: 's2',
                url: 'https://voice.example.com/v1/voice/tts/stream/s2/audio.mp3',
                hlsUrl: 'https://voice.example.com/v1/voice/tts/stream/s2/playlist.m3u8',
                expiresAt: new Date(Date.now() + 600_000).toISOString(),
            }));

        await prepareSpeechStream('first');
        await prepareSpeechStream('second');

        expect(fetchMock).toHaveBeenCalledTimes(3);
        expect(fetchMock.mock.calls[0][0]).toBe('https://api.example.com/v1/voice/token');
        expect(fetchMock.mock.calls[1][0]).toBe('https://voice.example.com/v1/voice/tts/stream/prepare');
        expect(fetchMock.mock.calls[2][0]).toBe('https://voice.example.com/v1/voice/tts/stream/prepare');
    });

    it('refreshes the cached voice token when within the 30s expiry buffer', async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse({
                voiceBaseUrl: 'https://voice.example.com',
                token: 'voice-jwt-1',
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
            }))
            .mockResolvedValueOnce(jsonResponse({ streamId: 's1', url: 'u1', expiresAt: '2026-12-04T01:00:00.000Z' }))
            .mockResolvedValueOnce(jsonResponse({
                voiceBaseUrl: 'https://voice.example.com',
                token: 'voice-jwt-2',
                expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            }))
            .mockResolvedValueOnce(jsonResponse({ streamId: 's2', url: 'u2', expiresAt: '2026-12-04T01:00:00.000Z' }));

        await prepareSpeechStream('first');
        vi.advanceTimersByTime(31_000);
        await prepareSpeechStream('second');

        expect(fetchMock).toHaveBeenCalledTimes(4);
        expect(fetchMock.mock.calls[2][0]).toBe('https://api.example.com/v1/voice/token');
        expect(fetchMock.mock.calls[3][1].headers.Authorization).toBe('Bearer voice-jwt-2');
    });

    it('clears cache and retries once when prepare returns 401', async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse({
                voiceBaseUrl: 'https://voice.example.com',
                token: 'stale-jwt',
                expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            }))
            .mockResolvedValueOnce(jsonResponse({ error: 'unauthorized' }, 401))
            .mockResolvedValueOnce(jsonResponse({
                voiceBaseUrl: 'https://voice.example.com',
                token: 'fresh-jwt',
                expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            }))
            .mockResolvedValueOnce(jsonResponse({ streamId: 's1', url: 'u1', hlsUrl: 'h1', expiresAt: '2026-12-04T01:00:00.000Z' }));

        const res = await prepareSpeechStream('hello');
        expect(res).toEqual({ url: 'u1', hlsUrl: 'h1' });
        expect(fetchMock).toHaveBeenCalledTimes(4);
        expect(fetchMock.mock.calls[3][1].headers.Authorization).toBe('Bearer fresh-jwt');
    });

    it('does not reuse cached token after account credentials change', async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse({
                voiceBaseUrl: 'https://voice.example.com',
                token: 'user1-jwt',
                expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            }))
            .mockResolvedValueOnce(jsonResponse({ streamId: 's1', url: 'u1', expiresAt: '2026-12-04T01:00:00.000Z' }))
            .mockResolvedValueOnce(jsonResponse({
                voiceBaseUrl: 'https://voice.example.com',
                token: 'user2-jwt',
                expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            }))
            .mockResolvedValueOnce(jsonResponse({ streamId: 's2', url: 'u2', expiresAt: '2026-12-04T01:00:00.000Z' }));

        await prepareSpeechStream('first');
        mockGetCredentials.mockResolvedValue({ token: 'auth-token-2', secret: 's2' });
        await prepareSpeechStream('second');

        expect(fetchMock).toHaveBeenCalledTimes(4);
        expect(fetchMock.mock.calls[3][1].headers.Authorization).toBe('Bearer user2-jwt');
    });

    it('retries stopHappyVoiceSession once on 401 with a refreshed token', async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse({
                voiceBaseUrl: 'https://voice.example.com',
                token: 'stale-jwt',
                expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            }))
            .mockResolvedValueOnce(jsonResponse({ error: 'unauthorized' }, 401))
            .mockResolvedValueOnce(jsonResponse({
                voiceBaseUrl: 'https://voice.example.com',
                token: 'fresh-jwt',
                expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            }))
            .mockResolvedValueOnce(jsonResponse({ success: true }));

        await stopHappyVoiceSession('gw-1');
        expect(fetchMock).toHaveBeenCalledTimes(4);
        expect(fetchMock.mock.calls[3][0]).toBe('https://voice.example.com/v1/voice/session/stop');
        expect(fetchMock.mock.calls[3][1].headers.Authorization).toBe('Bearer fresh-jwt');
    });

    it('caps cleanSpeechText input at 4800 chars and retries on 401', async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse({
                voiceBaseUrl: 'https://voice.example.com',
                token: 'stale-jwt',
                expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            }))
            .mockResolvedValueOnce(jsonResponse({ error: 'unauthorized' }, 401))
            .mockResolvedValueOnce(jsonResponse({
                voiceBaseUrl: 'https://voice.example.com',
                token: 'fresh-jwt',
                expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            }))
            .mockResolvedValueOnce(jsonResponse({ text: 'cleaned output' }));

        const huge = '你'.repeat(6000);
        const result = await cleanSpeechText(huge);
        expect(result).toBe('cleaned output');
        const sentBody = JSON.parse(fetchMock.mock.calls[3][1].body as string);
        expect(sentBody.text.length).toBe(4800);
    });
});
