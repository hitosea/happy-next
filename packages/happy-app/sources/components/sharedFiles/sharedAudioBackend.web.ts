import type { SharedAudioBackendPlayer, SharedAudioBackendStatus } from './sharedAudioBackend';
import { createPrimedAudioElement } from '@/utils/webAudioUnlock';

// WebKit (Safari/Tauri) grants play() permission per element and only from a user gesture. We
// prime one persistent element with a silent clip inside the tap and reuse it for every file,
// including playback that starts after an async download.
const EVENTS = [
    'playing',
    'play',
    'pause',
    'timeupdate',
    'loadedmetadata',
    'loadeddata',
    'canplay',
    'ended',
    'error',
    'seeked',
] as const;

type Session = { handlers: Map<(typeof EVENTS)[number], () => void> };

let sharedAudio: HTMLAudioElement | null = null;
let currentSession: Session | null = null;

function snapshot(audio: HTMLAudioElement): SharedAudioBackendStatus {
    const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
    const currentTime = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    return {
        playing: !audio.paused && !audio.ended && audio.readyState >= 2,
        loaded: audio.readyState >= 1,
        finished: audio.ended || (duration > 0 && currentTime >= duration - 0.05 && audio.paused),
        failed: audio.error !== null,
        currentTime,
        duration,
    };
}

function detachCurrent() {
    const audio = sharedAudio;
    const session = currentSession;
    currentSession = null;
    if (!audio || !session) return;
    session.handlers.forEach((handler, event) => audio.removeEventListener(event, handler));
    try {
        audio.pause();
    } catch {
        /* Already torn down. */
    }
    try {
        audio.removeAttribute('src');
        audio.load();
    } catch {
        /* Already torn down. */
    }
}

export function primeSharedAudioPlayback() {
    if (sharedAudio) return;
    sharedAudio = createPrimedAudioElement();
}

export function openSharedAudioPlayback(
    uri: string,
    onStatus: (status: SharedAudioBackendStatus) => void,
): SharedAudioBackendPlayer {
    primeSharedAudioPlayback();
    detachCurrent();
    const audio = sharedAudio;
    if (!audio) {
        return {
            play: () => onStatus({ playing: false, loaded: false, finished: false, failed: true, currentTime: 0, duration: 0 }),
            pause: () => {},
            seek: () => {},
            remove: () => {},
            currentStatus: () => null,
        };
    }
    if (!audio.paused) {
        try {
            audio.pause();
        } catch {
            /* Ignore a tear-down race. */
        }
    }
    const session: Session = { handlers: new Map() };
    currentSession = session;
    const emit = () => {
        if (currentSession === session) onStatus(snapshot(audio));
    };
    for (const event of EVENTS) {
        session.handlers.set(event, emit);
        audio.addEventListener(event, emit);
    }
    audio.src = uri;
    return {
        play: () => {
            const result = audio.play();
            if (result && typeof result.catch === 'function') {
                result.catch(() => {
                    if (currentSession !== session) return;
                    onStatus({ ...snapshot(audio), failed: true });
                });
            }
        },
        pause: () => audio.pause(),
        seek: (seconds) => {
            try {
                audio.currentTime = seconds;
                emit();
            } catch {
                /* Not seekable yet. */
            }
        },
        remove: () => {
            if (currentSession !== session) return;
            detachCurrent();
        },
        currentStatus: () => (currentSession === session ? snapshot(audio) : null),
    };
}
