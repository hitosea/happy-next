import { createAudioPlayer, type AudioStatus } from 'expo-audio';

export type SharedAudioBackendStatus = {
    playing: boolean;
    loaded: boolean;
    finished: boolean;
    failed: boolean;
    currentTime: number;
    duration: number;
};

export type SharedAudioBackendPlayer = {
    play: () => void;
    pause: () => void;
    seek: (seconds: number) => void;
    remove: () => void;
    /** Null when the platform reports status through events only. */
    currentStatus: () => SharedAudioBackendStatus | null;
};

/** No-op on native; the web backend unlocks its shared <audio> element inside the tap. */
export function primeSharedAudioPlayback() {}

export function openSharedAudioPlayback(
    uri: string,
    onStatus: (status: SharedAudioBackendStatus) => void,
): SharedAudioBackendPlayer {
    const player = createAudioPlayer(uri, { updateInterval: 250 });
    const subscription = player.addListener('playbackStatusUpdate', (status: AudioStatus) => {
        onStatus({
            playing: status.playing,
            loaded: status.isLoaded,
            finished:
                status.didJustFinish ||
                (status.duration > 0 && status.currentTime >= status.duration - 0.05 && !status.playing),
            failed: status.playbackState === 'failed',
            currentTime: status.currentTime,
            duration: Number.isFinite(status.duration) && status.duration > 0 ? status.duration : 0,
        });
    });
    return {
        play: () => player.play(),
        pause: () => player.pause(),
        seek: (seconds) => {
            void player.seekTo(seconds);
        },
        remove: () => {
            try {
                subscription.remove();
            } catch {
                /* Already released. */
            }
            setTimeout(() => {
                try {
                    player.pause();
                } catch {
                    /* Already released. */
                }
                try {
                    player.remove();
                } catch {
                    /* Already released. */
                }
            }, 0);
        },
        currentStatus: () => null,
    };
}
