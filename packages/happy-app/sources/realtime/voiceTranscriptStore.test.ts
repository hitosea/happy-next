import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import {
    clearVoiceTranscript,
    finalizePendingUserSubtitles,
    getVoiceTranscriptSnapshot,
    recordVoiceAnnouncement,
    recordVoiceDebug,
    recordVoiceSessionChange,
    recordVoiceSubtitle,
    recordVoiceToolFinish,
    recordVoiceToolStart,
    reportLocalAudioActivity,
    resetUserSpeaking,
    startVoiceTranscript,
} from './voiceTranscriptStore';

describe('voiceTranscriptStore', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-14T10:00:00.000Z'));
        clearVoiceTranscript();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('coalesces interim user subtitles into one bubble and computes bot response latency', () => {
        startVoiceTranscript('sess-1', 'Session One');

        recordVoiceSubtitle(
            { userId: 'human', text: '帮我', definite: false, paragraph: false, roundId: 1 },
            'user',
            { sessionId: 'sess-1', sessionName: 'Session One' },
        );
        recordVoiceSubtitle(
            { userId: 'human', text: '帮我查一下状态', definite: true, paragraph: true, roundId: 1 },
            'user',
            { sessionId: 'sess-1', sessionName: 'Session One' },
        );

        vi.advanceTimersByTime(1250);
        recordVoiceSubtitle(
            { userId: 'bot', text: '好的，', definite: true, paragraph: false, roundId: 2 },
            'bot',
            { sessionId: 'sess-1', sessionName: 'Session One' },
        );
        recordVoiceSubtitle(
            { userId: 'bot', text: '当前会话在线。', definite: true, paragraph: true, roundId: 2 },
            'bot',
            { sessionId: 'sess-1', sessionName: 'Session One' },
        );

        const { events } = getVoiceTranscriptSnapshot();
        expect(events.map((e) => e.kind)).toEqual(['session', 'user', 'bot']);
        expect(events[1]).toMatchObject({ kind: 'user', text: '帮我查一下状态', interim: false });
        expect(events[2]).toMatchObject({
            kind: 'bot',
            text: '好的，当前会话在线。',
            interim: false,
            latencyMs: 1250,
        });
    });

    it('suppresses duplicate bot subtitle echo right after an app ExternalTextToSpeech announcement', () => {
        startVoiceTranscript('sess-1', 'Session One');
        recordVoiceAnnouncement({
            announceKind: 'ready',
            text: 'Happy 说：已经修好了。',
            sessionId: 'sess-1',
            sessionName: 'Session One',
            chunks: 1,
        });

        vi.advanceTimersByTime(600);
        recordVoiceSubtitle(
            { userId: 'bot', text: 'Happy 说：已经修好了。', definite: true, paragraph: true, roundId: 5 },
            'bot',
            { sessionId: 'sess-1', sessionName: 'Session One' },
        );

        const { events } = getVoiceTranscriptSnapshot();
        expect(events.filter((e) => e.kind === 'announce')).toHaveLength(1);
        expect(events.filter((e) => e.kind === 'bot')).toHaveLength(0);
    });

    it('tracks tool call lifecycle with args, bound session, duration and result', () => {
        startVoiceTranscript('sess-1', 'Session One');
        const id = recordVoiceToolStart({
            callId: 'tc-1',
            toolName: 'switchSession',
            args: { sessionId: 'sess-2' },
            sessionId: 'sess-1',
            sessionName: 'Session One',
        });

        recordVoiceToolFinish(id, {
            status: 'ok',
            result: 'Switched to session "Session Two".',
            durationMs: 42,
        });
        recordVoiceSessionChange('sess-2', 'Session Two', 'switched');
        // Duplicate consecutive divider for same session is skipped
        recordVoiceSessionChange('sess-2', 'Session Two', 'focused');
        recordVoiceDebug('tool switchSession ok');

        const { events } = getVoiceTranscriptSnapshot();
        const tool = events.find((e) => e.kind === 'tool');
        expect(tool).toMatchObject({
            kind: 'tool',
            toolName: 'switchSession',
            status: 'ok',
            durationMs: 42,
            sessionName: 'Session One',
            result: 'Switched to session "Session Two".',
        });
        expect(events.filter((e) => e.kind === 'session')).toHaveLength(2);
    });

    it('tracks isUserRecognizing during interim user ASR and clears on finalizePendingUserSubtitles', () => {
        startVoiceTranscript('sess-1', 'Session One');
        expect(getVoiceTranscriptSnapshot().isUserRecognizing).toBe(false);

        recordVoiceSubtitle(
            { userId: 'human', text: '这个会话最后说的是什么', definite: false, paragraph: false, roundId: 4 },
            'user',
            { sessionId: 'sess-1', sessionName: 'Session One' },
        );
        expect(getVoiceTranscriptSnapshot().isUserRecognizing).toBe(true);

        // Even if debug logs arrive meanwhile, recognizing stays true until finalized
        recordVoiceDebug('subv user def=false para=false');
        expect(getVoiceTranscriptSnapshot().isUserRecognizing).toBe(true);

        finalizePendingUserSubtitles();
        const snap = getVoiceTranscriptSnapshot();
        expect(snap.isUserRecognizing).toBe(false);
        const userEv = snap.events.find((e) => e.kind === 'user');
        expect(userEv).toMatchObject({ kind: 'user', interim: false });
    });

    it('tracks local user speech activity with immediate activation, release debounce, and immediate reset', () => {
        startVoiceTranscript('sess-1', 'Session One');
        expect(getVoiceTranscriptSnapshot().isUserSpeaking).toBe(false);

        reportLocalAudioActivity(true);
        expect(getVoiceTranscriptSnapshot().isUserSpeaking).toBe(true);

        // Brief silence does not clear immediately (prevents flicker between syllables)
        reportLocalAudioActivity(false);
        vi.advanceTimersByTime(200);
        expect(getVoiceTranscriptSnapshot().isUserSpeaking).toBe(true);

        // Speech resuming cancels the pending release
        reportLocalAudioActivity(true);
        vi.advanceTimersByTime(300);
        expect(getVoiceTranscriptSnapshot().isUserSpeaking).toBe(true);

        // Sustained silence clears after release window
        reportLocalAudioActivity(false);
        vi.advanceTimersByTime(350);
        expect(getVoiceTranscriptSnapshot().isUserSpeaking).toBe(false);

        // resetUserSpeaking clears immediately without waiting for debounce
        reportLocalAudioActivity(true);
        expect(getVoiceTranscriptSnapshot().isUserSpeaking).toBe(true);
        resetUserSpeaking();
        expect(getVoiceTranscriptSnapshot().isUserSpeaking).toBe(false);
    });
});
