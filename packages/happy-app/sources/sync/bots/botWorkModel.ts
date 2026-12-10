import type { ScheduleSpec } from 'happy-wire';
import type { BotRecord } from './botStore';

export type BotWorkSubTab = 'items' | 'sessions' | 'automations';

export interface BotSuggestionRecord {
    id: string;
    title: string;
    detail?: string;
    sessionId?: string;
    createdAt: number;
    source: 'look_around' | 'manual';
}

const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function pad2(n: number): string {
    return String(Math.max(0, Math.floor(n))).padStart(2, '0');
}

export function formatScheduleSpecSummary(spec: ScheduleSpec | null | undefined): string {
    if (!spec || typeof spec !== 'object') return '定时任务';
    switch (spec.kind) {
        case 'interval': {
            const mins = spec.everyMinutes ?? 60;
            if (mins % 60 === 0) {
                return `每 ${mins / 60} 小时`;
            }
            return `每 ${mins} 分钟`;
        }
        case 'daily':
            return `每天 ${pad2(spec.hour ?? 0)}:${pad2(spec.minute ?? 0)}`;
        case 'weekly': {
            const days = Array.isArray(spec.daysOfWeek) ? [...spec.daysOfWeek].sort((a, b) => a - b) : [];
            const time = `${pad2(spec.hour ?? 0)}:${pad2(spec.minute ?? 0)}`;
            if (days.length === 5 && days.join(',') === '1,2,3,4,5') {
                return `工作日 ${time}`;
            }
            if (days.length === 7) {
                return `每天 ${time}`;
            }
            const dayText = days.map((d) => WEEKDAY_NAMES[d] ?? `周${d}`).join('、');
            return `${dayText || '每周'} ${time}`;
        }
        case 'monthly':
            return `每月 ${spec.dayOfMonth ?? 1} 日 ${pad2(spec.hour ?? 0)}:${pad2(spec.minute ?? 0)}`;
        case 'cron':
            return `Cron (${spec.expression})`;
        case 'once': {
            const d = new Date(spec.runAt);
            if (Number.isNaN(d.getTime())) return '单次定时';
            return `${d.getMonth() + 1}月${d.getDate()}日 ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
        }
        default:
            return '定时任务';
    }
}

export function formatRelativeTimeZh(input: number | string | null | undefined, nowMs: number = Date.now()): string {
    if (input === null || input === undefined) return '';
    const ts = typeof input === 'number' ? input : Date.parse(input);
    if (!Number.isFinite(ts)) return '';

    const diffMs = ts - nowMs;
    const absMs = Math.abs(diffMs);

    // Past
    if (diffMs <= 0) {
        if (absMs < 60_000) return '刚刚';
        if (absMs < 3600_000) return `${Math.floor(absMs / 60_000)} 分钟前`;
        if (absMs < 24 * 3600_000) return `${Math.floor(absMs / 3600_000)} 小时前`;
        const d = new Date(ts);
        return `${d.getMonth() + 1}月${d.getDate()}日 ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    }

    // Future
    if (absMs < 60_000) return '1 分钟内';
    if (absMs < 3600_000) return `${Math.ceil(absMs / 60_000)} 分钟后`;
    const now = new Date(nowMs);
    const target = new Date(ts);
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const dayMs = 24 * 3600_000;
    const hhmm = `${pad2(target.getHours())}:${pad2(target.getMinutes())}`;
    if (ts < todayStart + dayMs) return `今天 ${hhmm}`;
    if (ts < todayStart + 2 * dayMs) return `明天 ${hhmm}`;
    return `${target.getMonth() + 1}月${target.getDate()}日 ${hhmm}`;
}

/**
 * Extracts structured Look around suggestions from a Bot reply containing
 * `<bot_suggestions>[...]</bot_suggestions>` JSON block.
 */
export function parseBotSuggestionsFromText(
    text: string,
    createdAt: number,
    idPrefix: string = 'sg',
): BotSuggestionRecord[] {
    if (!text) return [];
    const match = /<bot_suggestions>([\s\S]*?)<\/bot_suggestions>/i.exec(text);
    if (!match) return [];
    try {
        const parsed = JSON.parse(match[1].trim());
        if (!Array.isArray(parsed)) return [];
        const out: BotSuggestionRecord[] = [];
        parsed.forEach((raw, idx) => {
            if (!raw || typeof raw !== 'object') return;
            const title = typeof raw.title === 'string' ? raw.title.trim() : '';
            if (!title) return;
            const detail = typeof raw.detail === 'string' && raw.detail.trim() ? raw.detail.trim() : undefined;
            const sessionId = typeof raw.sessionId === 'string' && raw.sessionId.trim() ? raw.sessionId.trim() : undefined;
            const id = typeof raw.id === 'string' && raw.id.trim()
                ? raw.id.trim()
                : `${idPrefix}_${createdAt}_${idx}`;
            out.push({
                id,
                title: title.slice(0, 200),
                detail: detail?.slice(0, 500),
                sessionId,
                createdAt,
                source: 'look_around',
            });
        });
        return out;
    } catch {
        return [];
    }
}

export interface ParsedBotMention {
    bot: BotRecord;
    matchedToken: string;
    instruction: string;
}

/**
 * Detects a leading `@botSlug` or `@botName` summon inside an ordinary session message.
 * Matches longest token first so `@Happy Bot` wins over `@Happy`.
 */
export function parseBotMentionFromMessage(
    text: string,
    bots: readonly BotRecord[],
): ParsedBotMention | null {
    const trimmed = text.trim();
    if (!trimmed.startsWith('@') || bots.length === 0) {
        return null;
    }

    const candidates: Array<{ bot: BotRecord; token: string }> = [];
    for (const bot of bots) {
        if (bot.status === 'archived') continue;
        if (bot.slug) {
            candidates.push({ bot, token: `@${bot.slug}` });
        }
        const displayName = bot.config?.name?.trim();
        if (displayName && displayName.toLowerCase() !== bot.slug.toLowerCase()) {
            candidates.push({ bot, token: `@${displayName}` });
        }
    }

    candidates.sort((a, b) => b.token.length - a.token.length);

    const lower = trimmed.toLowerCase();
    for (const cand of candidates) {
        const tokenLower = cand.token.toLowerCase();
        if (!lower.startsWith(tokenLower)) continue;
        const restRaw = trimmed.slice(cand.token.length);
        // Must be followed by end-of-string, whitespace, or CJK/ASCII punctuation
        if (restRaw.length > 0 && !/^[\s,，:：;；!！?？。.、\n]/.test(restRaw)) {
            continue;
        }
        const instruction = restRaw.replace(/^[\s,，:：]+/, '').trim();
        return {
            bot: cand.bot,
            matchedToken: cand.token,
            instruction,
        };
    }

    return null;
}
