import type { VoiceSubtitleItem } from './happyVoiceProtocol';

export type VoiceSessionChangeReason = 'started' | 'switched' | 'focused';

export type VoiceTimelineEvent =
    | {
          id: string;
          kind: 'session';
          createdAt: number;
          sessionId: string;
          sessionName: string;
          reason: VoiceSessionChangeReason;
      }
    | {
          id: string;
          kind: 'user';
          createdAt: number;
          text: string;
          interim: boolean;
          roundId?: number;
          sessionId: string | null;
          sessionName: string | null;
      }
    | {
          id: string;
          kind: 'bot';
          createdAt: number;
          text: string;
          interim: boolean;
          roundId?: number;
          latencyMs?: number;
          sessionId: string | null;
          sessionName: string | null;
      }
    | {
          id: string;
          kind: 'announce';
          createdAt: number;
          announceKind: 'ready' | 'permission';
          text: string;
          sessionId: string | null;
          sessionName: string | null;
          chunks?: number;
      }
    | {
          id: string;
          kind: 'tool';
          createdAt: number;
          callId: string;
          toolName: string;
          args: unknown;
          sessionId: string | null;
          sessionName: string | null;
          status: 'running' | 'ok' | 'error';
          durationMs?: number;
          result?: string;
      }
    | {
          id: string;
          kind: 'debug';
          createdAt: number;
          text: string;
          isError?: boolean;
      };

export interface VoiceTranscriptSnapshot {
    events: readonly VoiceTimelineEvent[];
    startedAt: number | null;
    /** True while local mic detects human speech (zero-latency VAD/volume). */
    isUserSpeaking: boolean;
    /** True while an interim user ASR utterance is actively being recognized. */
    isUserRecognizing: boolean;
}

const MAX_TIMELINE_EVENTS = 200;
const ANNOUNCE_DEDUP_WINDOW_MS = 4000;
const USER_SPEAKING_RELEASE_MS = 350;

let nextId = 1;
let startedAt: number | null = null;
let events: VoiceTimelineEvent[] = [];
let userSpeaking = false;
let userSpeakingReleaseTimer: ReturnType<typeof setTimeout> | null = null;
let snapshot: VoiceTranscriptSnapshot = {
    events,
    startedAt,
    isUserSpeaking: false,
    isUserRecognizing: false,
};
let lastTurnTriggerAt: number | null = null;
let lastAnnounceEcho: { text: string; at: number } | null = null;
const listeners = new Set<() => void>();

function computeIsUserRecognizing(): boolean {
    for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i];
        if (ev.kind === 'debug') continue;
        return ev.kind === 'user' && ev.interim;
    }
    return false;
}

function finalizeInterimUserEventsInternal(): boolean {
    let changed = false;
    for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i];
        if (ev.kind === 'user' && ev.interim) {
            events[i] = { ...ev, interim: false };
            changed = true;
        }
    }
    return changed;
}

function clearUserSpeakingTimer(): void {
    if (userSpeakingReleaseTimer !== null) {
        clearTimeout(userSpeakingReleaseTimer);
        userSpeakingReleaseTimer = null;
    }
}

function setUserSpeakingInternal(next: boolean): boolean {
    if (userSpeaking === next) return false;
    userSpeaking = next;
    return true;
}

function emit(): void {
    if (events.length > MAX_TIMELINE_EVENTS) {
        events = events.slice(events.length - MAX_TIMELINE_EVENTS);
    }
    snapshot = {
        events: [...events],
        startedAt,
        isUserSpeaking: userSpeaking,
        isUserRecognizing: computeIsUserRecognizing(),
    };
    for (const listener of listeners) {
        listener();
    }
}

function genId(prefix: string): string {
    return `${prefix}-${Date.now()}-${nextId++}`;
}

function normalizeForMatch(text: string): string {
    return text.replace(/[\s，。！？,.!?:：…]+/g, '').toLowerCase();
}

function joinSentence(prev: string, next: string): string {
    if (!prev) return next;
    if (!next) return prev;
    if (next.startsWith(prev)) return next;
    if (prev.endsWith(next)) return prev;
    const needsSpace = /[A-Za-z0-9]$/.test(prev) && /^[A-Za-z0-9]/.test(next);
    return needsSpace ? `${prev} ${next}` : `${prev}${next}`;
}

export function subscribeVoiceTranscript(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function getVoiceTranscriptSnapshot(): VoiceTranscriptSnapshot {
    return snapshot;
}

/** Start a fresh voice conversation log when a new call begins. */
export function startVoiceTranscript(sessionId: string | null, sessionName: string | null): void {
    events = [];
    startedAt = Date.now();
    lastTurnTriggerAt = null;
    lastAnnounceEcho = null;
    clearUserSpeakingTimer();
    userSpeaking = false;
    if (sessionId) {
        events.push({
            id: genId('sess'),
            kind: 'session',
            createdAt: startedAt,
            sessionId,
            sessionName: sessionName || sessionId,
            reason: 'started',
        });
    }
    emit();
}

export function clearVoiceTranscript(): void {
    events = [];
    startedAt = null;
    lastTurnTriggerAt = null;
    lastAnnounceEcho = null;
    clearUserSpeakingTimer();
    userSpeaking = false;
    emit();
}

/**
 * Report local microphone speech activity from RTC audio properties callbacks.
 * Activates immediately on speech detection and holds briefly before releasing
 * so brief inter-syllable pauses do not cause visual flicker.
 */
export function reportLocalAudioActivity(speaking: boolean, releaseDelayMs = USER_SPEAKING_RELEASE_MS): void {
    if (speaking) {
        clearUserSpeakingTimer();
        if (setUserSpeakingInternal(true)) {
            emit();
        }
        return;
    }
    if (!userSpeaking || userSpeakingReleaseTimer !== null) {
        return;
    }
    if (releaseDelayMs <= 0) {
        if (setUserSpeakingInternal(false)) {
            emit();
        }
        return;
    }
    userSpeakingReleaseTimer = setTimeout(() => {
        userSpeakingReleaseTimer = null;
        if (setUserSpeakingInternal(false)) {
            emit();
        }
    }, releaseDelayMs);
}

/** Immediately clear local user-speaking state (e.g. on mute, disconnect, or turn change). */
export function resetUserSpeaking(): void {
    clearUserSpeakingTimer();
    if (setUserSpeakingInternal(false)) {
        emit();
    }
}

export function recordVoiceSessionChange(
    sessionId: string,
    sessionName: string | null,
    reason: VoiceSessionChangeReason,
): void {
    // Avoid duplicate consecutive divider for the exact same session.
    for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i];
        if (ev.kind === 'session') {
            if (ev.sessionId === sessionId) return;
            break;
        }
    }
    events.push({
        id: genId('sess'),
        kind: 'session',
        createdAt: Date.now(),
        sessionId,
        sessionName: sessionName || sessionId,
        reason,
    });
    emit();
}

/** Finalize any lingering interim user ASR bubble (e.g. when mode enters thinking/speaking or session ends). */
export function finalizePendingUserSubtitles(): void {
    clearUserSpeakingTimer();
    const speakingCleared = setUserSpeakingInternal(false);
    const interimFinalized = finalizeInterimUserEventsInternal();
    if (interimFinalized) {
        if (lastTurnTriggerAt === null) {
            lastTurnTriggerAt = Date.now();
        }
    }
    if (interimFinalized || speakingCleared) {
        emit();
    }
}

export function recordVoiceSubtitle(
    item: VoiceSubtitleItem,
    role: 'user' | 'bot',
    ctx: { sessionId: string | null; sessionName: string | null },
): void {
    const now = Date.now();
    const isFinal = item.definite || item.paragraph;

    // Suppress Volcano RTC subtitle echo of an ExternalTextToSpeech announcement
    // we already rendered as an explicit `announce` bubble.
    if (role === 'bot' && lastAnnounceEcho && now - lastAnnounceEcho.at <= ANNOUNCE_DEDUP_WINDOW_MS) {
        const aNorm = normalizeForMatch(lastAnnounceEcho.text);
        const bNorm = normalizeForMatch(item.text);
        if (bNorm && (aNorm.includes(bNorm) || bNorm.includes(aNorm))) {
            return;
        }
    }

    if (role === 'bot') {
        finalizeInterimUserEventsInternal();
    }
    if (role === 'user' && isFinal) {
        lastTurnTriggerAt = now;
    }

    // Find the last non-debug event to see if this subtitle updates the active bubble.
    let targetIdx = -1;
    for (let i = events.length - 1; i >= 0; i--) {
        if (events[i].kind === 'debug') continue;
        targetIdx = i;
        break;
    }

    const prev = targetIdx >= 0 ? events[targetIdx] : null;
    const sameRound =
        prev !== null &&
        prev.kind === role &&
        item.roundId !== undefined &&
        prev.roundId === item.roundId;
    const updatingInterim = prev !== null && prev.kind === role && prev.interim;

    if (prev && (updatingInterim || sameRound)) {
        const nextText = updatingInterim && !item.paragraph
            ? item.text
            : joinSentence(prev.text, item.text);
        events[targetIdx] = {
            ...prev,
            text: nextText,
            interim: !isFinal,
            roundId: item.roundId ?? prev.roundId,
        };
        emit();
        return;
    }

    let latencyMs: number | undefined;
    if (role === 'bot' && lastTurnTriggerAt !== null) {
        const delta = now - lastTurnTriggerAt;
        if (delta >= 0 && delta < 60_000) {
            latencyMs = delta;
        }
        lastTurnTriggerAt = null;
    }

    events.push({
        id: genId(role),
        kind: role,
        createdAt: now,
        text: item.text,
        interim: !isFinal,
        roundId: item.roundId,
        ...(role === 'bot' && latencyMs !== undefined ? { latencyMs } : {}),
        sessionId: ctx.sessionId,
        sessionName: ctx.sessionName,
    });
    emit();
}

export function recordVoiceAnnouncement(params: {
    announceKind: 'ready' | 'permission';
    text: string;
    sessionId: string | null;
    sessionName: string | null;
    chunks?: number;
}): void {
    const now = Date.now();
    lastAnnounceEcho = { text: params.text, at: now };
    events.push({
        id: genId('ann'),
        kind: 'announce',
        createdAt: now,
        announceKind: params.announceKind,
        text: params.text,
        sessionId: params.sessionId,
        sessionName: params.sessionName,
        chunks: params.chunks,
    });
    emit();
}

export function recordVoiceToolStart(params: {
    callId: string;
    toolName: string;
    args: unknown;
    sessionId: string | null;
    sessionName: string | null;
}): string {
    finalizeInterimUserEventsInternal();
    const id = genId('tool');
    events.push({
        id,
        kind: 'tool',
        createdAt: Date.now(),
        callId: params.callId,
        toolName: params.toolName,
        args: params.args,
        sessionId: params.sessionId,
        sessionName: params.sessionName,
        status: 'running',
    });
    emit();
    return id;
}

export function recordVoiceToolFinish(
    eventId: string,
    params: { status: 'ok' | 'error'; result: string; durationMs: number },
): void {
    const idx = events.findIndex((e) => e.id === eventId && e.kind === 'tool');
    if (idx < 0) return;
    const prev = events[idx];
    if (prev.kind !== 'tool') return;
    events[idx] = {
        ...prev,
        status: params.status,
        result: params.result,
        durationMs: params.durationMs,
    };
    lastTurnTriggerAt = Date.now();
    emit();
}

export function recordVoiceDebug(text: string, isError = false): void {
    events.push({
        id: genId('dbg'),
        kind: 'debug',
        createdAt: Date.now(),
        text,
        isError,
    });
    emit();
}
