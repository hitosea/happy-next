import { describe, expect, it } from 'vitest';
import { parseMarkdownBlock, splitTableRow } from './parseMarkdownBlock';

describe('parseMarkdownBlock', () => {
    it('preserves indentation depth for nested bullet and numbered lists', () => {
        const markdown = [
            '- parent',
            '  - child',
            '    - grandchild',
            '',
            '1. first',
            '  2. second',
        ].join('\n');

        const blocks = parseMarkdownBlock(markdown);

        expect(blocks).toHaveLength(2);

        const bulletList = blocks[0];
        expect(bulletList.type).toBe('list');
        if (bulletList.type !== 'list') throw new Error('Expected list block');
        expect(bulletList.items.map(item => item.depth)).toEqual([0, 1, 2]);
        expect(bulletList.items.map(item => item.spans[0]?.text)).toEqual(['parent', 'child', 'grandchild']);

        const numberedList = blocks[1];
        expect(numberedList.type).toBe('numbered-list');
        if (numberedList.type !== 'numbered-list') throw new Error('Expected numbered-list block');
        expect(numberedList.items.map(item => item.depth)).toEqual([0, 1]);
        expect(numberedList.items.map(item => item.number)).toEqual([1, 2]);
        expect(numberedList.items.map(item => item.spans[0]?.text)).toEqual(['first', 'second']);
    });

    it('preserves depth for nested blockquotes', () => {
        const markdown = [
            '> 一级引用',
            '>> 二级引用',
            '>>> 三级引用',
        ].join('\n');

        const blocks = parseMarkdownBlock(markdown);

        expect(blocks).toHaveLength(1);
        const quote = blocks[0];
        expect(quote.type).toBe('blockquote');
        if (quote.type !== 'blockquote') throw new Error('Expected blockquote block');
        expect(quote.content.map(item => item.depth)).toEqual([1, 2, 3]);
        expect(quote.content.map(item => item.spans[0]?.text)).toEqual(['一级引用', '二级引用', '三级引用']);
    });

    it('preserves bullet lists inside blockquotes', () => {
        const markdown = [
            '> 引用里的说明',
            '> - 引用里的列表项 A',
            '> - 引用里的列表项 B',
        ].join('\n');

        const blocks = parseMarkdownBlock(markdown);

        expect(blocks).toHaveLength(1);
        const quote = blocks[0];
        expect(quote.type).toBe('blockquote');
        if (quote.type !== 'blockquote') throw new Error('Expected blockquote block');
        expect(quote.content.map(item => item.list ?? null)).toEqual([null, 'bullet', 'bullet']);
        expect(quote.content.map(item => item.spans[0]?.text)).toEqual(['引用里的说明', '引用里的列表项 A', '引用里的列表项 B']);
    });

    it('keeps an empty first header cell renderable in markdown tables', () => {
        const markdown = [
            '| | 场景 A | 场景 B |',
            '|---|---|---|',
            '| **用户位置** | 手机/远程 | 终端前 |',
        ].join('\n');

        const blocks = parseMarkdownBlock(markdown);

        expect(blocks).toHaveLength(1);
        expect(blocks[0].type).toBe('table');

        const table = blocks[0];
        if (table.type !== 'table') throw new Error('Expected table block');

        expect(table.headers[0]).toEqual([
            { styles: [], text: '\u200B', url: null },
        ]);
    });

    it('converts <br> tags to newlines in table cells while preserving inline code and non-table text', () => {
        const markdown = [
            '正文里的<br>不换行',
            '',
            '| 列一<br>副标题 | 说明 |',
            '| --- | --- |',
            '| **第一行<br/>第二行** | 1. foo <br /> 2. bar `<br>` <BR>3. baz |',
        ].join('\n');

        const blocks = parseMarkdownBlock(markdown);

        expect(blocks).toHaveLength(2);

        const paragraph = blocks[0];
        expect(paragraph.type).toBe('text');
        if (paragraph.type !== 'text') throw new Error('Expected text block');
        expect(paragraph.content).toEqual([
            { styles: [], text: '正文里的<br>不换行', url: null },
        ]);

        const table = blocks[1];
        expect(table.type).toBe('table');
        if (table.type !== 'table') throw new Error('Expected table block');

        expect(table.headers[0]).toEqual([
            { styles: [], text: '列一\n副标题', url: null },
        ]);
        expect(table.rows[0][0]).toEqual([
            { styles: ['bold'], text: '第一行\n第二行', url: null },
        ]);
        expect(table.rows[0][1]).toEqual([
            { styles: [], text: '1. foo\n2. bar ', url: null },
            { styles: ['code'], text: '<br>', url: null },
            { styles: [], text: '\n3. baz', url: null },
        ]);
    });

    it('keeps escaped pipes inside table cells (including inline code spans) and unescapes them', () => {
        const markdown = [
            '| 优先级 | 命令 | 核心功能 |',
            '|---|---|---|',
            '| **P2** | **`/review [base\\|commit\\|custom]`** | 跨 Agent 统一代码审查命令 |',
            '| **P2** | f\\|oo | b\\\\|c |',
        ].join('\n');

        const blocks = parseMarkdownBlock(markdown);

        expect(blocks).toHaveLength(1);
        const table = blocks[0];
        expect(table.type).toBe('table');
        if (table.type !== 'table') throw new Error('Expected table block');

        expect(table.rows[0]).toHaveLength(3);
        expect(table.rows[0][0]).toEqual([{ styles: ['bold'], text: 'P2', url: null }]);
        expect(table.rows[0][1]).toEqual([
            { styles: ['bold', 'code'], text: '/review [base|commit|custom]', url: null },
        ]);
        expect(table.rows[0][2]).toEqual([{ styles: [], text: '跨 Agent 统一代码审查命令', url: null }]);

        // Single escaped pipe stays in cell; double backslash before pipe is a real delimiter
        expect(table.rows[1]).toHaveLength(4);
        expect(table.rows[1][1]).toEqual([{ styles: [], text: 'f|oo', url: null }]);
        expect(table.rows[1][2]).toEqual([{ styles: [], text: 'b\\\\', url: null }]);
        expect(table.rows[1][3]).toEqual([{ styles: [], text: 'c', url: null }]);

        // Trailing escaped pipe is cell content, not an outer delimiter; trailing \\| closes the row
        expect(splitTableRow('| a | b\\|')).toEqual(['a', 'b|']);
        expect(splitTableRow('| a | b\\\\|')).toEqual(['a', 'b\\\\']);
        expect(splitTableRow('| a | b\\\\\\|c |')).toEqual(['a', 'b\\\\|c']);
    });

    it('does not absorb a trailing line with only escaped pipes into a table', () => {
        const markdown = [
            '| Col A | Col B |',
            '| --- | --- |',
            '| 1 | 2 |',
            'plain \\| text',
        ].join('\n');

        const blocks = parseMarkdownBlock(markdown);

        expect(blocks).toHaveLength(2);
        expect(blocks[0].type).toBe('table');
        expect(blocks[1].type).toBe('text');
    });

    it('keeps nested markdown fences with an explicit inner language', () => {
        const markdown = [
            '```md',
            '```ts',
            'const value = 1;',
            '```',
            '```',
        ].join('\n');

        const blocks = parseMarkdownBlock(markdown);

        expect(blocks).toHaveLength(1);
        const first = blocks[0];
        expect(first.type).toBe('code-block');
        if (first.type !== 'code-block') throw new Error('Expected code-block');
        expect(first.language).toBe('md');
        expect(first.content).toBe([
            '```ts',
            'const value = 1;',
            '```',
        ].join('\n'));
    });

    it('keeps anonymous nested fences inside plain triple-backtick wrappers', () => {
        const markdown = [
            '```',
            '第一层内容',
            '```',
            '第二层内容',
            '```',
            '```',
        ].join('\n');

        const blocks = parseMarkdownBlock(markdown);

        expect(blocks).toHaveLength(1);
        const first = blocks[0];
        expect(first.type).toBe('code-block');
        if (first.type !== 'code-block') throw new Error('Expected code-block');
        expect(first.content).toBe([
            '第一层内容',
            '```',
            '第二层内容',
            '```',
        ].join('\n'));
    });

    it('does not swallow a later separate anonymous fenced block', () => {
        const markdown = [
            '```',
            '第一段代码',
            '```',
            '普通文本',
            '```',
            '第二段代码',
            '```',
        ].join('\n');

        const blocks = parseMarkdownBlock(markdown);

        expect(blocks).toHaveLength(3);
        expect(blocks[0].type).toBe('code-block');
        expect(blocks[1].type).toBe('text');
        expect(blocks[2].type).toBe('code-block');

        const secondBlock = blocks[2];
        if (secondBlock.type !== 'code-block') throw new Error('Expected second code-block');
        expect(secondBlock.content).toBe('第二段代码');
    });

    it('does not swallow a later separate language fenced block', () => {
        const markdown = [
            '```',
            '第一段代码',
            '```',
            '普通文本',
            '```ts',
            'const x = 1;',
            '```',
        ].join('\n');

        const blocks = parseMarkdownBlock(markdown);

        expect(blocks).toHaveLength(3);
        expect(blocks[0].type).toBe('code-block');
        expect(blocks[1].type).toBe('text');
        expect(blocks[2].type).toBe('code-block');
    });

    it('handles three consecutive anonymous fences with close-then-open semantics', () => {
        const markdown = [
            '```',
            'first',
            '```',
            '```',
            '```',
            'tail',
        ].join('\n');

        const blocks = parseMarkdownBlock(markdown);

        expect(blocks).toHaveLength(3);
        expect(blocks[0].type).toBe('code-block');
        expect(blocks[1].type).toBe('code-block');
        expect(blocks[2].type).toBe('text');
    });

    it('treats a four-backtick fence as a code block containing three-backtick fences', () => {
        const markdown = [
            '````',
            '```ts',
            'const x = 1;',
            '```',
            '````',
        ].join('\n');

        const blocks = parseMarkdownBlock(markdown);

        expect(blocks).toHaveLength(1);
        const first = blocks[0];
        expect(first.type).toBe('code-block');
        if (first.type !== 'code-block') throw new Error('Expected code-block');
        expect(first.language).toBe(null);
        expect(first.content).toBe([
            '```ts',
            'const x = 1;',
            '```',
        ].join('\n'));
    });

    it('keeps the info string on a four-backtick fence', () => {
        const markdown = [
            '````md',
            '```ts',
            'const x = 1;',
            '```',
            '````',
        ].join('\n');

        const blocks = parseMarkdownBlock(markdown);

        expect(blocks).toHaveLength(1);
        const first = blocks[0];
        expect(first.type).toBe('code-block');
        if (first.type !== 'code-block') throw new Error('Expected code-block');
        expect(first.language).toBe('md');
        expect(first.content).toBe([
            '```ts',
            'const x = 1;',
            '```',
        ].join('\n'));
    });

    it('does not close a four-backtick fence with a three-backtick line', () => {
        const markdown = [
            '````',
            'before',
            '```',
            'middle',
            '```',
            'after',
            '````',
        ].join('\n');

        const blocks = parseMarkdownBlock(markdown);

        expect(blocks).toHaveLength(1);
        const first = blocks[0];
        expect(first.type).toBe('code-block');
        if (first.type !== 'code-block') throw new Error('Expected code-block');
        expect(first.content).toBe([
            'before',
            '```',
            'middle',
            '```',
            'after',
        ].join('\n'));
    });

    it('parses HTML <img> tag as image block', () => {
        const markdown = '<img width="536" height="354" alt="Image" src="https://github.com/user-attachments/assets/bac39ded-f1f7-4430-a417-55d47a39e97f" />';
        const blocks = parseMarkdownBlock(markdown);

        expect(blocks).toHaveLength(1);
        expect(blocks[0]).toEqual({
            type: 'image',
            alt: 'Image',
            url: 'https://github.com/user-attachments/assets/bac39ded-f1f7-4430-a417-55d47a39e97f',
        });
    });

    it('parses HTML <img> tag without alt', () => {
        const markdown = '<img src="https://example.com/img.png" />';
        const blocks = parseMarkdownBlock(markdown);

        expect(blocks).toHaveLength(1);
        expect(blocks[0]).toEqual({
            type: 'image',
            alt: '',
            url: 'https://example.com/img.png',
        });
    });

    it('closes a four-backtick fence with a five-backtick line (longer fence allowed)', () => {
        const markdown = [
            '````',
            'hello',
            '`````',
            'tail',
        ].join('\n');

        const blocks = parseMarkdownBlock(markdown);

        expect(blocks).toHaveLength(2);
        const first = blocks[0];
        expect(first.type).toBe('code-block');
        if (first.type !== 'code-block') throw new Error('Expected code-block');
        expect(first.content).toBe('hello');
        expect(blocks[1].type).toBe('text');
    });
});
