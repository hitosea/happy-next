import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { SHARED_IMAGE_INLINE_LIMIT } from 'happy-wire';
import { createSharedFileHandlers } from './sharedFileHandlers';
import { grantSharedFile, shareMarkdownImages, shareSendFileInput } from './sharedFileStore';
import { loadSharp } from './sharedFileThumbnail';
import { readImageInfo } from './imageInfo';

const config = vi.hoisted(() => ({ home: '', thumbnails: true }));
vi.mock('@/configuration', () => ({ configuration: { get happyHomeDir() { return config.home; } } }));
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn() } }));
vi.mock('./sharedFileThumbnail', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./sharedFileThumbnail')>();
    return {
        ...actual,
        makeThumbnail: (key: string, read: () => Promise<Buffer>) => config.thumbnails ? actual.makeThumbnail(key, read) : Promise.resolve(null),
    };
});

let root: string;
let workspace: string;

async function makePng(width: number, height: number, noise = false) {
    const channels = 3;
    const raw = Buffer.alloc(width * height * channels, 128);
    if (noise) for (let i = 0; i < raw.length; i++) raw[i] = (i * 7919) % 251;
    return sharp(raw, { raw: { width, height, channels } }).png({ compressionLevel: 0 }).toBuffer();
}

async function fetchAll(handlers: ReturnType<typeof createSharedFileHandlers>, request: object) {
    const opened = await handlers.open(request);
    if (!opened.success) return opened;
    const parts: Buffer[] = [];
    let offset = 0;
    for (;;) {
        const chunk = await handlers.chunk({ token: opened.token, offset });
        if (!chunk.success) throw new Error(chunk.error);
        parts.push(Buffer.from(chunk.content, 'base64'));
        offset = chunk.nextOffset;
        if (chunk.done) break;
    }
    await handlers.close({ token: opened.token });
    return { ...opened, data: Buffer.concat(parts) };
}

beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'happy-shared-file-'));
    config.home = join(root, 'home');
    config.thumbnails = true;
    workspace = join(root, 'workspace');
    await mkdir(workspace);
    await loadSharp();
});

afterEach(async () => {
    await rm(root, { recursive: true, force: true });
});

describe('shared file grants', () => {
    it('describes an embedded image with its size and grants it by path', async () => {
        await writeFile(join(workspace, 'chart.png'), await makePng(40, 20));
        const [image] = shareMarkdownImages('s1', workspace, 'See ![chart](chart.png) and ![c](</missing.png>)');
        // A relative destination is no local path to the Markdown extractor
        expect(image).toBeUndefined();

        const shared = shareMarkdownImages('s1', workspace, `See ![chart](<${join(workspace, 'chart.png')}>)`);
        expect(shared).toEqual([expect.objectContaining({
            src: join(workspace, 'chart.png'), name: 'chart.png', mimeType: 'image/png',
            image: { width: 40, height: 20 }, thumbnail: true,
        })]);
    });

    it('does not grant a non-image a Markdown image names', async () => {
        await writeFile(join(workspace, 'notes.png'), 'not an image');
        expect(shareMarkdownImages('s1', workspace, `![x](${join(workspace, 'notes.png')})`)).toEqual([]);
    });

    it('describes send_file paths and skips missing ones', async () => {
        await writeFile(join(workspace, 'report.pdf'), '%PDF-1.4');
        const input = shareSendFileInput('s1', workspace, { files: [{ path: 'report.pdf' }, { path: '/nope/x.zip' }] }) as { _files: unknown[] };
        expect(input._files).toEqual([expect.objectContaining({ name: 'report.pdf', size: 8, mimeType: 'application/pdf' })]);
    });

    it('describes audio and video media with playable MIME types', async () => {
        await writeFile(join(workspace, 'voice.m4a'), 'fake-audio');
        await writeFile(join(workspace, 'clip.mp4'), 'fake-video');
        const input = shareSendFileInput('s1', workspace, {
            files: [{ path: 'voice.m4a' }, { path: 'clip.mp4' }],
        }) as { _files: unknown[] };
        expect(input._files).toEqual([
            expect.objectContaining({ name: 'voice.m4a', mimeType: 'audio/mp4' }),
            expect.objectContaining({ name: 'clip.mp4', mimeType: 'video/mp4' }),
        ]);
    });
});

describe('shared file RPC', () => {
    it('serves a thumbnail no larger than the edge and the original as is', async () => {
        const path = join(workspace, 'big.png');
        const original = await makePng(2000, 1000);
        await writeFile(path, original);
        grantSharedFile('s1', workspace, path);
        const handlers = createSharedFileHandlers();

        const thumbnail = await fetchAll(handlers, { sessionId: 's1', path, variant: 'thumbnail' });
        expect(thumbnail).toMatchObject({ success: true, mimeType: 'image/webp', kind: 'image' });
        const meta = await sharp((thumbnail as { data: Buffer }).data).metadata();
        expect([meta.width, meta.height]).toEqual([768, 384]);

        const full = await fetchAll(handlers, { sessionId: 's1', path, variant: 'original' });
        expect((full as { data: Buffer }).data.equals(original)).toBe(true);
    });

    it('refuses paths that were never granted, other sessions, and swapped files', async () => {
        const path = join(workspace, 'a.png');
        await writeFile(path, await makePng(4, 4));
        grantSharedFile('s1', workspace, path);

        expect(await createSharedFileHandlers().open({ sessionId: 's1', path: join(workspace, 'b.png'), variant: 'original' }))
            .toMatchObject({ success: false, code: 'denied' });
        expect(await createSharedFileHandlers('s2').open({ sessionId: 's1', path, variant: 'original' }))
            .toMatchObject({ success: false, code: 'denied' });

        await writeFile(join(workspace, 'other.png'), await makePng(4, 4));
        await rename(join(workspace, 'other.png'), path);
        expect(await createSharedFileHandlers().open({ sessionId: 's1', path, variant: 'original' }))
            .toMatchObject({ success: false, code: 'denied', error: 'file_changed' });
    });

    it('without thumbnails serves small images whole and refuses large ones', async () => {
        config.thumbnails = false;
        const small = join(workspace, 'small.png');
        const large = join(workspace, 'large.png');
        await writeFile(small, await makePng(8, 8));
        const largeData = await makePng(1200, 1200, true);
        expect(largeData.length).toBeGreaterThan(SHARED_IMAGE_INLINE_LIMIT);
        await writeFile(large, largeData);
        grantSharedFile('s1', workspace, small);
        grantSharedFile('s1', workspace, large);
        const handlers = createSharedFileHandlers();

        expect(await fetchAll(handlers, { sessionId: 's1', path: small, variant: 'thumbnail' })).toMatchObject({ success: true, mimeType: 'image/png' });
        expect(await handlers.open({ sessionId: 's1', path: large, variant: 'thumbnail' })).toMatchObject({ success: false, code: 'too_large' });
    });

    it('serves an audio file with its media MIME type and bytes', async () => {
        const path = join(workspace, 'sample.m4a');
        const data = Buffer.from('fake-m4a-bytes');
        await writeFile(path, data);
        grantSharedFile('s1', workspace, path);
        const opened = await fetchAll(createSharedFileHandlers(), { sessionId: 's1', path, variant: 'original' });
        expect(opened).toMatchObject({ success: true, kind: 'file', mimeType: 'audio/mp4' });
        expect((opened as { data: Buffer }).data.equals(data)).toBe(true);
    });
});

describe('readImageInfo', () => {
    it('swaps the sides of a JPEG its EXIF turns a quarter', async () => {
        const jpeg = await sharp(Buffer.alloc(30 * 10 * 3, 90), { raw: { width: 30, height: 10, channels: 3 } })
            .jpeg().withMetadata({ orientation: 6 }).toBuffer();
        expect(readImageInfo(jpeg)).toEqual({ mimeType: 'image/jpeg', width: 10, height: 30 });
    });

    it('reads WebP and GIF sizes', async () => {
        const webp = await sharp(Buffer.alloc(12 * 7 * 3, 90), { raw: { width: 12, height: 7, channels: 3 } }).webp().toBuffer();
        expect(readImageInfo(webp)).toEqual({ mimeType: 'image/webp', width: 12, height: 7 });
        const gif = await sharp(Buffer.alloc(5 * 9 * 3, 90), { raw: { width: 5, height: 9, channels: 3 } }).gif().toBuffer();
        expect(readImageInfo(gif)).toEqual({ mimeType: 'image/gif', width: 5, height: 9 });
    });
});
