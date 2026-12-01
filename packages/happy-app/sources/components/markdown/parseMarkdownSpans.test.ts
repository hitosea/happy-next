import { describe, it, expect } from 'vitest';
import { parseMarkdownSpans } from './parseMarkdownSpans';

describe('parseMarkdownSpans links', () => {
    it('parses common inline styles', () => {
        const input = '**加粗** *斜体* ***粗斜体*** ~~删除~~ <u>下划线</u> `code`';
        const spans = parseMarkdownSpans(input, false);

        expect(spans).toEqual([
            { styles: ['bold'], text: '加粗', url: null },
            { styles: [], text: ' ', url: null },
            { styles: ['italic'], text: '斜体', url: null },
            { styles: [], text: ' ', url: null },
            { styles: ['bold', 'italic'], text: '粗斜体', url: null },
            { styles: [], text: ' ', url: null },
            { styles: ['strikethrough'], text: '删除', url: null },
            { styles: [], text: ' ', url: null },
            { styles: ['underline'], text: '下划线', url: null },
            { styles: [], text: ' ', url: null },
            { styles: ['code'], text: 'code', url: null },
        ]);
    });

    it('does not parse markdown inside inline code', () => {
        const input = '`**not bold**` and **bold**';
        const spans = parseMarkdownSpans(input, false);

        expect(spans).toEqual([
            { styles: ['code'], text: '**not bold**', url: null },
            { styles: [], text: ' and ', url: null },
            { styles: ['bold'], text: 'bold', url: null },
        ]);
    });

    it('parses links nested inside bold formatting', () => {
        const input = '**[#30592](dootask://task/30592)**';
        const spans = parseMarkdownSpans(input, false);

        expect(spans).toEqual([
            { styles: ['bold'], text: '#30592', url: 'dootask://task/30592' },
        ]);
    });

    it('parses links nested inside italic formatting', () => {
        const input = '*[#30592](dootask://task/30592)*';
        const spans = parseMarkdownSpans(input, false);

        expect(spans).toEqual([
            { styles: ['italic'], text: '#30592', url: 'dootask://task/30592' },
        ]);
    });

    it('parses file links with parentheses and brackets in URL', () => {
        const input = '[file.tsx:103](/home/coder/workspaces/happy/packages/happy-app/sources/app/(app)/session/[id]/file.tsx:103)';
        const spans = parseMarkdownSpans(input, false);

        expect(spans).toEqual([
            {
                styles: [],
                text: 'file.tsx:103',
                url: '/home/coder/workspaces/happy/packages/happy-app/sources/app/(app)/session/[id]/file.tsx:103',
            },
        ]);
    });

    it('keeps surrounding text when parsing path-like links', () => {
        const input = 'See [file.tsx:103](/repo/(app)/session/[id]/file.tsx:103) now';
        const spans = parseMarkdownSpans(input, false);

        expect(spans).toEqual([
            { styles: [], text: 'See ', url: null },
            { styles: [], text: 'file.tsx:103', url: '/repo/(app)/session/[id]/file.tsx:103' },
            { styles: [], text: ' now', url: null },
        ]);
    });

    it('parses links with angle-bracket destinations', () => {
        const input = '[file.tsx:103](</home/coder/workspaces/happy/packages/happy-app/sources/app/(app)/session/[id]/file.tsx:103>)';
        const spans = parseMarkdownSpans(input, false);

        expect(spans).toEqual([
            {
                styles: [],
                text: 'file.tsx:103',
                url: '/home/coder/workspaces/happy/packages/happy-app/sources/app/(app)/session/[id]/file.tsx:103',
            },
        ]);
    });
    it('parses links whose text contains balanced brackets', () => {
        const input = '详情页 [machine/[id].tsx](file:///repo/sources/app/(app)/machine/[id].tsx) 中的';
        const spans = parseMarkdownSpans(input, false);

        expect(spans).toEqual([
            { styles: [], text: '详情页 ', url: null },
            { styles: [], text: 'machine/[id].tsx', url: 'file:///repo/sources/app/(app)/machine/[id].tsx' },
            { styles: [], text: ' 中的', url: null },
        ]);
    });

    it('keeps bare bracketed text as plain text next to links', () => {
        const spans = parseMarkdownSpans('arr[0] and [a] then [b](http://b.com)', false);

        expect(spans).toEqual([
            { styles: [], text: 'arr', url: null },
            { styles: [], text: '[0]', url: null },
            { styles: [], text: ' and ', url: null },
            { styles: [], text: '[a]', url: null },
            { styles: [], text: ' then ', url: null },
            { styles: [], text: 'b', url: 'http://b.com' },
        ]);
    });

    it('links only the inner part when the outer bracket is unbalanced', () => {
        const spans = parseMarkdownSpans('[x [y](http://y.com)', false);

        expect(spans).toEqual([
            { styles: [], text: '[x ', url: null },
            { styles: [], text: 'y', url: 'http://y.com' },
        ]);
    });

    it('does not backtrack catastrophically on an unterminated link url', () => {
        const input = '[file.tsx](file:///home/coder/workspaces/happy-next/packages/happy-app/sources/app/(app)/machine/[id].tsx';
        const start = Date.now();
        const spans = parseMarkdownSpans(input + ' ' + input, false);

        expect(Date.now() - start).toBeLessThan(100);
        expect(spans.every((span) => span.url === null)).toBe(true);
    });

    it('does not backtrack catastrophically on an unterminated link text', () => {
        const input = '[' + 'a[b]'.repeat(200);
        const start = Date.now();
        const spans = parseMarkdownSpans(input, false);

        expect(Date.now() - start).toBeLessThan(100);
        expect(spans.every((span) => span.url === null)).toBe(true);
    });
});
