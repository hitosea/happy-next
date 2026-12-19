import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
// @ts-expect-error react-test-renderer does not ship types in this workspace.
import { create } from 'react-test-renderer';
import type { SharedFile } from 'happy-wire';

const mocks = vi.hoisted(() => ({
    players: [] as any[],
    createAudioPlayer: vi.fn(),
    loadSharedFileMedia: vi.fn(),
    peekSharedFileMediaUri: vi.fn(),
}));

vi.mock('expo-audio', () => ({
    createAudioPlayer: (...args: unknown[]) => mocks.createAudioPlayer(...args),
}));
vi.mock('@/sync/sharedFiles', () => ({
    loadSharedFileMedia: (...args: unknown[]) => mocks.loadSharedFileMedia(...args),
    peekSharedFileMediaUri: (...args: unknown[]) => mocks.peekSharedFileMediaUri(...args),
    sharedFileMediaCacheKey: (sessionId: string, file: SharedFile) => `${sessionId}\0${file.path}\0${file.version}`,
}));
vi.mock('@/utils/microphonePermissions', () => ({
    setPlaybackAudioMode: vi.fn(async () => {}),
}));

import { FilePreviewLoadError } from '@/components/FilePreview/loadFilePreview';
import { useSharedAudioPlayer } from './sharedAudioPlayback';

const file: SharedFile = {
    path: '/tmp/A_yunjian.mp3',
    name: 'A_yunjian.mp3',
    size: 55_000,
    mimeType: 'audio/mpeg',
    version: 'v1',
};

function makePlayer() {
    let listener: ((status: any) => void) | null = null;
    const player = {
        currentTime: 0,
        duration: 0,
        playing: false,
        addListener: vi.fn((_event: string, callback: (status: any) => void) => {
            listener = callback;
            return { remove: vi.fn(() => { listener = null; }) };
        }),
        play: vi.fn(() => {
            player.playing = true;
            listener?.({
                playing: true,
                isLoaded: true,
                didJustFinish: false,
                playbackState: 'readyToPlay',
                currentTime: 0,
                duration: 30,
            });
        }),
        pause: vi.fn(() => {
            player.playing = false;
        }),
        seekTo: vi.fn(async (time: number) => {
            player.currentTime = time;
        }),
        remove: vi.fn(),
        emit: (status: any) => listener?.(status),
    };
    mocks.players.push(player);
    return player;
}

type HookState = ReturnType<typeof useSharedAudioPlayer>;
let captured: HookState | null = null;

function Probe() {
    captured = useSharedAudioPlayer('session-1', file);
    return null;
}

let renderer: ReturnType<typeof create> | undefined;

async function renderProbe() {
    await act(async () => {
        renderer = create(React.createElement(Probe));
        await Promise.resolve();
    });
    return captured!;
}

beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mocks.players.length = 0;
    mocks.createAudioPlayer.mockReset().mockImplementation(() => makePlayer());
    mocks.loadSharedFileMedia.mockReset();
    mocks.peekSharedFileMediaUri.mockReset().mockReturnValue(null);
    captured = null;
});

afterEach(async () => {
    await act(async () => {
        renderer?.unmount();
    });
    renderer = undefined;
});

describe('shared audio playback', () => {
    it('downloads once, plays, pauses, resumes, seeks and resets after finishing', async () => {
        let resolveLoad!: (uri: string) => void;
        mocks.loadSharedFileMedia.mockImplementation((_session: string, _file: SharedFile, _signal: AbortSignal, onProgress: (p: any) => void) => {
            onProgress({ received: 0, total: 55_000 });
            return new Promise<string>((resolve) => { resolveLoad = resolve; });
        });
        let state = await renderProbe();
        expect(state.phase).toBe('idle');

        await act(async () => {
            state.toggle();
        });
        expect(captured?.loading).toBe(true);
        expect(mocks.loadSharedFileMedia).toHaveBeenCalledTimes(1);

        await act(async () => {
            resolveLoad('file:///cache/a.mp3');
            await Promise.resolve();
            await Promise.resolve();
        });
        expect(mocks.createAudioPlayer).toHaveBeenCalledWith('file:///cache/a.mp3', { updateInterval: 250 });
        const player = mocks.players[0];
        expect(player.play).toHaveBeenCalled();
        expect(captured?.playing).toBe(true);
        expect(captured?.duration).toBe(30);

        await act(async () => {
            captured!.toggle();
        });
        expect(player.pause).toHaveBeenCalled();
        expect(captured?.paused).toBe(true);

        await act(async () => {
            captured!.toggle();
        });
        expect(player.play).toHaveBeenCalledTimes(2);
        expect(captured?.playing).toBe(true);

        await act(async () => {
            captured!.seek(12);
        });
        expect(player.seekTo).toHaveBeenCalledWith(12);
        expect(captured?.currentTime).toBe(12);

        await act(async () => {
            player.emit({
                playing: false,
                isLoaded: true,
                didJustFinish: true,
                playbackState: 'readyToPlay',
                currentTime: 30,
                duration: 30,
            });
        });
        expect(captured?.active).toBe(false);
    });

    it('plays a cached file without downloading again', async () => {
        mocks.peekSharedFileMediaUri.mockReturnValue('file:///cache/cached.mp3');
        const state = await renderProbe();
        await act(async () => {
            state.toggle();
            await Promise.resolve();
        });
        expect(mocks.loadSharedFileMedia).not.toHaveBeenCalled();
        expect(mocks.createAudioPlayer).toHaveBeenCalledWith('file:///cache/cached.mp3', { updateInterval: 250 });
        expect(captured?.playing).toBe(true);
    });

    it('cancels an in-flight download when tapped again', async () => {
        let signal: AbortSignal | undefined;
        mocks.loadSharedFileMedia.mockImplementation((_session: string, _file: SharedFile, next: AbortSignal) => {
            signal = next;
            return new Promise<string>(() => {});
        });
        const state = await renderProbe();
        await act(async () => {
            state.toggle();
        });
        expect(signal?.aborted).toBe(false);
        await act(async () => {
            captured!.toggle();
        });
        expect(signal?.aborted).toBe(true);
        expect(captured?.active).toBe(false);
        expect(mocks.createAudioPlayer).not.toHaveBeenCalled();
    });

    it('reports refusal as an error instead of downloading forever', async () => {
        mocks.loadSharedFileMedia.mockRejectedValue(new FilePreviewLoadError('too_large'));
        const state = await renderProbe();
        await act(async () => {
            state.toggle();
            await Promise.resolve();
        });
        expect(captured?.error).toBe('too_large');
        expect(mocks.createAudioPlayer).not.toHaveBeenCalled();
    });
});
