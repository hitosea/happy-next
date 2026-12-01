import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FILE_ATTACHMENTS_DIR, stripAttachmentsFromPrompt } from 'happy-wire';
import type { ImageContent } from '@/api/types';
import { appendStagedImagesToPrompt, stageAndAppendImagesToPrompt, stageImagesToWorkspace } from './stageImages';

const tempDirs: string[] = [];

async function makeWorkspace(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'happy-stage-images-'));
    tempDirs.push(dir);
    return dir;
}

function fakeImage(url: string, mimeType = 'image/jpeg'): ImageContent {
    return { type: 'image', url, width: 100, height: 100, mimeType };
}

afterEach(async () => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()!;
        await rm(dir, { recursive: true, force: true });
    }
});

describe('stageImagesToWorkspace', () => {
    it('returns an empty list when no images are provided', async () => {
        const workspace = await makeWorkspace();
        expect(await stageImagesToWorkspace(workspace, [])).toEqual([]);
    });

    it('downloads images concurrently, preserves order, and uses MIME-based extensions', async () => {
        const workspace = await makeWorkspace();
        const images = [
            fakeImage('https://cdn.example/1', 'image/png'),
            fakeImage('https://cdn.example/2', 'image/jpeg'),
            fakeImage('https://cdn.example/3', 'image/webp'),
            fakeImage('https://cdn.example/4', 'image/gif'),
            fakeImage('https://cdn.example/5', 'image/png'),
        ];

        let inFlight = 0;
        let maxInFlight = 0;
        const paths = await stageImagesToWorkspace(workspace, images, {
            concurrency: 3,
            download: async (url) => {
                inFlight++;
                maxInFlight = Math.max(maxInFlight, inFlight);
                const idx = Number(url.split('/').pop());
                // Stagger completion so faster later items finish first
                await new Promise((resolve) => setTimeout(resolve, (6 - idx) * 10));
                inFlight--;
                const mimeByIdx: Record<number, string> = {
                    1: 'image/png',
                    2: 'image/jpeg',
                    3: 'image/webp',
                    4: 'image/gif',
                    5: 'image/png',
                };
                return {
                    buffer: Buffer.from(`bytes-${idx}`),
                    mimeType: mimeByIdx[idx]!,
                };
            },
        });

        expect(maxInFlight).toBeLessThanOrEqual(3);
        expect(maxInFlight).toBeGreaterThan(1);
        expect(paths).toHaveLength(5);
        expect(paths[0]).toMatch(/image-01\.png$/);
        expect(paths[1]).toMatch(/image-02\.jpg$/);
        expect(paths[2]).toMatch(/image-03\.webp$/);
        expect(paths[3]).toMatch(/image-04\.gif$/);
        expect(paths[4]).toMatch(/image-05\.png$/);

        for (let i = 0; i < paths.length; i++) {
            expect(paths[i]!.startsWith(join(workspace, FILE_ATTACHMENTS_DIR))).toBe(true);
            expect(await readFile(paths[i]!, 'utf8')).toBe(`bytes-${i + 1}`);
        }
    });

    it('cleans up the batch folder if any download fails', async () => {
        const workspace = await makeWorkspace();
        const images = [
            fakeImage('https://cdn.example/ok'),
            fakeImage('https://cdn.example/fail'),
        ];

        await expect(stageImagesToWorkspace(workspace, images, {
            download: async (url) => {
                if (url.endsWith('/fail')) throw new Error('network error');
                return { buffer: Buffer.from('ok'), mimeType: 'image/png' };
            },
        })).rejects.toThrow('network error');

        const folders = await readdir(join(workspace, FILE_ATTACHMENTS_DIR));
        expect(folders).toEqual([]);
    });
});

describe('appendStagedImagesToPrompt & stageAndAppendImagesToPrompt', () => {
    it('appends staged image paths and round-trips cleanly through stripAttachmentsFromPrompt', async () => {
        const workspace = await makeWorkspace();
        const prompt = await stageAndAppendImagesToPrompt(
            workspace,
            'Compare these screenshots',
            [fakeImage('https://cdn.example/a'), fakeImage('https://cdn.example/b')],
            {
                download: async (url) => ({
                    buffer: Buffer.from(url),
                    mimeType: 'image/jpeg',
                }),
            },
        );

        expect(prompt).toContain('Compare these screenshots\n\n<attached-images>\n');
        expect(prompt).toContain('image-01.jpg');
        expect(prompt).toContain('image-02.jpg');
        expect(stripAttachmentsFromPrompt(prompt)).toBe('Compare these screenshots');
    });

    it('returns only the attached-images block when user text is blank', () => {
        const prompt = appendStagedImagesToPrompt('   ', ['/tmp/image-01.png']);
        expect(prompt.startsWith('<attached-images>\n')).toBe(true);
        expect(stripAttachmentsFromPrompt(prompt)).toBe(prompt);
    });
});
