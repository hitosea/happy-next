import { createAudioPlayer, type AudioPlayer } from 'expo-audio';
import * as React from 'react';

// Single shared preview player across the entire app (list rows + detail sheet).
// Lazily instantiated only when the user actually taps preview, so rendering
// 200+ voice rows allocates zero native AVPlayer / HTMLAudioElement instances.
let activeId: string | null = null;
let activeLoading = false;
let activePlayer: AudioPlayer | null = null;
let activeSub: { remove(): void } | null = null;
let loadTimer: ReturnType<typeof setTimeout> | null = null;

const listeners = new Set<() => void>();
function notifyAll() {
    listeners.forEach((fn) => fn());
}

const LOAD_TIMEOUT_MS = 15_000;
let idCounter = 0;

function clearLoadTimer() {
    if (loadTimer) {
        clearTimeout(loadTimer);
        loadTimer = null;
    }
}

function stopActivePlayer() {
    clearLoadTimer();
    const sub = activeSub;
    const player = activePlayer;
    activeSub = null;
    activePlayer = null;
    activeId = null;
    activeLoading = false;
    try { sub?.remove(); } catch { /* ignore */ }
    try { player?.pause(); } catch { /* ignore */ }
    try { player?.remove(); } catch { /* ignore */ }
}

/**
 * Plays a voice's remote trial/preview audio (TrialURL). Only one preview plays at a
 * time across the whole app; starting one stops any previous preview and frees its
 * native player. Tapping again toggles play/pause.
 */
export function useVoicePreview(key: string, url: string | undefined) {
    const idRef = React.useRef<string>('');
    if (!idRef.current) idRef.current = `${key}#${++idCounter}`;
    const id = idRef.current;

    const [, forceUpdate] = React.useReducer((x: number) => x + 1, 0);

    React.useEffect(() => {
        listeners.add(forceUpdate);
        return () => {
            listeners.delete(forceUpdate);
            if (activeId === id) {
                stopActivePlayer();
                notifyAll();
            }
        };
    }, [id]);

    const isPlaying = activeId === id;
    const loading = isPlaying && activeLoading;

    const toggle = React.useCallback(() => {
        if (!url) return;
        if (activeId === id) {
            stopActivePlayer();
            notifyAll();
            return;
        }

        stopActivePlayer();
        activeId = id;
        activeLoading = true;
        notifyAll();

        try {
            const player = createAudioPlayer(url);
            activePlayer = player;
            activeSub = player.addListener('playbackStatusUpdate', (status) => {
                if (activeId !== id) return;
                if (status.playing && activeLoading) {
                    activeLoading = false;
                    clearLoadTimer();
                    notifyAll();
                }
                if (status.didJustFinish) {
                    stopActivePlayer();
                    notifyAll();
                }
            });
            loadTimer = setTimeout(() => {
                if (activeId === id && activeLoading) {
                    stopActivePlayer();
                    notifyAll();
                }
            }, LOAD_TIMEOUT_MS);
            player.play();
        } catch {
            stopActivePlayer();
            notifyAll();
        }
    }, [id, url]);

    return { isPlaying, loading, toggle };
}
