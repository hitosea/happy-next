import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Message } from '@/sync/typesMessage';
import { buildAgentCommand } from './happyVoiceProtocol';

const mockState: {
    sessionMessages: Record<string, { messages: Message[] }>;
    sessions: Record<string, any>;
} = {
    sessionMessages: {},
    sessions: {},
};

let mockCurrentSessionId: string | null = 'sess-1';
let mockSessionVersion = 1;
let mockVoiceStarted = true;
const mockCleanSpeechText = vi.fn(async (text: string) => text);

vi.mock('@/sync/storage', () => ({
    storage: {
        getState: () => mockState,
    },
    getSession: (id: string) => mockState.sessions[id] ?? null,
}));

vi.mock('@/sync/apiHappyVoice', () => ({
    cleanSpeechText: (text: string) => mockCleanSpeechText(text),
}));

vi.mock('@/sync/voiceConfig', () => ({
    happySaysPhrase: (text: string) => `Happy 说：${text}`,
    happyWantsToolPhrase: (tool: string) => `Happy 想使用 ${tool}，要允许吗？`,
    happyNeedsPermissionPhrase: () => 'Happy 需要权限，要允许吗？',
    backgroundSessionNeedsPermissionPhrase: (name?: string) =>
        name ? `后台会话 ${name} 需要权限，请切过去处理。` : '有后台会话需要权限，请切过去处理。',
}));

vi.mock('@/utils/sessionUtils', () => ({
    getSessionName: (session: any) => session?.metadata?.summary?.text ?? 'Untitled',
}));

vi.mock('./RealtimeSession', () => ({
    getCurrentRealtimeSessionId: () => mockCurrentSessionId,
    getSessionVersion: () => mockSessionVersion,
    isVoiceSessionStarted: () => mockVoiceStarted,
}));

import {
    findLatestTurnAgentReply,
    handleHappyVoiceNotify,
    notifySessionHistoryLoaded,
    notifySessionMessagesUpdated,
    resetHappyVoiceRelay,
    seedAnnouncedMessageBaseline,
} from './happyVoiceRelay';

function agentMsg(id: string, text: string, createdAt: number): Message {
    return { kind: 'agent-text', id, localId: null, createdAt, text, isThinking: false };
}

function userMsg(id: string, text: string, createdAt: number): Message {
    return { kind: 'user-text', id, localId: null, createdAt, text };
}

describe('happyVoiceRelay', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        mockState.sessionMessages = {};
        mockState.sessions = {
            'sess-1': { id: 'sess-1', metadata: { summary: { text: 'Main Session' } } },
            'sess-2': { id: 'sess-2', metadata: { summary: { text: 'Other Session' } } },
        };
        mockCurrentSessionId = 'sess-1';
        mockSessionVersion = 1;
        mockVoiceStarted = true;
        mockCleanSpeechText.mockReset();
        mockCleanSpeechText.mockImplementation(async (text: string) => text);
        resetHappyVoiceRelay();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('findLatestTurnAgentReply stops at user-text so previous turns are never returned', () => {
        const messages = [
            userMsg('u2', 'next question', 300),
            agentMsg('a1', 'old answer', 200),
            userMsg('u1', 'first question', 100),
        ];
        expect(findLatestTurnAgentReply(messages)).toBeNull();
    });

    it('announces new agent reply on ready and does not repeat on duplicate ready', async () => {
        mockState.sessionMessages['sess-1'] = {
            messages: [agentMsg('a1', 'old reply', 100)],
        };
        resetHappyVoiceRelay('sess-1');

        const send = vi.fn();
        // Historical message should NOT be announced on a stray ready
        handleHappyVoiceNotify('[[hv-notify:ready]]{"sessionId":"sess-1"}', 1, send);
        await vi.advanceTimersByTimeAsync(0);
        expect(send).not.toHaveBeenCalled();

        // New turn arrives
        mockState.sessionMessages['sess-1'] = {
            messages: [
                agentMsg('a2', 'fresh reply', 300),
                userMsg('u2', 'new question', 200),
                agentMsg('a1', 'old reply', 100),
            ],
        };
        handleHappyVoiceNotify('[[hv-notify:ready]]{"sessionId":"sess-1"}', 1, send);
        await vi.advanceTimersByTimeAsync(0);
        expect(send).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledWith('ExternalTextToSpeech', 'Happy 说：fresh reply');

        // Duplicate ready must NOT repeat fresh reply
        handleHappyVoiceNotify('[[hv-notify:ready]]{"sessionId":"sess-1"}', 1, send);
        await vi.advanceTimersByTimeAsync(0);
        expect(send).toHaveBeenCalledTimes(1);
    });

    it('handles Socket.IO ready racing ahead of HTTP outbox without re-reading previous reply', async () => {
        mockState.sessionMessages['sess-1'] = {
            messages: [
                userMsg('u2', 'follow up', 200),
                agentMsg('a1', 'previous answer', 100),
            ],
        };
        resetHappyVoiceRelay('sess-1');

        const send = vi.fn();
        // Ready arrives first while a2 is still in HTTP outbox
        handleHappyVoiceNotify('[[hv-notify:ready]]{"sessionId":"sess-1"}', 1, send);
        await vi.advanceTimersByTimeAsync(0);
        expect(send).not.toHaveBeenCalled();

        // 300ms later, a2 lands in storage and triggers notifySessionMessagesUpdated
        await vi.advanceTimersByTimeAsync(300);
        mockState.sessionMessages['sess-1'] = {
            messages: [
                agentMsg('a2', 'brand new answer', 300),
                userMsg('u2', 'follow up', 200),
                agentMsg('a1', 'previous answer', 100),
            ],
        };
        notifySessionMessagesUpdated('sess-1');
        await vi.advanceTimersByTimeAsync(0);

        expect(send).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledWith('ExternalTextToSpeech', 'Happy 说：brand new answer');
    });

    it('ignores ready events from unrelated background sessions so bound session reply is never replayed', async () => {
        mockState.sessionMessages['sess-1'] = {
            messages: [agentMsg('a1', 'main reply', 100)],
        };
        mockState.sessionMessages['sess-2'] = {
            messages: [agentMsg('b1', 'other reply', 200)],
        };
        resetHappyVoiceRelay('sess-1');

        const send = vi.fn();
        handleHappyVoiceNotify('[[hv-notify:ready]]{"sessionId":"sess-2"}', 1, send);
        await vi.advanceTimersByTimeAsync(0);
        expect(send).not.toHaveBeenCalled();
    });

    it('drops stale async cleanSpeechText result if session restarted mid-clean', async () => {
        let resolveClean!: (v: string) => void;
        mockCleanSpeechText.mockImplementationOnce(
            () => new Promise<string>((r) => { resolveClean = r; }),
        );
        mockState.sessionMessages['sess-1'] = {
            messages: [agentMsg('a2', 'new reply', 200), userMsg('u2', 'hi', 150)],
        };

        const send = vi.fn();
        handleHappyVoiceNotify('[[hv-notify:ready]]{"sessionId":"sess-1"}', 1, send);

        // User stops & restarts voice session while cleaning is still in flight
        mockSessionVersion = 2;
        resetHappyVoiceRelay('sess-1');
        resolveClean('cleaned stale text');
        await vi.advanceTimersByTimeAsync(0);

        expect(send).not.toHaveBeenCalled();
    });

    it('splits long Chinese replies into multiple RTC-safe chunks without 980-byte cutoff', async () => {
        const longChinese = '这是一段很长的中文测试内容，用来验证语音助手在播报长回复时能够按照标点自动分段，而不是被单帧字节上限硬截断。'.repeat(12);
        mockState.sessionMessages['sess-1'] = {
            messages: [agentMsg('a2', longChinese, 200)],
        };

        const send = vi.fn();
        handleHappyVoiceNotify('[[hv-notify:ready]]{"sessionId":"sess-1"}', 1, send);
        await vi.advanceTimersByTimeAsync(0);

        expect(send.mock.calls.length).toBeGreaterThan(1);
        for (const [cmd, chunk] of send.mock.calls) {
            expect(cmd).toBe('ExternalTextToSpeech');
            const encoded = buildAgentCommand(cmd, chunk);
            expect(encoded.byteLength).toBeLessThanOrEqual(980 + 8);
        }
    });

    it('preserves underscored/MCP tool names and distinguishes background permission requests', () => {
        const send = vi.fn();
        handleHappyVoiceNotify(
            '[[hv-notify:permission]]{"sessionId":"sess-1","toolName":"mcp__happy__send_file"}',
            1,
            send,
        );
        expect(send).toHaveBeenLastCalledWith(
            'ExternalTextToSpeech',
            'Happy 想使用 mcp__happy__send_file，要允许吗？',
        );

        handleHappyVoiceNotify(
            '[[hv-notify:permission]]{"sessionId":"sess-2","toolName":"Bash"}',
            1,
            send,
        );
        expect(send).toHaveBeenLastCalledWith(
            'ExternalTextToSpeech',
            '后台会话 Other Session 需要权限，请切过去处理。',
        );
    });

    it('seedAnnouncedMessageBaseline does not overwrite an existing tracked id unless forced', () => {
        mockState.sessionMessages['sess-1'] = {
            messages: [agentMsg('a1', 'first', 100)],
        };
        resetHappyVoiceRelay('sess-1');

        mockState.sessionMessages['sess-1'] = {
            messages: [agentMsg('a2', 'second', 200), agentMsg('a1', 'first', 100)],
        };
        // Non-forced seed (e.g. re-entering same session) must NOT hide unannounced a2
        seedAnnouncedMessageBaseline('sess-1');

        const send = vi.fn();
        handleHappyVoiceNotify('[[hv-notify:ready]]{"sessionId":"sess-1"}', 1, send);
        expect(mockCleanSpeechText).toHaveBeenCalledWith('second');
    });

    it('notifySessionHistoryLoaded seeds baseline so switching to an unloaded session never auto-plays old history', async () => {
        // User switches to sess-2 before its messages have loaded
        mockCurrentSessionId = 'sess-2';
        seedAnnouncedMessageBaseline('sess-2'); // empty storage right now

        // History finishes loading with an older assistant message
        mockState.sessionMessages['sess-2'] = {
            messages: [agentMsg('hist-1', 'old session 2 reply', 50)],
        };
        notifySessionHistoryLoaded('sess-2');

        const send = vi.fn();
        // Even if a stray ready arrives afterwards, hist-1 is now baselined and must not speak
        handleHappyVoiceNotify('[[hv-notify:ready]]{"sessionId":"sess-2"}', 1, send);
        await vi.advanceTimersByTimeAsync(0);
        expect(send).not.toHaveBeenCalled();
    });

    it('notifySessionHistoryLoaded fulfills an actively waiting live ready event', async () => {
        mockState.sessionMessages['sess-1'] = {
            messages: [userMsg('u2', 'question', 200), agentMsg('a1', 'old', 100)],
        };
        resetHappyVoiceRelay('sess-1');

        const send = vi.fn();
        handleHappyVoiceNotify('[[hv-notify:ready]]{"sessionId":"sess-1"}', 1, send);
        await vi.advanceTimersByTimeAsync(0);
        expect(send).not.toHaveBeenCalled();

        // Catch-up HTTP fetch brings in the new reply while pendingReady is active
        mockState.sessionMessages['sess-1'] = {
            messages: [
                agentMsg('a2', 'caught-up reply', 300),
                userMsg('u2', 'question', 200),
                agentMsg('a1', 'old', 100),
            ],
        };
        notifySessionHistoryLoaded('sess-1');
        await vi.advanceTimersByTimeAsync(0);
        expect(send).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledWith('ExternalTextToSpeech', 'Happy 说：caught-up reply');
    });
});
