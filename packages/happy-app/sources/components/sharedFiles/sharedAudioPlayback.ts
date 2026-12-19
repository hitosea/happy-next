import * as React from 'react';
import type { SharedFile } from 'happy-wire';
import type { DownloadProgress } from '@/components/FilePreview/downloadFile';
import { FilePreviewLoadError } from '@/components/FilePreview/loadFilePreview';
import { loadSharedFileMedia, peekSharedFileMediaUri, sharedFileMediaCacheKey } from '@/sync/sharedFiles';
import { setPlaybackAudioMode } from '@/utils/microphonePermissions';
import {
    openSharedAudioPlayback,
    primeSharedAudioPlayback,
    type SharedAudioBackendPlayer,
    type SharedAudioBackendStatus,
} from './sharedAudioBackend';

type SharedAudioError = 'load' | 'play' | 'too_large' | 'denied';
type SharedAudioPhase = 'loading' | 'playing' | 'paused' | 'error';

type Snapshot = {
    key: string | null;
    phase: SharedAudioPhase | 'idle';
    progress: DownloadProgress | null;
    currentTime: number;
    duration: number;
    error: SharedAudioError | null;
};

const IDLE: Snapshot = {
    key: null,
    phase: 'idle',
    progress: null,
    currentTime: 0,
    duration: 0,
    error: null,
};

let snapshot: Snapshot = IDLE;
const listeners = new Set<() => void>();
let activeKey: string | null = null;
let player: SharedAudioBackendPlayer | null = null;
let controller: AbortController | null = null;
let playerToken = 0;
let startTimer: ReturnType<typeof setTimeout> | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;

function safeCall(fn: () => void) {
    try {
        fn();
    } catch {
        /* Native player may already be released. */
    }
}

function publish(next: Snapshot) {
    if (
        next.key === snapshot.key &&
        next.phase === snapshot.phase &&
        next.progress === snapshot.progress &&
        next.currentTime === snapshot.currentTime &&
        next.duration === snapshot.duration &&
        next.error === snapshot.error
    ) {
        return;
    }
    snapshot = next;
    listeners.forEach((listener) => listener());
}

function clearStartTimer() {
    if (startTimer) {
        clearTimeout(startTimer);
        startTimer = null;
    }
}

function clearPollTimer() {
    if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
    }
}

function releasePlayer() {
    const currentPlayer = player;
    player = null;
    if (currentPlayer) {
        safeCall(() => currentPlayer.pause());
        setTimeout(() => safeCall(() => currentPlayer.remove()), 0);
    }
}

function stopActivePlayback() {
    if (controller) {
        controller.abort();
        controller = null;
    }
    activeKey = null;
    playerToken++;
    clearStartTimer();
    clearPollTimer();
    releasePlayer();
    publish(IDLE);
}

/** Stops any shared-file audio (e.g. when a video player opens). */
export function stopSharedAudioPlayback() {
    if (activeKey || player || controller) stopActivePlayback();
}

async function playUri(key: string, uri: string) {
    const token = ++playerToken;
    try {
        await setPlaybackAudioMode();
    } catch {
        /* Playback mode is best effort; the player may still work. */
    }
    if (activeKey !== key || token !== playerToken) return;

    let nextPlayer: SharedAudioBackendPlayer;
    let ready = false;
    const handleStatus = (status: SharedAudioBackendStatus) => {
        if (activeKey !== key || player !== nextPlayer || token !== playerToken) return;
        if (status.failed) {
            clearStartTimer();
            clearPollTimer();
            publish({ ...IDLE, key, phase: 'error', error: 'play' });
            return;
        }
        if (status.finished) {
            stopActivePlayback();
            return;
        }
        if (status.playing || status.loaded) {
            ready = true;
            clearStartTimer();
        }
        const phase: SharedAudioPhase = status.playing ? 'playing' : status.loaded ? 'paused' : 'loading';
        publish({
            key,
            phase,
            progress: null,
            currentTime: status.currentTime,
            duration: status.duration > 0 ? status.duration : snapshot.duration,
            error: null,
        });
    };
    try {
        nextPlayer = openSharedAudioPlayback(uri, handleStatus);
    } catch {
        publish({ ...IDLE, key, phase: 'error', error: 'play' });
        return;
    }
    player = nextPlayer;
    clearPollTimer();
    if (nextPlayer.currentStatus() !== null) {
        // The web element does not fire a reliable status on every end/seek edge; poll it so
        // cards return to idle and progress stays current.
        pollTimer = setInterval(() => {
            if (activeKey !== key || player !== nextPlayer || token !== playerToken) return;
            const status = nextPlayer.currentStatus();
            if (status) handleStatus(status);
        }, 300);
    }
    clearStartTimer();
    startTimer = setTimeout(() => {
        if (activeKey !== key || player !== nextPlayer || token !== playerToken) return;
        if (!ready) {
            publish({ ...IDLE, key, phase: 'error', error: 'play' });
        }
    }, 20_000);
    try {
        nextPlayer.play();
    } catch {
        clearStartTimer();
        publish({ ...IDLE, key, phase: 'error', error: 'play' });
        return;
    }
    if (activeKey === key && player === nextPlayer && token === playerToken && snapshot.phase !== 'error') {
        publish({ key, phase: 'playing', progress: null, currentTime: 0, duration: snapshot.duration, error: null });
    }
}

function restartPlayback(key: string) {
    if (!player) return;
    safeCall(() => player?.seek(0));
    publish({ ...snapshot, key, phase: 'playing', currentTime: 0, error: null });
    try {
        player.play();
    } catch {
        publish({ ...IDLE, key, phase: 'error', error: 'play' });
    }
}

function toggleSharedAudio(sessionId: string, file: SharedFile) {
    const key = sharedFileMediaCacheKey(sessionId, file);
    if (activeKey === key && snapshot.phase !== 'idle') {
        if (snapshot.phase === 'loading') {
            stopActivePlayback();
            return;
        }
        if (snapshot.phase === 'playing') {
            if (snapshot.duration > 0 && snapshot.currentTime >= snapshot.duration - 0.1) {
                restartPlayback(key);
                return;
            }
            safeCall(() => player?.pause());
            publish({ ...snapshot, key, phase: 'paused' });
            return;
        }
        if (snapshot.phase === 'paused') {
            if (snapshot.duration > 0 && snapshot.currentTime >= snapshot.duration - 0.1) {
                restartPlayback(key);
                return;
            }
            try {
                player?.play();
            } catch {
                publish({ ...IDLE, key, phase: 'error', error: 'play' });
                return;
            }
            publish({ ...snapshot, key, phase: 'playing' });
            return;
        }
        // Error: drop the failed player and fetch/play again.
        stopActivePlayback();
    } else if (activeKey || controller) {
        stopActivePlayback();
    }

    primeSharedAudioPlayback();
    activeKey = key;
    const cached = peekSharedFileMediaUri(sessionId, file);
    if (cached) {
        void playUri(key, cached);
        return;
    }
    const request = new AbortController();
    controller = request;
    publish({ ...IDLE, key, phase: 'loading', progress: { received: 0, total: null } });
    let lastProgressAt = 0;
    void loadSharedFileMedia(sessionId, file, request.signal, (progress) => {
        if (activeKey !== key || request.signal.aborted) return;
        const now = Date.now();
        if (progress.received !== 0 && progress.received !== progress.total && now - lastProgressAt < 100) return;
        lastProgressAt = now;
        publish({ ...IDLE, key, phase: 'loading', progress });
    })
        .then((uri) => {
            if (activeKey !== key || request.signal.aborted) return;
            if (controller === request) controller = null;
            void playUri(key, uri);
        })
        .catch((error: unknown) => {
            if (activeKey !== key || request.signal.aborted) return;
            if (controller === request) controller = null;
            const code = error instanceof FilePreviewLoadError ? error.code : null;
            const kind: SharedAudioError =
                code === 'too_large' ? 'too_large' : code === 'denied' ? 'denied' : 'load';
            publish({ ...IDLE, key, phase: 'error', error: kind });
        });
}

function seekSharedAudio(key: string, seconds: number) {
    if (activeKey !== key || !player) return;
    const duration = snapshot.duration;
    const clamped = Math.max(0, duration > 0 ? Math.min(duration, seconds) : seconds);
    safeCall(() => player?.seek(clamped));
    publish({ ...snapshot, key, currentTime: clamped });
}

export function useSharedAudioPlayer(sessionId: string, file: SharedFile) {
    const key = sharedFileMediaCacheKey(sessionId, file);
    const [, forceUpdate] = React.useReducer((value: number) => value + 1, 0);
    React.useEffect(() => {
        listeners.add(forceUpdate);
        return () => {
            listeners.delete(forceUpdate);
            if (activeKey === key) stopActivePlayback();
        };
    }, [key]);
    const toggle = React.useCallback(() => toggleSharedAudio(sessionId, file), [sessionId, file]);
    const seek = React.useCallback((seconds: number) => seekSharedAudio(key, seconds), [key]);
    const state = snapshot.key === key ? snapshot : null;
    return {
        active: state !== null,
        phase: state?.phase ?? ('idle' as const),
        loading: state?.phase === 'loading',
        playing: state?.phase === 'playing',
        paused: state?.phase === 'paused',
        error: state?.phase === 'error' ? state.error : null,
        progress: state?.phase === 'loading' ? state.progress : null,
        currentTime: state?.currentTime ?? 0,
        duration: state?.duration ?? 0,
        toggle,
        seek,
    };
}
