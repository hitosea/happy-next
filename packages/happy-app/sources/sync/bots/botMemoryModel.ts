/**
 * Pure structured model for Bot `MEMORY.md` facts, line capacity gauge,
 * per-fact edit/forget operations, and granular history diff / undo.
 *
 * Compatible with plain Markdown `MEMORY.md` files (one fact per list line:
 * `- YYYY-MM-DD <fact text> · from: <source>`), keeping headings, comments,
 * and code fences untouched.
 */

export const BOT_MEMORY_INDEX_LINE_CAP = 200;
export const BOT_MEMORY_SOURCE_SEPARATOR = ' · from: ';

export interface BotMemoryFact {
    /** Stable key derived from line index + text for React rendering. */
    id: string;
    /** 0-based line index in `MEMORY.md`. */
    line: number;
    /** Optional `YYYY-MM-DD` prefix date. */
    date: string | null;
    /** Plain fact text without bullet, date, or source suffix. */
    text: string;
    /** Optional source attribution written after ` · from: `. */
    source: string | null;
}

export type BotMemoryHistoryKind = 'add' | 'edit' | 'forget' | 'tidy' | 'undo' | 'raw';
export type BotMemoryHistoryAuthor = 'owner' | 'bot' | 'tidy-up';

export interface BotMemoryHistoryEntry {
    id: string;
    at: number;
    kind: BotMemoryHistoryKind;
    author: BotMemoryHistoryAuthor;
    summary: string;
    added: string[];
    removed: string[];
    undoable: boolean;
}

export interface BotMemoryTopicFile {
    name: string;
    lines: number;
    content: string;
    isArchive?: boolean;
}

const FENCE_LINE = /^\s*(?:`{3,}|~{3,})/;
const NOT_A_FACT = /^(?:#{1,6}(?:\s|$)|\||<!--|[\s*_=:-]+$)/;
const LIST_LINE = /^(\s*[-*•]\s+)(.*)$/;
const DATED_BODY = /^(\d{4}-\d{2}-\d{2})(?:\s*[:\u2013\u2014-]\s*|\s+)(.*)$/;
const SEED_INTRO = 'One line per fact, newest first. Longer notes go in memory/<topic>.md.';

function splitLines(text: string): { lines: string[]; eol: string } {
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    return { lines: text.split(/\r?\n/), eol };
}

export function formatIsoDate(date: Date = new Date()): string {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

export function countBotMemoryLines(text: string): number {
    const trimmed = text.trimEnd();
    return trimmed === '' ? 0 : trimmed.split(/\r?\n/).length;
}

export function normalizeMemoryFactKey(raw: string): string {
    let body = raw.trim().replace(/^[-*•]\s+/, '').trim();
    const dated = DATED_BODY.exec(body);
    if (dated) {
        body = dated[2].trim();
    }
    const sepAt = body.lastIndexOf(BOT_MEMORY_SOURCE_SEPARATOR);
    if (sepAt > 0) {
        body = body.slice(0, sepAt).trim();
    }
    return body.toLowerCase().replace(/\s+/g, ' ');
}

interface ParsedLine {
    prefix: string;
    date: string | null;
    text: string;
    source: string | null;
}

function parseSingleLine(raw: string): ParsedLine | null {
    const plain = raw.trim();
    if (!plain || plain === SEED_INTRO || NOT_A_FACT.test(plain) || FENCE_LINE.test(plain)) {
        return null;
    }
    const listed = LIST_LINE.exec(raw);
    const body = listed ? listed[2].trim() : plain;
    if (!body) {
        return null;
    }
    const prefix = listed ? listed[1] : (/^\s*/.exec(raw)?.[0] ?? '');
    const dated = DATED_BODY.exec(body);
    const bodyWithoutDate = dated ? dated[2].trim() : body;
    const sepAt = bodyWithoutDate.lastIndexOf(BOT_MEMORY_SOURCE_SEPARATOR);
    const text = sepAt > 0 ? bodyWithoutDate.slice(0, sepAt).trim() : bodyWithoutDate;
    const source = sepAt > 0 ? bodyWithoutDate.slice(sepAt + BOT_MEMORY_SOURCE_SEPARATOR.length).trim() || null : null;
    if (!text) {
        return null;
    }
    return {
        prefix,
        date: dated?.[1] ?? null,
        text,
        source,
    };
}

function parseLineFacts(lines: readonly string[]): Array<ParsedLine | null> {
    let inFence = false;
    return lines.map((raw) => {
        if (FENCE_LINE.test(raw)) {
            inFence = !inFence;
            return null;
        }
        if (inFence) {
            return null;
        }
        return parseSingleLine(raw);
    });
}

function sanitizeSingleLineFact(text: string): string {
    return text
        .replace(/\r?\n/g, ' ')
        .replace(new RegExp(BOT_MEMORY_SOURCE_SEPARATOR.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), ' - ')
        .replace(/\s+/g, ' ')
        .trim();
}

function formatFactLine(opts: {
    prefix?: string;
    date?: string | null;
    text: string;
    source?: string | null;
}): string {
    const prefix = opts.prefix ?? '- ';
    const cleanText = sanitizeSingleLineFact(opts.text);
    const parts: string[] = [];
    if (opts.date) {
        parts.push(opts.date);
    }
    parts.push(cleanText);
    const body = parts.join(' ');
    return opts.source ? `${prefix}${body}${BOT_MEMORY_SOURCE_SEPARATOR}${opts.source}` : `${prefix}${body}`;
}

export function parseBotMemoryFacts(text: string): BotMemoryFact[] {
    if (!text.trim()) {
        return [];
    }
    const { lines } = splitLines(text);
    const parsed = parseLineFacts(lines);
    const facts: BotMemoryFact[] = [];
    for (let i = 0; i < parsed.length; i += 1) {
        const entry = parsed[i];
        if (!entry) continue;
        facts.push({
            id: `${i}:${normalizeMemoryFactKey(entry.text).slice(0, 48)}`,
            line: i,
            date: entry.date,
            text: entry.text,
            source: entry.source,
        });
    }
    return facts;
}

export function addFactToMemoryMarkdown(
    markdown: string,
    factText: string,
    opts?: { date?: string; source?: string | null },
): { nextMarkdown: string; alreadyExists: boolean; formattedText: string } {
    const clean = sanitizeSingleLineFact(factText);
    if (!clean) {
        return { nextMarkdown: markdown, alreadyExists: false, formattedText: '' };
    }
    const incomingKey = normalizeMemoryFactKey(clean);
    const existingFacts = parseBotMemoryFacts(markdown);
    if (existingFacts.some((f) => normalizeMemoryFactKey(f.text) === incomingKey)) {
        return { nextMarkdown: markdown, alreadyExists: true, formattedText: clean };
    }

    const newLine = formatFactLine({
        prefix: '- ',
        date: opts?.date ?? formatIsoDate(),
        text: clean,
        source: opts?.source ?? null,
    });

    if (!markdown.trim()) {
        return {
            nextMarkdown: `# MEMORY.md\n\n${newLine}\n`,
            alreadyExists: false,
            formattedText: clean,
        };
    }

    const { lines, eol } = splitLines(markdown);
    const parsed = parseLineFacts(lines);
    const firstFactIdx = parsed.findIndex((p) => p !== null);

    const nextLines = [...lines];
    if (firstFactIdx >= 0) {
        nextLines.splice(firstFactIdx, 0, newLine);
    } else {
        while (nextLines.length > 0 && nextLines[nextLines.length - 1].trim() === '') {
            nextLines.pop();
        }
        if (nextLines.length > 0) {
            nextLines.push('');
        }
        nextLines.push(newLine);
    }

    const joined = nextLines.join(eol).trimEnd() + eol;
    return { nextMarkdown: joined, alreadyExists: false, formattedText: clean };
}

export function editFactInMemoryMarkdown(
    markdown: string,
    originalFactText: string,
    nextFactText: string,
): { nextMarkdown: string; changed: boolean; formattedText: string } {
    const cleanNext = sanitizeSingleLineFact(nextFactText);
    if (!cleanNext) {
        return { nextMarkdown: markdown, changed: false, formattedText: '' };
    }
    const targetKey = normalizeMemoryFactKey(originalFactText);
    const { lines, eol } = splitLines(markdown);
    const parsed = parseLineFacts(lines);

    const matchIndex = parsed.findIndex((p) => p !== null && normalizeMemoryFactKey(p.text) === targetKey);
    if (matchIndex === -1) {
        const added = addFactToMemoryMarkdown(markdown, cleanNext);
        return {
            nextMarkdown: added.nextMarkdown,
            changed: !added.alreadyExists,
            formattedText: cleanNext,
        };
    }

    const current = parsed[matchIndex]!;
    if (current.text === cleanNext) {
        return { nextMarkdown: markdown, changed: false, formattedText: cleanNext };
    }

    const nextLines = [...lines];
    nextLines[matchIndex] = formatFactLine({
        prefix: current.prefix || '- ',
        date: current.date ?? formatIsoDate(),
        text: cleanNext,
        source: current.source,
    });
    const joined = nextLines.join(eol).trimEnd() + eol;
    return { nextMarkdown: joined, changed: true, formattedText: cleanNext };
}

export function forgetFactFromMemoryMarkdown(
    markdown: string,
    factText: string,
): { nextMarkdown: string; removedTexts: string[] } {
    const targetKey = normalizeMemoryFactKey(factText);
    if (!targetKey) {
        return { nextMarkdown: markdown, removedTexts: [] };
    }
    const { lines, eol } = splitLines(markdown);
    const parsed = parseLineFacts(lines);
    const kept: string[] = [];
    const removedTexts: string[] = [];

    for (let i = 0; i < lines.length; i += 1) {
        const p = parsed[i];
        if (p && normalizeMemoryFactKey(p.text) === targetKey) {
            removedTexts.push(p.text);
        } else {
            kept.push(lines[i]);
        }
    }

    if (removedTexts.length === 0) {
        return { nextMarkdown: markdown, removedTexts: [] };
    }

    const compact = kept.join(eol).replace(/\n{3,}/g, '\n\n').trimEnd();
    return {
        nextMarkdown: compact ? `${compact}${eol}` : '',
        removedTexts,
    };
}

export function diffMemoryFactTexts(
    beforeMarkdown: string,
    afterMarkdown: string,
): { added: string[]; removed: string[] } {
    const beforeFacts = parseBotMemoryFacts(beforeMarkdown);
    const afterFacts = parseBotMemoryFacts(afterMarkdown);
    const beforeKeys = new Set(beforeFacts.map((f) => normalizeMemoryFactKey(f.text)));
    const afterKeys = new Set(afterFacts.map((f) => normalizeMemoryFactKey(f.text)));

    const added: string[] = [];
    const seenAdded = new Set<string>();
    for (const f of afterFacts) {
        const key = normalizeMemoryFactKey(f.text);
        if (!beforeKeys.has(key) && !seenAdded.has(key)) {
            seenAdded.add(key);
            added.push(f.text);
        }
    }

    const removed: string[] = [];
    const seenRemoved = new Set<string>();
    for (const f of beforeFacts) {
        const key = normalizeMemoryFactKey(f.text);
        if (!afterKeys.has(key) && !seenRemoved.has(key)) {
            seenRemoved.add(key);
            removed.push(f.text);
        }
    }

    return { added, removed };
}

/**
 * Surgically undoes a single history entry without clobbering newer facts added afterwards.
 */
export function applyHistoryUndoToMemoryMarkdown(
    markdown: string,
    entry: Pick<BotMemoryHistoryEntry, 'added' | 'removed'>,
): {
    nextMarkdown: string;
    undone: boolean;
    removedNow: string[];
    addedBack: string[];
} {
    let working = markdown;
    const removedNow: string[] = [];
    const addedBack: string[] = [];

    for (const addedLine of entry.added) {
        const res = forgetFactFromMemoryMarkdown(working, addedLine);
        if (res.removedTexts.length > 0) {
            working = res.nextMarkdown;
            removedNow.push(...res.removedTexts);
        }
    }

    for (const removedLine of [...entry.removed].reverse()) {
        const res = addFactToMemoryMarkdown(working, removedLine, {
            date: formatIsoDate(),
            source: null,
        });
        if (!res.alreadyExists && res.formattedText) {
            working = res.nextMarkdown;
            addedBack.push(res.formattedText);
        }
    }

    return {
        nextMarkdown: working,
        undone: removedNow.length > 0 || addedBack.length > 0,
        removedNow,
        addedBack,
    };
}

export function formatMemoryShortDate(isoDate: string | null): string | null {
    if (!isoDate) return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
    if (!m) return isoDate;
    return `${Number(m[2])}月${Number(m[3])}日`;
}

export function formatMemoryDayLabel(at: number, now: Date = new Date()): string {
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const dayMs = 24 * 60 * 60 * 1000;
    if (at >= startOfToday) return '今天';
    if (at >= startOfToday - dayMs) return '昨天';
    const d = new Date(at);
    return `${d.getMonth() + 1}月${d.getDate()}日`;
}

export function formatMemoryTime(at: number): string {
    const d = new Date(at);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
