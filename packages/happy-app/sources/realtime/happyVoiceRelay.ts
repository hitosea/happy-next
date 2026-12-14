import { storage, getSession } from '@/sync/storage';
import { cleanSpeechText } from '@/sync/apiHappyVoice';
import {
    happySaysPhrase,
    happyWantsToolPhrase,
    happyNeedsPermissionPhrase,
    backgroundSessionNeedsPermissionPhrase,
} from '@/sync/voiceConfig';
import { getSessionName } from '@/utils/sessionUtils';
import type { Message } from '@/sync/typesMessage';
import { getCurrentRealtimeSessionId, getSessionVersion, isVoiceSessionStarted } from './RealtimeSession';
import { splitSpeechForCtrlChunks } from './happyVoiceProtocol';
import { recordVoiceAnnouncement, recordVoiceDebug } from './voiceTranscriptStore';

export type SendAgentCommand = (command: string, message: string) => void;

const PENDING_READY_TIMEOUT_MS = 5000;
const MAX_SPOKEN_CHARS = 1000;

interface PendingReady {
    sessionId: string;
    version: number;
    sendCommand: SendAgentCommand;
    timer: ReturnType<typeof setTimeout>;
}

const lastAnnouncedMessageIdBySession = new Map<string, string>();
let pendingReady: PendingReady | null = null;
let speakSeq = 0;

function clearPendingReady(): void {
    if (pendingReady) {
        clearTimeout(pendingReady.timer);
        pendingReady = null;
    }
}

/**
 * Find the latest non-empty `agent-text` reply in the current turn of `sessionId`.
 * Messages in storage are sorted newest-first (`createdAt desc, seq desc`).
 * Stopping at the first `user-text` guarantees we never cross back into a
 * previous turn and re-announce an older reply while the new reply is still in flight.
 */
export function findLatestTurnAgentReply(messages: readonly Message[]): { id: string; text: string } | null {
    for (let i = 0; i < messages.length; i++) {
        const msg = messages[i];
        if (msg.kind === 'user-text') {
            break;
        }
        if (msg.kind !== 'agent-text') {
            continue;
        }
        const text = msg.text?.trim();
        if (text) {
            return { id: msg.id, text };
        }
    }
    return null;
}

function getLatestAgentMessageId(sessionId: string): string | null {
    const messages = storage.getState().sessionMessages[sessionId]?.messages ?? [];
    for (let i = 0; i < messages.length; i++) {
        const msg = messages[i];
        if (msg.kind === 'agent-text' && msg.text?.trim()) {
            return msg.id;
        }
    }
    return null;
}

/**
 * Record the current latest assistant message as already seen for `sessionId`
 * (only if not yet tracked) so starting or switching voice sessions never
 * announces historical replies.
 */
export function seedAnnouncedMessageBaseline(sessionId: string, force = false): void {
    if (!sessionId) return;
    if (!force && lastAnnouncedMessageIdBySession.has(sessionId)) return;
    const latestId = getLatestAgentMessageId(sessionId);
    if (latestId) {
        lastAnnouncedMessageIdBySession.set(sessionId, latestId);
    }
}

/** Reset all relay state when starting or ending a voice session. */
export function resetHappyVoiceRelay(initialSessionId?: string): void {
    clearPendingReady();
    speakSeq++;
    lastAnnouncedMessageIdBySession.clear();
    if (initialSessionId) {
        seedAnnouncedMessageBaseline(initialSessionId, true);
    }
}

function speakCleanedReply(
    sessionId: string,
    replyText: string,
    version: number,
    sendCommand: SendAgentCommand,
): void {
    const mySeq = ++speakSeq;
    const cleanStartedAt = Date.now();
    void (async () => {
        const cleaned = (await cleanSpeechText(replyText)).trim();
        // Drop stale result if session stopped/restarted or a newer announcement started.
        if (version !== getSessionVersion() || mySeq !== speakSeq || !isVoiceSessionStarted()) {
            return;
        }
        if (!cleaned) return;
        const body = cleaned.length > MAX_SPOKEN_CHARS ? `${cleaned.slice(0, MAX_SPOKEN_CHARS)}……` : cleaned;
        const fullPhrase = happySaysPhrase(body);
        const chunks = splitSpeechForCtrlChunks('ExternalTextToSpeech', fullPhrase);
        if (chunks.length === 0) return;

        const session = getSession(sessionId);
        const sessionName = session ? getSessionName(session) : sessionId;
        recordVoiceDebug(
            `notify:ready (${sessionName}) clean=${Date.now() - cleanStartedAt}ms chunks=${chunks.length}`,
        );
        recordVoiceAnnouncement({
            announceKind: 'ready',
            text: fullPhrase,
            sessionId,
            sessionName,
            chunks: chunks.length,
        });
        for (const chunk of chunks) {
            if (version !== getSessionVersion() || mySeq !== speakSeq) return;
            sendCommand('ExternalTextToSpeech', chunk);
        }
    })();
}

function tryAnnounceLatestReply(
    sessionId: string,
    version: number,
    sendCommand: SendAgentCommand,
): boolean {
    const messages = storage.getState().sessionMessages[sessionId]?.messages ?? [];
    const latest = findLatestTurnAgentReply(messages);
    if (!latest) return false;
    if (lastAnnouncedMessageIdBySession.get(sessionId) === latest.id) {
        return false;
    }
    lastAnnouncedMessageIdBySession.set(sessionId, latest.id);
    clearPendingReady();
    speakCleanedReply(sessionId, latest.text, version, sendCommand);
    return true;
}

/**
 * Called after historical/backfill messages load for `sessionId`.
 * If a live `ready` is actively waiting for this session (e.g. WS missed an
 * outbox message and HTTP catch-up just brought it in), fulfill it; otherwise
 * seed the baseline so switching to an unloaded session never reads old history.
 */
export function notifySessionHistoryLoaded(sessionId: string): void {
    if (pendingReady && pendingReady.sessionId === sessionId) {
        notifySessionMessagesUpdated(sessionId);
        return;
    }
    seedAnnouncedMessageBaseline(sessionId);
}

/**
 * Called whenever new messages land in `storage` for `sessionId` (regardless of
 * whether the user is currently viewing that session screen). If a `ready` event
 * raced ahead of the HTTP outbox delivery, this catches the late reply immediately.
 */
export function notifySessionMessagesUpdated(sessionId: string): void {
    if (!pendingReady || pendingReady.sessionId !== sessionId) return;
    const { version, sendCommand } = pendingReady;
    if (version !== getSessionVersion() || !isVoiceSessionStarted()) {
        clearPendingReady();
        return;
    }
    if (getCurrentRealtimeSessionId() !== sessionId) {
        clearPendingReady();
        return;
    }
    tryAnnounceLatestReply(sessionId, version, sendCommand);
}

interface ParsedNotifyPayload {
    sessionId?: string;
    toolName?: string;
}

function parseNotifyPayload(raw: string): ParsedNotifyPayload {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
        try {
            const parsed = JSON.parse(trimmed) as { sessionId?: unknown; toolName?: unknown };
            return {
                sessionId: typeof parsed.sessionId === 'string' && parsed.sessionId ? parsed.sessionId : undefined,
                toolName: typeof parsed.toolName === 'string' && parsed.toolName ? parsed.toolName : undefined,
            };
        } catch {
            // fall through to legacy text parsing
        }
    }
    const bgReady = trimmed.match(/^background-session-(?:ready|permission):([^\s]+)$/);
    if (bgReady) {
        return { sessionId: bgReady[1] };
    }
    const sessionMatch = trimmed.match(/session[:\s]+([A-Za-z0-9_-]+)/i);
    const toolMatch = trimmed.match(/<tool_name>([^<]+)<\/tool_name>/) ?? trimmed.match(/use\s+([A-Za-z0-9_.:-]+)/);
    return {
        sessionId: sessionMatch?.[1],
        toolName: toolMatch?.[1]?.trim() || undefined,
    };
}

/**
 * Handle `[[hv-notify:<kind>]]<payload>` messages sent by `voiceHooks`.
 * Shared by both native (`HappyVoiceSession.tsx`) and web (`HappyVoiceSession.web.tsx`).
 */
export function handleHappyVoiceNotify(
    message: string,
    version: number,
    sendCommand: SendAgentCommand,
): void {
    if (version !== getSessionVersion() || !isVoiceSessionStarted()) return;
    const match = message.match(/^\s*\[\[hv-notify:(\w+)\]\]([\s\S]*)$/);
    const kind = match?.[1] ?? 'ready';
    const rawPayload = match?.[2] ?? message;
    const parsed = parseNotifyPayload(rawPayload);
    const boundSessionId = getCurrentRealtimeSessionId();

    if (kind === 'ready') {
        const targetSessionId = parsed.sessionId ?? boundSessionId;
        if (!targetSessionId || targetSessionId !== boundSessionId) {
            // Unrelated background session finished — never replay the bound session's old reply.
            return;
        }
        if (tryAnnounceLatestReply(targetSessionId, version, sendCommand)) {
            return;
        }
        // `ready` arrived via Socket.IO before the final agent reply landed from HTTP outbox
        // (or the turn produced no text). Wait briefly for the new message instead of repeating old text.
        clearPendingReady();
        recordVoiceDebug(`notify:ready (${targetSessionId}) waiting for outbox reply`);
        pendingReady = {
            sessionId: targetSessionId,
            version,
            sendCommand,
            timer: setTimeout(() => {
                pendingReady = null;
            }, PENDING_READY_TIMEOUT_MS),
        };
        return;
    }

    // Permission notification
    const targetSessionId = parsed.sessionId ?? boundSessionId;
    const targetSession = targetSessionId ? getSession(targetSessionId) : null;
    const targetSessionName = targetSession ? getSessionName(targetSession) : targetSessionId;
    if (targetSessionId && boundSessionId && targetSessionId !== boundSessionId) {
        const phrase = backgroundSessionNeedsPermissionPhrase(targetSessionName ?? undefined);
        recordVoiceAnnouncement({
            announceKind: 'permission',
            text: phrase,
            sessionId: targetSessionId,
            sessionName: targetSessionName ?? null,
        });
        sendCommand('ExternalTextToSpeech', phrase);
        return;
    }
    const tool = parsed.toolName;
    const phrase = tool ? happyWantsToolPhrase(tool) : happyNeedsPermissionPhrase();
    recordVoiceAnnouncement({
        announceKind: 'permission',
        text: phrase,
        sessionId: targetSessionId ?? null,
        sessionName: targetSessionName ?? null,
    });
    sendCommand('ExternalTextToSpeech', phrase);
}
