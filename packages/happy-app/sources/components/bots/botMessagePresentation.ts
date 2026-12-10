import type { Message, UserTextMessage } from '@/sync/typesMessage';

export type BotWakeupReason = 'lifecycle' | 'item_event' | 'soft_takeover' | 'manual';

export interface BotWakeupDigestItem {
    sessionId: string;
    event: string;
    coalescedCount?: number;
    mode: string;
    manageState: string;
    seq: number;
    summaryHint?: string;
}

export interface BotWakeupItemEvent {
    itemId: string;
    eventId: string;
    kind: string;
}

export type ParsedBotSystemPrompt =
    | {
        kind: 'wakeup';
        reason: BotWakeupReason;
        digests: BotWakeupDigestItem[];
        itemEvents: BotWakeupItemEvent[];
        rawText: string;
    }
    | {
        kind: 'look_around';
        botSlug: string;
        rawText: string;
    }
    | {
        kind: 'tidy_up';
        botSlug: string;
        rawText: string;
    };

export interface ParsedBotMemoryPatch {
    summary: string;
    remove: string[];
    add: string[];
    beforeText: string;
    afterText: string;
}

export interface BotActivityEntry {
    messageId: string;
    createdAt: number;
    parsed: ParsedBotSystemPrompt;
    quiet: boolean;
}

export interface BotActivityFoldGroup {
    /** Stable key anchored on the newest entry's messageId. */
    anchorId: string;
    /** Chronological (oldest first) entries collapsed into this fold row. */
    items: readonly BotActivityEntry[];
}

export interface BotActivityCollapseResult {
    /** Non-anchor consecutive quiet system event ids to drop from the list. */
    hiddenIds: ReadonlySet<string>;
    /** Anchor message id -> collapsed multi-update fold group (>= 2 items). */
    foldByAnchorId: ReadonlyMap<string, BotActivityFoldGroup>;
    /** Single-entry metadata (carrying `quiet`) for uncollapsed system events. */
    singleById: ReadonlyMap<string, BotActivityEntry>;
}

const NO_REPLY_TOKEN_RE = /^[\s*_`~>]*NO_REPLY[\s*_`~.!。]*$/;

/**
 * Returns true when an agent reply consists solely of one or more `NO_REPLY` markers
 * (optionally wrapped in lightweight markdown emphasis or trailing punctuation).
 */
export function isQuietNoReplyText(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) return false;
    const lines = trimmed
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    return lines.length > 0 && lines.every((line) => NO_REPLY_TOKEN_RE.test(line));
}

/**
 * Strips trailing standalone `NO_REPLY` lines accidentally appended to a substantive reply.
 */
export function stripTrailingNoReply(text: string): string {
    if (!text.includes('NO_REPLY')) return text;
    const lines = text.split(/\r?\n/);
    let end = lines.length;
    while (end > 0) {
        const line = lines[end - 1].trim();
        if (line === '' || NO_REPLY_TOKEN_RE.test(line)) {
            end -= 1;
            continue;
        }
        break;
    }
    if (end === lines.length) return text;
    return lines.slice(0, end).join('\n').trimEnd();
}

const WAKEUP_HEADER_RE = /^\[BOT WAKEUP\s*[·•-]\s*reason=(lifecycle|item_event|soft_takeover|manual)\]\s*$/i;
const DIGEST_LINE_RE =
    /^-\s+session=(\S+)\s+event=([^\s]+?)(?:\s+x(\d+))?\s+mode=(\S+)\s+manageState=(\S+)\s+seq=(\d+)(?:\s+[—-]\s+(.+))?$/;
const ITEM_EVENT_LINE_RE = /^-\s+item=(\S+)\s+event=(\S+)\s+kind=(\S+)$/;
const LOOK_AROUND_RE = /^Run a read-only Look around patrol for @([^\s.]+)\./;
const TIDY_UP_RE = /^Run a zero-tool Tidy-up memory organization pass for @([^\s.]+)\./;

/**
 * Parses a system-generated Bot user prompt (`[BOT WAKEUP ...]`, `Look around`, or `Tidy-up`).
 * Returns `null` for ordinary human messages and delegated Bot commands.
 */
export function parseBotSystemPromptText(text: string): ParsedBotSystemPrompt | null {
    const trimmed = text.trim();
    if (!trimmed) return null;

    if (trimmed.startsWith('[BOT WAKEUP')) {
        const lines = trimmed.split(/\r?\n/);
        const headerMatch = lines[0]?.trim().match(WAKEUP_HEADER_RE);
        if (!headerMatch) return null;
        const reason = headerMatch[1].toLowerCase() as BotWakeupReason;
        const digests: BotWakeupDigestItem[] = [];
        const itemEvents: BotWakeupItemEvent[] = [];

        for (let i = 1; i < lines.length; i++) {
            const line = lines[i].trim();
            if (!line) continue;
            const digestMatch = line.match(DIGEST_LINE_RE);
            if (digestMatch) {
                digests.push({
                    sessionId: digestMatch[1],
                    event: digestMatch[2],
                    coalescedCount: digestMatch[3] ? Number(digestMatch[3]) : undefined,
                    mode: digestMatch[4],
                    manageState: digestMatch[5],
                    seq: Number(digestMatch[6]),
                    summaryHint: digestMatch[7]?.trim() || undefined,
                });
                continue;
            }
            const itemMatch = line.match(ITEM_EVENT_LINE_RE);
            if (itemMatch) {
                itemEvents.push({
                    itemId: itemMatch[1],
                    eventId: itemMatch[2],
                    kind: itemMatch[3],
                });
            }
        }

        return {
            kind: 'wakeup',
            reason,
            digests,
            itemEvents,
            rawText: trimmed,
        };
    }

    const lookMatch = trimmed.match(LOOK_AROUND_RE);
    if (lookMatch) {
        return {
            kind: 'look_around',
            botSlug: lookMatch[1],
            rawText: trimmed,
        };
    }

    const tidyMatch = trimmed.match(TIDY_UP_RE);
    if (tidyMatch) {
        return {
            kind: 'tidy_up',
            botSlug: tidyMatch[1],
            rawText: trimmed,
        };
    }

    return null;
}

export function isBotSystemPromptMessage(message: Pick<UserTextMessage, 'text' | 'displayText'>): boolean {
    const text = message.displayText ?? message.text;
    return parseBotSystemPromptText(text) !== null;
}

/**
 * Identifies a user-text message injected by an Account-Level Bot into a managed regular session
 * via `POST /v1/bots/:botId/sessions/:sessionId/control` (`sentByName: "bot:<slug>"`).
 */
export function parseBotDelegatedSender(
    message: Pick<UserTextMessage, 'sentByName' | 'sentBy'>,
): { botSlug: string } | null {
    const raw = message.sentByName?.trim();
    if (!raw || !raw.startsWith('bot:')) return null;
    const botSlug = raw.slice(4).trim();
    return botSlug ? { botSlug } : null;
}

const MEMORY_PATCH_RE = /<memory_patch>([\s\S]*?)<\/memory_patch>/i;

/**
 * Extracts a structured `<memory_patch>{...}</memory_patch>` block emitted by a Tidy-up pass.
 */
export function parseBotMemoryPatch(text: string): ParsedBotMemoryPatch | null {
    if (!text.includes('<memory_patch>')) return null;
    const match = text.match(MEMORY_PATCH_RE);
    if (!match) return null;
    try {
        const parsed = JSON.parse(match[1].trim()) as {
            summary?: unknown;
            remove?: unknown;
            add?: unknown;
        };
        const remove = Array.isArray(parsed.remove)
            ? parsed.remove.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
            : [];
        const add = Array.isArray(parsed.add)
            ? parsed.add.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
            : [];
        const summary = typeof parsed.summary === 'string' && parsed.summary.trim()
            ? parsed.summary.trim()
            : `整理 MEMORY.md（+${add.length} / -${remove.length}）`;
        const idx = match.index ?? 0;
        const beforeText = text.slice(0, idx).trim();
        const afterText = stripTrailingNoReply(text.slice(idx + match[0].length)).trim();
        return { summary, remove, add, beforeText, afterText };
    } catch {
        return null;
    }
}

/**
 * Computes quiet status and consecutive silent-update fold groups across a conversation.
 *
 * Both `allMessages` and `visibleMessages` are in Happy Next's newest-first order (index 0 = newest).
 * - A Bot system prompt turn is marked `quiet` when its replies in `allMessages` contain at least one
 *   `NO_REPLY` marker and zero substantive non-thinking `agent-text` replies.
 * - Two or more consecutive `quiet` Bot system prompts in `visibleMessages` (with no ordinary message
 *   or visible reply between them) collapse into a single fold anchored on the newest entry.
 */
export function buildBotActivityCollapse(
    allMessages: readonly Message[],
    visibleMessages: readonly Message[],
): BotActivityCollapseResult {
    const hiddenIds = new Set<string>();
    const foldByAnchorId = new Map<string, BotActivityFoldGroup>();
    const singleById = new Map<string, BotActivityEntry>();

    // Pass 1: Determine whether each Bot system prompt in `allMessages` resulted in a quiet NO_REPLY turn.
    // Remember: `allMessages` is newest-first, so messages replying to prompt at index `i` sit at indices `< i`.
    const quietByPromptId = new Map<string, boolean>();
    let sawNoReplySinceNewerPrompt = false;
    let sawSubstantiveReplySinceNewerPrompt = false;

    for (let i = 0; i < allMessages.length; i++) {
        const msg = allMessages[i];
        if (msg.kind === 'agent-text' && !msg.isThinking) {
            if (isQuietNoReplyText(msg.text)) {
                sawNoReplySinceNewerPrompt = true;
            } else if (msg.text.trim().length > 0) {
                sawSubstantiveReplySinceNewerPrompt = true;
            }
            continue;
        }
        if (msg.kind === 'user-text') {
            const parsed = parseBotSystemPromptText(msg.displayText ?? msg.text);
            if (parsed) {
                quietByPromptId.set(
                    msg.id,
                    sawNoReplySinceNewerPrompt && !sawSubstantiveReplySinceNewerPrompt,
                );
            }
            sawNoReplySinceNewerPrompt = false;
            sawSubstantiveReplySinceNewerPrompt = false;
        }
    }

    // Pass 2: Group consecutive quiet Bot system events in `visibleMessages` (newest-first).
    let run: BotActivityEntry[] = [];

    const flushRun = () => {
        if (run.length === 0) return;
        if (run.length === 1) {
            singleById.set(run[0].messageId, run[0]);
        } else {
            // `run[0]` is the newest entry (lowest index in newest-first order) -> anchor row.
            const anchor = run[0];
            for (let k = 1; k < run.length; k++) {
                hiddenIds.add(run[k].messageId);
            }
            foldByAnchorId.set(anchor.messageId, {
                anchorId: anchor.messageId,
                // Present items oldest-to-newest inside the expanded timeline rail.
                items: [...run].reverse(),
            });
        }
        run = [];
    };

    for (let i = 0; i < visibleMessages.length; i++) {
        const msg = visibleMessages[i];
        if (msg.kind === 'user-text') {
            const parsed = parseBotSystemPromptText(msg.displayText ?? msg.text);
            if (parsed) {
                const quiet = quietByPromptId.get(msg.id) === true;
                const entry: BotActivityEntry = {
                    messageId: msg.id,
                    createdAt: msg.createdAt,
                    parsed,
                    quiet,
                };
                if (quiet) {
                    run.push(entry);
                } else {
                    flushRun();
                    singleById.set(msg.id, entry);
                }
                continue;
            }
        }
        flushRun();
    }
    flushRun();

    return { hiddenIds, foldByAnchorId, singleById };
}

export function botActivityFoldsAreEqual(
    a: BotActivityFoldGroup | undefined,
    b: BotActivityFoldGroup | undefined,
): boolean {
    if (a === b) return true;
    if (!a || !b) return false;
    if (a.anchorId !== b.anchorId || a.items.length !== b.items.length) return false;
    for (let i = 0; i < a.items.length; i++) {
        if (a.items[i].messageId !== b.items[i].messageId || a.items[i].quiet !== b.items[i].quiet) {
            return false;
        }
    }
    return true;
}

export function describeLifecycleEvent(event: string): string {
    switch (event) {
        case 'turn_complete':
            return '已完成本轮执行';
        case 'waiting_permission':
            return '等待权限审批';
        case 'error':
            return '执行遇到错误';
        case 'idle':
            return '进入空闲';
        case 'ended':
            return '会话已结束';
        default:
            return event;
    }
}

export function describeItemEventKind(kind: string): string {
    switch (kind) {
        case 'answer':
            return '已提交拍板回复';
        case 'ask':
            return '发起拍板询问';
        case 'status_changed':
            return '事项状态变更';
        case 'note':
            return '新增事项备注';
        default:
            return kind;
    }
}
