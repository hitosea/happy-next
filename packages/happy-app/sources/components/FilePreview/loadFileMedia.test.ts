import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { OpenFileDownloadResponse } from 'happy-wire';

const mocks = vi.hoisted(() => ({
    platformOS: 'web' as 'web' | 'ios',
    openFileWriteSink: vi.fn(),
    directoryDelete: vi.fn(),
}));

vi.mock('react-native', () => ({
    Platform: {
        get OS() {
            return mocks.platformOS;
        },
    },
}));

vi.mock('expo-file-system', () => ({
    Paths: { cache: '/cache' },
    Directory: class MockDirectory {
        exists = true;
        uri: string;
        constructor(_base: string, name: string) {
            this.uri = `/cache/${name}`;
        }
        delete() {
            this.exists = false;
            mocks.directoryDelete(this.uri);
        }
    },
}));

vi.mock('@/utils/fileWriteSink', () => ({
    openFileWriteSink: mocks.openFileWriteSink,
}));

import { loadFileMedia, mediaTempFileName } from './loadFileMedia';

function makeRpc(data = Buffer.from([1, 2, 3, 4])) {
    const metadata: OpenFileDownloadResponse = {
        success: true,
        token: 'tok-1',
        size: data.length,
        kind: 'file',
        mimeType: 'application/octet-stream',
        path: 'clip.mp4',
        version: 'worktree',
        deleted: false,
        diff: '',
        diffUnavailable: false,
        changed: false,
    };
    return {
        open: vi.fn(async (): Promise<OpenFileDownloadResponse> => metadata),
        chunk: vi.fn(async () => ({
            success: true as const,
            content: data.toString('base64'),
            nextOffset: data.length,
            done: true,
        })),
        close: vi.fn(async () => ({})),
    };
}

describe('mediaTempFileName', () => {
    it('preserves safe ASCII media extensions from filenames', () => {
        expect(mediaTempFileName('ScreenRecording 17-56.MOV', 'video/quicktime')).toBe('media.mov');
        expect(mediaTempFileName('/tmp/录音.MP3', 'audio/mpeg')).toBe('media.mp3');
    });

    it('falls back to mimeType when filename has no usable extension', () => {
        expect(mediaTempFileName('recording', 'audio/mp4; codecs=mp4a')).toBe('media.m4a');
        expect(mediaTempFileName('clip.weird-ext!', 'video/webm')).toBe('media.webm');
        expect(mediaTempFileName('unknown', 'application/octet-stream')).toBe('media.bin');
    });
});

describe('loadFileMedia', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('creates and revokes a Blob URL on web', async () => {
        mocks.platformOS = 'web';
        const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-url');
        const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        const rpc = makeRpc();
        const progress = vi.fn();

        const loaded = await loadFileMedia(
            { path: 'sample.mp3', repoPath: '/repo', version: 'worktree', compare: false },
            rpc,
            'sample.mp3',
            'audio/mpeg',
            new AbortController().signal,
            progress,
        );

        expect(loaded.uri).toBe('blob:mock-url');
        expect(createObjectURL).toHaveBeenCalledTimes(1);
        expect(progress).toHaveBeenCalledWith({ received: 4, total: 4 });
        loaded.cleanup();
        expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-url');
        createObjectURL.mockRestore();
        revokeObjectURL.mockRestore();
    });

    it('streams to a native temp file with ASCII extension and cleans up on exit', async () => {
        mocks.platformOS = 'ios';
        const write = vi.fn();
        const close = vi.fn();
        mocks.openFileWriteSink.mockReturnValue({
            uri: 'file:///cache/file-media-1/media.mp4',
            write,
            close,
            remove: vi.fn(),
        });
        const rpc = makeRpc();

        const loaded = await loadFileMedia(
            { path: '视频 1.MP4', repoPath: '/repo', version: 'worktree', compare: false },
            rpc,
            '视频 1.MP4',
            'video/mp4',
            new AbortController().signal,
            vi.fn(),
        );

        expect(mocks.openFileWriteSink).toHaveBeenCalledWith(
            expect.anything(),
            'media.mp4',
            { createDirectory: true },
        );
        expect(write).toHaveBeenCalledTimes(1);
        expect(close).toHaveBeenCalledTimes(1);
        expect(loaded.uri).toBe('file:///cache/file-media-1/media.mp4');

        loaded.cleanup();
        expect(mocks.directoryDelete).toHaveBeenCalledTimes(1);
    });

    it('cleans up the native temp directory when download fails', async () => {
        mocks.platformOS = 'ios';
        const close = vi.fn();
        mocks.openFileWriteSink.mockReturnValue({
            uri: 'file:///cache/file-media-err/media.mp3',
            write: vi.fn(),
            close,
            remove: vi.fn(),
        });
        const rpc = makeRpc();
        rpc.chunk.mockRejectedValue(new Error('Network lost'));

        await expect(
            loadFileMedia(
                { path: 'sample.mp3', repoPath: '/repo', version: 'worktree', compare: false },
                rpc,
                'sample.mp3',
                'audio/mpeg',
                new AbortController().signal,
                vi.fn(),
            ),
        ).rejects.toThrow('Network lost');

        expect(close).toHaveBeenCalled();
        expect(mocks.directoryDelete).toHaveBeenCalledTimes(1);
    });
});
