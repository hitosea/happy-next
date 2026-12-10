import { describe, expect, it } from 'vitest';
import {
    addFactToMemoryMarkdown,
    applyHistoryUndoToMemoryMarkdown,
    countBotMemoryLines,
    diffMemoryFactTexts,
    editFactInMemoryMarkdown,
    forgetFactFromMemoryMarkdown,
    parseBotMemoryFacts,
} from './botMemoryModel';

describe('botMemoryModel', () => {
    it('parses dated facts, source attribution, and ignores headings/code fences', () => {
        const md = [
            '# MEMORY.md',
            '',
            '- 2026-12-10 替换镜像前先备份旧标签 · from: APANG · 主会话',
            '- 2026-12-09 全部回复使用简体中文',
            '```ts',
            '- 2026-12-01 这行在代码块里不应解析为事实',
            '```',
            '- 无日期的普通记忆条目',
        ].join('\n');

        const facts = parseBotMemoryFacts(md);
        expect(facts).toHaveLength(3);
        expect(facts[0]).toMatchObject({
            date: '2026-12-10',
            text: '替换镜像前先备份旧标签',
            source: 'APANG · 主会话',
        });
        expect(facts[1]).toMatchObject({
            date: '2026-12-09',
            text: '全部回复使用简体中文',
            source: null,
        });
        expect(facts[2]).toMatchObject({
            date: null,
            text: '无日期的普通记忆条目',
            source: null,
        });
        expect(countBotMemoryLines(md)).toBe(8);
    });

    it('adds facts newest-first with deduplication and preserves headings', () => {
        const initial = '# MEMORY.md\n\n- 2026-12-09 旧约定\n';
        const added = addFactToMemoryMarkdown(initial, '新约定', { date: '2026-12-10' });
        expect(added.alreadyExists).toBe(false);
        expect(added.nextMarkdown).toBe('# MEMORY.md\n\n- 2026-12-10 新约定\n- 2026-12-09 旧约定\n');

        const dup = addFactToMemoryMarkdown(added.nextMarkdown, '  新约定  ', { date: '2026-12-10' });
        expect(dup.alreadyExists).toBe(true);
        expect(dup.nextMarkdown).toBe(added.nextMarkdown);
    });

    it('edits a fact in place while preserving its date and source', () => {
        const md = '# MEMORY.md\n\n- 2026-12-09 旧文案 · from: APANG\n';
        const res = editFactInMemoryMarkdown(md, '旧文案', '更新后的文案');
        expect(res.changed).toBe(true);
        expect(res.nextMarkdown).toBe('# MEMORY.md\n\n- 2026-12-09 更新后的文案 · from: APANG\n');
    });

    it('forgets a fact and supports surgical single-entry history undo without clobbering newer facts', () => {
        const md0 = '# MEMORY.md\n\n- 2026-12-09 事实 A\n- 2026-12-08 事实 B\n';
        const forgot = forgetFactFromMemoryMarkdown(md0, '事实 A');
        expect(forgot.removedTexts).toEqual(['事实 A']);
        expect(parseBotMemoryFacts(forgot.nextMarkdown).map((f) => f.text)).toEqual(['事实 B']);

        // User adds a brand-new fact C afterwards
        const withC = addFactToMemoryMarkdown(forgot.nextMarkdown, '事实 C', { date: '2026-12-10' }).nextMarkdown;

        // Surgically undo the earlier forget of A -> both C and A coexist!
        const undone = applyHistoryUndoToMemoryMarkdown(withC, {
            added: [],
            removed: ['事实 A'],
        });
        expect(undone.undone).toBe(true);
        expect(parseBotMemoryFacts(undone.nextMarkdown).map((f) => f.text)).toEqual([
            '事实 A',
            '事实 C',
            '事实 B',
        ]);
    });

    it('computes net fact diffs between two markdown revisions', () => {
        const before = '- 2026-12-09 A\n- 2026-12-09 B\n';
        const after = '- 2026-12-10 C\n- 2026-12-09 B\n';
        expect(diffMemoryFactTexts(before, after)).toEqual({
            added: ['C'],
            removed: ['A'],
        });
    });
});
