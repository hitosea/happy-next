import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
    Platform: { OS: 'web' },
}));

import { uploadChatImage, uploadChatImages } from './uploadChatImage';

const image = {
    uri: 'blob:local-image',
    width: 100,
    height: 80,
    mimeType: 'image/png',
};

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('uploadChatImage', () => {
    it('returns uploaded image metadata', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce({ blob: async () => new Blob(['image'], { type: 'image/png' }) })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({
                    success: true,
                    data: {
                        url: 'https://cdn.example.com/image.png',
                        width: 100,
                        height: 80,
                        mimeType: 'image/png',
                        thumbhash: 'hash',
                    },
                }),
            });
        vi.stubGlobal('fetch', fetchMock);

        await expect(uploadChatImage('session-1', image, 'token', 'https://api.example.com'))
            .resolves.toMatchObject({ url: 'https://cdn.example.com/image.png', width: 100, height: 80 });
        expect(fetchMock).toHaveBeenLastCalledWith(
            'https://api.example.com/v1/chat/upload-image',
            expect.objectContaining({ method: 'POST', signal: expect.any(AbortSignal) }),
        );
    });

    it('reports an HTTP upload failure', async () => {
        vi.stubGlobal('fetch', vi.fn()
            .mockResolvedValueOnce({ blob: async () => new Blob(['image'], { type: 'image/png' }) })
            .mockResolvedValueOnce({ ok: false, status: 503 }));

        await expect(uploadChatImage('session-1', image, 'token', 'https://api.example.com'))
            .rejects.toThrow('Upload failed: 503');
    });
});

describe('uploadChatImages', () => {
    it('uploads images concurrently within the limit and preserves order', async () => {
        const batch = Array.from({ length: 6 }, (_, idx) => ({
            uri: `blob:image-${idx + 1}`,
            width: 100,
            height: 80,
            mimeType: 'image/png',
        }));

        let inFlight = 0;
        let maxInFlight = 0;
        const uploaded = await uploadChatImages('session-1', batch, 'token', 'https://api.example.com', {
            concurrency: 3,
            uploadOne: async (_sid, img) => {
                inFlight++;
                maxInFlight = Math.max(maxInFlight, inFlight);
                const idx = Number(img.uri.split('-').pop());
                await new Promise((resolve) => setTimeout(resolve, (7 - idx) * 10));
                inFlight--;
                return {
                    type: 'image',
                    url: `https://cdn.example.com/${idx}.png`,
                    width: img.width,
                    height: img.height,
                    mimeType: img.mimeType,
                };
            },
        });

        expect(maxInFlight).toBeLessThanOrEqual(3);
        expect(maxInFlight).toBeGreaterThan(1);
        expect(uploaded.map((item) => item.url)).toEqual([
            'https://cdn.example.com/1.png',
            'https://cdn.example.com/2.png',
            'https://cdn.example.com/3.png',
            'https://cdn.example.com/4.png',
            'https://cdn.example.com/5.png',
            'https://cdn.example.com/6.png',
        ]);
    });
});
