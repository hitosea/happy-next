import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
// @ts-expect-error react-test-renderer does not ship types in this workspace.
import { create } from 'react-test-renderer';
import type { SharedFile } from 'happy-wire';

const mocks = vi.hoisted(() => ({
    readSharedFileMediaUri: vi.fn(),
    loadSharedFileMedia: vi.fn(),
    shareAsync: vi.fn(),
    isAvailableAsync: vi.fn(),
    modalAlert: vi.fn(),
    copiedTargets: [] as string[],
    deletedDirs: [] as string[],
    existingUris: new Set<string>(),
}));

vi.mock('react-native', () => ({
    Platform: { OS: 'ios' },
}));
vi.mock('expo-file-system', () => ({
    Paths: { cache: '/cache' },
    Directory: class MockDirectory {
        uri: string;
        exists = false;
        constructor(base: string, name: string) {
            this.uri = `${base}/${name}`;
        }
        create() {
            this.exists = true;
        }
        delete() {
            this.exists = false;
            mocks.deletedDirs.push(this.uri);
        }
    },
    File: class MockFile {
        uri: string;
        exists: boolean;
        constructor(parentOrUri: string | { uri: string }, name?: string) {
            if (typeof parentOrUri === 'string') {
                this.uri = parentOrUri;
                this.exists = mocks.existingUris.has(parentOrUri);
            } else {
                this.uri = `${parentOrUri.uri}/${name}`;
                this.exists = false;
            }
        }
        copy(target: { uri: string; exists: boolean }) {
            target.exists = true;
            mocks.copiedTargets.push(target.uri);
        }
    },
}));
vi.mock('expo-sharing', () => ({
    isAvailableAsync: (...args: unknown[]) => mocks.isAvailableAsync(...args),
    shareAsync: (...args: unknown[]) => mocks.shareAsync(...args),
}));
vi.mock('@/modal', () => ({
    Modal: { alert: (...args: unknown[]) => mocks.modalAlert(...args) },
}));
vi.mock('@/text', () => ({
    t: (key: string) => key,
}));
vi.mock('@/sync/sharedFiles', () => ({
    readSharedFileMediaUri: (...args: unknown[]) => mocks.readSharedFileMediaUri(...args),
    loadSharedFileMedia: (...args: unknown[]) => mocks.loadSharedFileMedia(...args),
}));

import { FilePreviewLoadError } from '@/components/FilePreview/loadFilePreview';
import { useSharedFileSave } from './useSharedFileSave';

const file: SharedFile = {
    path: '/tmp/clip.mp4',
    name: 'clip.mp4',
    size: 1_000_000,
    mimeType: 'video/mp4',
    version: 'v1',
};

let captured: ReturnType<typeof useSharedFileSave> | null = null;

function Probe() {
    captured = useSharedFileSave('session-1', file);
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
    mocks.readSharedFileMediaUri.mockReset();
    mocks.loadSharedFileMedia.mockReset();
    mocks.shareAsync.mockReset().mockResolvedValue(undefined);
    mocks.isAvailableAsync.mockReset().mockResolvedValue(true);
    mocks.modalAlert.mockReset();
    mocks.copiedTargets.length = 0;
    mocks.deletedDirs.length = 0;
    mocks.existingUris.clear();
    captured = null;
});

afterEach(async () => {
    await act(async () => {
        renderer?.unmount();
    });
    renderer = undefined;
});

describe('useSharedFileSave', () => {
    it('shares directly from local cache without downloading again', async () => {
        const cachedUri = 'file:///cache/shared-files/abc.mp4';
        mocks.existingUris.add(cachedUri);
        mocks.readSharedFileMediaUri.mockResolvedValue(cachedUri);
        const state = await renderProbe();

        await act(async () => {
            await state.start();
        });

        expect(mocks.loadSharedFileMedia).not.toHaveBeenCalled();
        expect(mocks.copiedTargets).toHaveLength(1);
        expect(mocks.copiedTargets[0]).toMatch(/\/clip\.mp4$/);
        expect(mocks.shareAsync).toHaveBeenCalledWith(
            mocks.copiedTargets[0],
            expect.objectContaining({ mimeType: 'video/mp4', dialogTitle: 'clip.mp4' }),
        );
        expect(mocks.deletedDirs).toHaveLength(1);
    });

    it('downloads into shared cache on cache miss, reports progress, and then shares', async () => {
        const downloadedUri = 'file:///cache/shared-files/fresh.mp4';
        mocks.readSharedFileMediaUri.mockResolvedValue(null);
        mocks.loadSharedFileMedia.mockImplementation(
            async (_session: string, _file: SharedFile, _signal: AbortSignal, onProgress: (p: any) => void) => {
                onProgress({ received: 500_000, total: 1_000_000 });
                mocks.existingUris.add(downloadedUri);
                return downloadedUri;
            },
        );
        const state = await renderProbe();

        await act(async () => {
            await state.start();
        });

        expect(mocks.loadSharedFileMedia).toHaveBeenCalledTimes(1);
        expect(mocks.shareAsync).toHaveBeenCalledWith(
            expect.stringMatching(/\/clip\.mp4$/),
            expect.objectContaining({ mimeType: 'video/mp4', dialogTitle: 'clip.mp4' }),
        );
        expect(captured?.downloading).toBe(false);
        expect(captured?.progress).toBeNull();
    });

    it('re-downloads into cache when the indexed cached file disappeared from disk', async () => {
        const staleUri = 'file:///cache/shared-files/gone.mp4';
        const freshUri = 'file:///cache/shared-files/rebuilt.mp4';
        mocks.readSharedFileMediaUri.mockResolvedValue(staleUri);
        mocks.loadSharedFileMedia.mockImplementation(async () => {
            mocks.existingUris.add(freshUri);
            return freshUri;
        });
        const state = await renderProbe();

        await act(async () => {
            await state.start();
        });

        expect(mocks.loadSharedFileMedia).toHaveBeenCalledTimes(1);
        expect(mocks.shareAsync).toHaveBeenCalledTimes(1);
    });

    it('shows the size-limit error when download is refused as too_large', async () => {
        mocks.readSharedFileMediaUri.mockResolvedValue(null);
        mocks.loadSharedFileMedia.mockRejectedValue(new FilePreviewLoadError('too_large'));
        const state = await renderProbe();

        await act(async () => {
            await state.start();
        });

        expect(mocks.shareAsync).not.toHaveBeenCalled();
        expect(mocks.modalAlert).toHaveBeenCalledWith('common.error', 'files.preview.downloadTooLarge');
    });
});
