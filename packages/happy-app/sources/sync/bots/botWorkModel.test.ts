import { describe, expect, it } from 'vitest';
import type { BotRecord } from './botStore';
import {
    formatRelativeTimeZh,
    formatScheduleSpecSummary,
    parseBotMentionFromMessage,
    parseBotSuggestionsFromText,
} from './botWorkModel';

function makeBot(id: string, slug: string, name: string): BotRecord {
    return {
        id,
        slug,
        hostMachineId: 'machine-1',
        defaultAgent: 'claude',
        scopeMode: 'global',
        status: 'active',
        sortOrder: 0,
        homeSessionId: `home-${id}`,
        soulArtifactId: null,
        memoryArtifactId: null,
        nextItemSeq: 1,
        sealedConfig: 'e2e1:x',
        configVersion: 1,
        config: { name, permissionPolicy: 'default' },
        itemCounts: { needs_you: 0, working: 0, waiting: 0, done: 0 },
        createdAt: 1000,
        updatedAt: 1000,
    };
}

describe('botWorkModel', () => {
    it('formats schedule specs into concise Chinese summaries', () => {
        expect(formatScheduleSpecSummary({ kind: 'interval', everyMinutes: 240 })).toBe('每 4 小时');
        expect(formatScheduleSpecSummary({ kind: 'daily', hour: 3, minute: 0 })).toBe('每天 03:00');
        expect(formatScheduleSpecSummary({ kind: 'weekly', daysOfWeek: [1, 2, 3, 4, 5], hour: 9, minute: 0 })).toBe('工作日 09:00');
        expect(formatScheduleSpecSummary({ kind: 'weekly', daysOfWeek: [5], hour: 17, minute: 30 })).toBe('周五 17:30');
    });

    it('parses structured <bot_suggestions> JSON blocks cleanly', () => {
        const text = `巡检完成。\n<bot_suggestions>[{"title":"检查未推送提交","detail":"happy-next 有 3 个提交","sessionId":"sess-1"}]</bot_suggestions>`;
        const items = parseBotSuggestionsFromText(text, 1700000000000, 'msg1');
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({
            id: 'msg1_1700000000000_0',
            title: '检查未推送提交',
            detail: 'happy-next 有 3 个提交',
            sessionId: 'sess-1',
            source: 'look_around',
        });
    });

    it('matches leading @slug and @displayName summons accurately', () => {
        const bots = [
            makeBot('b1', 'happy-bot', 'Happy Bot'),
            makeBot('b2', 'watcher', '巡检小助手'),
        ];

        const bySlug = parseBotMentionFromMessage('@happy-bot 帮我盯完构建并排查报错', bots);
        expect(bySlug?.bot.id).toBe('b1');
        expect(bySlug?.instruction).toBe('帮我盯完构建并排查报错');

        const byName = parseBotMentionFromMessage('@巡检小助手：看下日志有没有报错', bots);
        expect(byName?.bot.id).toBe('b2');
        expect(byName?.instruction).toBe('看下日志有没有报错');

        // Should NOT falsely match a file path like @happy-bot-utils.ts
        expect(parseBotMentionFromMessage('@happy-bot-utils.ts check this', bots)).toBeNull();
        expect(parseBotMentionFromMessage('普通消息没有提及', bots)).toBeNull();
    });

    it('formats past and future relative times cleanly', () => {
        const now = new Date(2026, 11, 10, 14, 0, 0).getTime();
        expect(formatRelativeTimeZh(now - 20_000, now)).toBe('刚刚');
        expect(formatRelativeTimeZh(now - 6 * 60_000, now)).toBe('6 分钟前');
        expect(formatRelativeTimeZh(now + 2 * 3600_000, now)).toBe('今天 16:00');
    });
});
