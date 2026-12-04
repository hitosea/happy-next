import { describe, expect, it } from 'vitest';
import type { SharedFile, SharedImage } from 'happy-wire';
import type { Message } from '@/sync/typesMessage';
import {
    collectSessionGalleryImages,
    fallbackGalleryImageForTarget,
    findSessionGalleryTargetIndex,
    inferImageFileName,
} from './sessionImageGallery';

const sharedPng: SharedFile = {
    path: '/tmp/chart.png',
    name: 'chart.png',
    mimeType: 'image/png',
    size: 1024,
    version: 'v1',
    image: { width: 800, height: 600 },
    thumbnail: true,
};

const sharedJpg: SharedFile = {
    path: '/tmp/photo.jpg',
    name: 'photo.jpg',
    mimeType: 'image/jpeg',
    size: 2048,
    version: 'v2',
    image: { width: 1200, height: 900 },
    thumbnail: true,
};

const sharedPdf: SharedFile = {
    path: '/tmp/report.pdf',
    name: 'report.pdf',
    mimeType: 'application/pdf',
    size: 4096,
    version: 'v1',
};

const embeddedPng: SharedImage = {
    ...sharedPng,
    src: '/tmp/chart.png',
};

describe('collectSessionGalleryImages', () => {
    it('collects user uploads, AI markdown images, and send_file images in oldest-to-newest order', () => {
        // Store order is newest-first (index 0 = newest)
        const messages: Message[] = [
            {
                kind: 'tool-call',
                id: 'm4',
                localId: null,
                createdAt: 4000,
                tool: {
                    name: 'mcp__happy__send_file',
                    state: 'completed',
                    input: {
                        files: [
                            { path: '/tmp/report.pdf' },
                            { path: '/tmp/photo.jpg' },
                        ],
                        _files: [sharedPdf, sharedJpg],
                    },
                    createdAt: 4000,
                    startedAt: 4000,
                    completedAt: 4001,
                    description: null,
                },
                children: [],
            },
            {
                kind: 'agent-text',
                id: 'm3',
                localId: null,
                createdAt: 3000,
                text: [
                    '![remote](https://cdn.example.com/a.webp)',
                    '',
                    '![chart](/tmp/chart.png)',
                    '',
                    'Inline ![icon](https://cdn.example.com/b.png) and ![again](/tmp/chart.png)',
                ].join('\n'),
                meta: {
                    sharedImages: [embeddedPng],
                },
            },
            {
                kind: 'user-text',
                id: 'm2',
                localId: 'l2',
                createdAt: 2000,
                text: 'Compare with ![ref](https://cdn.example.com/ref.jpg)',
            },
            {
                kind: 'user-text',
                id: 'm1',
                localId: 'l1',
                createdAt: 1000,
                text: 'Here are two screenshots',
                images: [
                    { type: 'image', url: 'https://files.example.com/u1.png', width: 400, height: 300, mimeType: 'image/png' },
                    { type: 'image', url: 'https://files.example.com/u2.jpg', width: 800, height: 600, mimeType: 'image/jpeg' },
                ],
            },
        ];

        const gallery = collectSessionGalleryImages(messages, { showThinkingMessages: false });

        expect(gallery.map((item) => ({
            messageId: item.messageId,
            kind: item.kind,
            ref: item.kind === 'url' ? item.uri : item.file.path,
            name: item.name,
        }))).toEqual([
            { messageId: 'm1', kind: 'url', ref: 'https://files.example.com/u1.png', name: 'u1.png' },
            { messageId: 'm1', kind: 'url', ref: 'https://files.example.com/u2.jpg', name: 'u2.jpg' },
            { messageId: 'm2', kind: 'url', ref: 'https://cdn.example.com/ref.jpg', name: 'ref.jpg' },
            { messageId: 'm3', kind: 'url', ref: 'https://cdn.example.com/a.webp', name: 'a.webp' },
            { messageId: 'm3', kind: 'shared', ref: '/tmp/chart.png', name: 'chart.png' },
            { messageId: 'm3', kind: 'url', ref: 'https://cdn.example.com/b.png', name: 'b.png' },
            { messageId: 'm3', kind: 'shared', ref: '/tmp/chart.png', name: 'chart.png' },
            { messageId: 'm4', kind: 'shared', ref: '/tmp/photo.jpg', name: 'photo.jpg' },
        ]);

        // Duplicate embedded images in m3 resolve to their distinct exact slots
        expect(findSessionGalleryTargetIndex(gallery, {
            kind: 'markdown-shared',
            messageId: 'm3',
            slot: '1',
            file: embeddedPng,
        })).toBe(4);
        expect(findSessionGalleryTargetIndex(gallery, {
            kind: 'markdown-shared',
            messageId: 'm3',
            slot: '2:3',
            file: embeddedPng,
        })).toBe(6);

        // Uploaded image and send_file image resolve cleanly
        expect(findSessionGalleryTargetIndex(gallery, {
            kind: 'upload',
            messageId: 'm1',
            index: 1,
            uri: 'https://files.example.com/u2.jpg',
        })).toBe(1);
        expect(findSessionGalleryTargetIndex(gallery, {
            kind: 'send',
            messageId: 'm4',
            index: 1,
            file: sharedJpg,
        })).toBe(7);
    });

    it('skips hidden thinking messages, unshared local paths, and collapsed user markdown', () => {
        const longText = `![in-collapsed](https://cdn.example.com/hidden.png)\n${'x'.repeat(25_000)}`;
        const messages: Message[] = [
            {
                kind: 'agent-text',
                id: 'm3',
                localId: null,
                createdAt: 3000,
                isThinking: true,
                text: '![thought](https://cdn.example.com/thought.png)',
            },
            {
                kind: 'agent-text',
                id: 'm2',
                localId: null,
                createdAt: 2000,
                text: '![unshared](/tmp/not-granted.png)',
            },
            {
                kind: 'user-text',
                id: 'm1',
                localId: null,
                createdAt: 1000,
                text: longText,
                images: [{ type: 'image', url: 'https://files.example.com/still-visible.png', width: 400, height: 300, mimeType: 'image/png' }],
            },
        ];

        const withoutThinking = collectSessionGalleryImages(messages, { showThinkingMessages: false });
        expect(withoutThinking).toHaveLength(1);
        expect(withoutThinking[0]?.kind === 'url' ? withoutThinking[0].uri : null).toBe('https://files.example.com/still-visible.png');

        const withThinking = collectSessionGalleryImages(messages, { showThinkingMessages: true });
        expect(withThinking).toHaveLength(2);
        expect(withThinking[1]?.kind === 'url' ? withThinking[1].uri : null).toBe('https://cdn.example.com/thought.png');
    });

    it('handles HTML <img> tags and fallback matching', () => {
        const messages: Message[] = [
            {
                kind: 'agent-text',
                id: 'm1',
                localId: null,
                createdAt: 1000,
                text: '<img src="https://cdn.example.com/pasted.png" alt="pasted" />',
            },
        ];

        const gallery = collectSessionGalleryImages(messages, { showThinkingMessages: false });
        expect(gallery).toHaveLength(1);
        expect(findSessionGalleryTargetIndex(gallery, {
            kind: 'markdown-url',
            messageId: 'm1',
            slot: '999',
            url: 'https://cdn.example.com/pasted.png',
        })).toBe(0);

        const fallback = fallbackGalleryImageForTarget({
            kind: 'upload',
            messageId: 'missing',
            index: 0,
            uri: 'https://files.example.com/fallback',
            mimeType: 'image/jpeg',
        });
        expect(fallback).toMatchObject({
            kind: 'url',
            uri: 'https://files.example.com/fallback',
            name: 'image.jpg',
            mimeType: 'image/jpeg',
        });
    });

    it('infers sensible file names for URLs and data URIs', () => {
        expect(inferImageFileName('https://cdn.example.com/a/b/cat%20pic.png?size=large')).toBe('cat pic.png');
        expect(inferImageFileName('https://cdn.example.com/blob/12345', undefined, 'image/jpeg')).toBe('image.jpg');
        expect(inferImageFileName('data:image/png;base64,AAA', 'diagram')).toBe('diagram');
        expect(inferImageFileName('data:image/webp;base64,AAA', '', 'image/webp')).toBe('image.webp');
    });
});
