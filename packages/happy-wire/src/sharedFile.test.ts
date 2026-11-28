import { describe, expect, it } from 'vitest';
import {
    extractMarkdownLocalImages,
    getSendFilePaths,
    isSendFileToolName,
    localImagePathFromMarkdownUrl,
    openSharedFileRequestSchema,
} from './sharedFile';

describe('localImagePathFromMarkdownUrl', () => {
    it.each([
        ['/tmp/chart.png', '/tmp/chart.png'],
        ['</tmp/my chart.png>', '/tmp/my chart.png'],
        ['/tmp/chart.png "Chart"', '/tmp/chart.png'],
        ['~/Desktop/a.png', '~/Desktop/a.png'],
        ['C:\\Users\\a\\b.png', 'C:\\Users\\a\\b.png'],
        ['file:///tmp/a%20b.png', '/tmp/a b.png'],
    ])('reads %s as a local path', (url, expected) => {
        expect(localImagePathFromMarkdownUrl(url)).toBe(expected);
    });

    it.each(['https://example.com/a.png', '//cdn/a.png', 'images/a.png', './a.png', 'data:image/png;base64,AAAA'])(
        'leaves %s alone', (url) => {
            expect(localImagePathFromMarkdownUrl(url)).toBeNull();
        },
    );
});

describe('extractMarkdownLocalImages', () => {
    it('finds local images in order without repeats', () => {
        const text = [
            'Here is the chart:',
            '![Chart](</tmp/out/my chart.png>)',
            'and inline ![x](/tmp/b.png) plus a remote ![r](https://e.com/r.png)',
            '![again](/tmp/b.png)',
        ].join('\n');
        expect(extractMarkdownLocalImages(text)).toEqual(['/tmp/out/my chart.png', '/tmp/b.png']);
    });

    it('ignores links that are not images', () => {
        expect(extractMarkdownLocalImages('[file](/tmp/a.png)')).toEqual([]);
    });
});

describe('send_file helpers', () => {
    it('recognizes every spelling of the tool', () => {
        for (const name of ['send_file', 'mcp__happy__send_file', 'happy__send_file', 'mcp:happy:send_file']) {
            expect(isSendFileToolName(name)).toBe(true);
        }
        expect(isSendFileToolName('mcp__other__send_file_x')).toBe(false);
    });

    it('reads paths as objects or strings', () => {
        expect(getSendFilePaths({ files: [{ path: '/a.pdf' }, '/b.png', { path: '' }, 3] })).toEqual(['/a.pdf', '/b.png']);
        expect(getSendFilePaths(null)).toEqual([]);
    });
});

describe('openSharedFileRequestSchema', () => {
    it('takes exactly one of callId and path', () => {
        expect(openSharedFileRequestSchema.safeParse({ sessionId: 's', path: '/a.png', variant: 'thumbnail' }).success).toBe(true);
        expect(openSharedFileRequestSchema.safeParse({ sessionId: 's', callId: 'c', variant: 'original' }).success).toBe(true);
        expect(openSharedFileRequestSchema.safeParse({ sessionId: 's', variant: 'original' }).success).toBe(false);
        expect(openSharedFileRequestSchema.safeParse({ sessionId: 's', callId: 'c', path: '/a', variant: 'original' }).success).toBe(false);
    });
});
