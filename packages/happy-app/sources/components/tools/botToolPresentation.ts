import { parseMcpResult } from './parseMcpResult';
import type { Message, ToolCall } from '@/sync/typesMessage';

export type BotMcpToolName =
    | 'session_list'
    | 'session_read'
    | 'session_create'
    | 'session_control'
    | 'session_watch'
    | 'bot_item'
    | 'bot_ask_user'
    | 'bot_memory';

const BOT_MCP_TOOL_SET = new Set<string>([
    'session_list',
    'session_read',
    'session_create',
    'session_control',
    'session_watch',
    'bot_item',
    'bot_ask_user',
    'bot_memory',
]);

export interface ResolvedBotMcpToolCall {
    toolName: BotMcpToolName;
    args: Record<string, any>;
    result: Record<string, any> | null;
}

export interface BotAskQuestionDisplay {
    id: string;
    question: string;
    options: Array<{ label: string; description?: string }>;
}

export interface BotAskInputDisplay {
    itemId: string;
    summary: string;
    questions: BotAskQuestionDisplay[];
}

function asRecord(value: unknown): Record<string, any> | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return value as Record<string, any>;
}

function parseMaybeJsonObject(value: unknown): Record<string, any> {
    if (typeof value === 'string') {
        try {
            const parsed = JSON.parse(value);
            return asRecord(parsed) ?? {};
        } catch {
            return {};
        }
    }
    return asRecord(value) ?? {};
}

function normalizeBareToolName(rawName: string): string {
    return rawName
        .replace(/__/g, ':')
        .replace(/^mcp:/i, '')
        .replace(/^happy:/i, '')
        .trim();
}

/**
 * Resolves any of the 8 Happy Account-Level Bot MCP tools regardless of agent transport format:
 * 1. Direct MCP prefixed names (`mcp__happy__session_control`, `mcp:happy:bot_memory`)
 * 2. Bare tool names (`session_control`, `bot_ask_user`)
 * 3. Lazy-loaded Antigravity wrapper (`call_mcp_tool` with `ServerName: "happy"`, `ToolName`, `Arguments`)
 */
export function resolveBotMcpToolCall(tool: Pick<ToolCall, 'name' | 'input' | 'result'>): ResolvedBotMcpToolCall | null {
    const bare = normalizeBareToolName(tool.name);
    if (BOT_MCP_TOOL_SET.has(bare)) {
        const parsedResult = parseMcpResult(tool.result);
        return {
            toolName: bare as BotMcpToolName,
            args: parseMaybeJsonObject(tool.input),
            result: asRecord(parsedResult),
        };
    }

    // Antigravity lazy MCP tool invocation wrapper
    if (bare === 'call_mcp_tool') {
        const inputObj = parseMaybeJsonObject(tool.input);
        const serverName = typeof inputObj.ServerName === 'string'
            ? inputObj.ServerName
            : typeof inputObj.serverName === 'string'
                ? inputObj.serverName
                : '';
        const innerName = typeof inputObj.ToolName === 'string'
            ? inputObj.ToolName
            : typeof inputObj.toolName === 'string'
                ? inputObj.toolName
                : '';
        if (serverName === 'happy' && BOT_MCP_TOOL_SET.has(innerName)) {
            const rawArgs = inputObj.Arguments ?? inputObj.arguments;
            const parsedResult = parseMcpResult(tool.result);
            return {
                toolName: innerName as BotMcpToolName,
                args: parseMaybeJsonObject(rawArgs),
                result: asRecord(parsedResult),
            };
        }
    }

    return null;
}

/**
 * True when a chat message is a `bot_ask_user` tool call — kept visible as a landmark in the
 * main conversation stream (never collapsed away by turn folding) so decision history stays clear.
 */
export function isBotAskUserToolCall(message: Message): boolean {
    if (message.kind !== 'tool-call') return false;
    return resolveBotMcpToolCall(message.tool)?.toolName === 'bot_ask_user';
}

export function extractBotAskInput(resolved: ResolvedBotMcpToolCall): BotAskInputDisplay | null {
    if (resolved.toolName !== 'bot_ask_user') return null;
    const itemId = typeof resolved.args.itemId === 'string' ? resolved.args.itemId : '';
    const summary = typeof resolved.args.summary === 'string' ? resolved.args.summary.trim() : '';
    const rawQuestions = Array.isArray(resolved.args.questions) ? resolved.args.questions : [];
    const questions: BotAskQuestionDisplay[] = [];

    for (let i = 0; i < rawQuestions.length; i++) {
        const q = asRecord(rawQuestions[i]);
        if (!q || typeof q.question !== 'string' || !q.question.trim()) continue;
        const id = typeof q.id === 'string' && q.id.trim() ? q.id.trim() : `q${i + 1}`;
        const rawOptions = Array.isArray(q.options) ? q.options : [];
        const options = rawOptions
            .map((opt) => {
                if (typeof opt === 'string') return { label: opt };
                const o = asRecord(opt);
                if (!o || typeof o.label !== 'string') return null;
                return {
                    label: o.label,
                    description: typeof o.description === 'string' ? o.description : undefined,
                };
            })
            .filter((o): o is { label: string; description?: string } => Boolean(o));
        questions.push({ id, question: q.question.trim(), options });
    }

    if (questions.length === 0 && !summary) return null;
    return { itemId, summary, questions };
}

export type BotToolTone = 'blue' | 'green' | 'purple' | 'amber' | 'gray';

export interface BotToolDisplaySummary {
    title: string;
    subtitle: string;
    iconName:
        | 'list-outline'
        | 'reader-outline'
        | 'add-circle-outline'
        | 'paper-plane-outline'
        | 'eye-outline'
        | 'flash-outline'
        | 'checkbox-outline'
        | 'help-circle-outline'
        | 'sparkles-outline';
    tone: BotToolTone;
    targetSessionId?: string;
    openMemoryTab?: boolean;
}

function truncateText(text: string, maxLen: number): string {
    const oneLine = text.replace(/\s+/g, ' ').trim();
    if (oneLine.length <= maxLen) return oneLine;
    return `${oneLine.slice(0, maxLen - 1)}…`;
}

function formatBotItemStatusLabel(status: unknown): string {
    switch (status) {
        case 'needs_you':
            return '待拍板';
        case 'working':
            return '进行中';
        case 'waiting':
            return '等待中';
        case 'done':
            return '已完成';
        default:
            return '';
    }
}

export function formatBotMcpToolDisplay(
    resolved: ResolvedBotMcpToolCall,
    helpers: {
        resolveSessionLabel: (sessionId: string) => string;
        resolveMachineLabel: (machineId: string) => string;
    },
): BotToolDisplaySummary {
    const { toolName, args, result } = resolved;

    switch (toolName) {
        case 'session_list': {
            const total = typeof result?.totalVisible === 'number'
                ? result.totalVisible
                : Array.isArray(result?.sessions)
                    ? result.sessions.length
                    : null;
            const activeCount = Array.isArray(result?.sessions)
                ? result.sessions.filter((s: any) => s?.active).length
                : null;
            const subtitle = total !== null
                ? (activeCount !== null ? `共 ${total} 个可见会话（${activeCount} 在线）` : `共 ${total} 个可见会话`)
                : '扫描账号下非私密会话';
            return {
                title: '扫描可见会话',
                subtitle,
                iconName: 'list-outline',
                tone: 'gray',
            };
        }

        case 'session_read': {
            const sid = typeof args.sessionId === 'string' ? args.sessionId : '';
            const label = sid ? helpers.resolveSessionLabel(sid) : '目标会话';
            const count = typeof result?.messageCount === 'number' ? result.messageCount : null;
            return {
                title: '读取会话消息',
                subtitle: count !== null ? `${label} · ${count} 条消息` : label,
                iconName: 'reader-outline',
                tone: 'gray',
                targetSessionId: sid || undefined,
            };
        }

        case 'session_create': {
            const machineId = typeof args.machineId === 'string' ? args.machineId : '';
            const machineLabel = machineId ? helpers.resolveMachineLabel(machineId) : '';
            const agent = typeof args.agent === 'string' ? args.agent : '';
            const dir = typeof args.directory === 'string' ? args.directory : '';
            const createdSid = typeof result?.sessionId === 'string' ? result.sessionId : undefined;
            const parts = [
                machineLabel || null,
                agent || null,
                dir ? dir.split('/').filter(Boolean).pop() ?? dir : null,
            ].filter(Boolean);
            return {
                title: '新建会话',
                subtitle: parts.join(' · ') || '创建跨机会话',
                iconName: 'add-circle-outline',
                tone: 'blue',
                targetSessionId: createdSid,
            };
        }

        case 'session_watch': {
            const sid = typeof args.sessionId === 'string' ? args.sessionId : '';
            const label = sid ? helpers.resolveSessionLabel(sid) : '目标会话';
            const action = args.action === 'unwatch' || result?.action === 'unwatch' ? 'unwatch' : 'watch';
            const mode = args.mode || result?.watch?.mode || 'observe';
            if (action === 'unwatch') {
                return {
                    title: '取消监管',
                    subtitle: label,
                    iconName: 'eye-outline',
                    tone: 'gray',
                    targetSessionId: sid || undefined,
                };
            }
            const isManage = mode === 'manage';
            return {
                title: isManage ? '开启托管' : '开启只读监听',
                subtitle: label,
                iconName: isManage ? 'flash-outline' : 'eye-outline',
                tone: isManage ? 'blue' : 'gray',
                targetSessionId: sid || undefined,
            };
        }

        case 'session_control': {
            const sid = typeof args.sessionId === 'string' ? args.sessionId : '';
            const label = sid ? helpers.resolveSessionLabel(sid) : '目标会话';
            const action = typeof args.action === 'string' ? args.action : 'send';
            const message = typeof args.message === 'string' ? args.message : '';
            const turn = typeof result?.autoTurnCount === 'number' && typeof result?.maxAutoTurns === 'number'
                ? `第 ${result.autoTurnCount}/${result.maxAutoTurns} 轮`
                : '';
            const title = action === 'abort'
                ? '中止会话执行'
                : action === 'pause'
                    ? '暂停托管'
                    : '下发会话指令';
            const subtitleParts = [
                label,
                turn || null,
                message ? truncateText(message, 42) : null,
            ].filter(Boolean);
            return {
                title,
                subtitle: subtitleParts.join(' · '),
                iconName: 'paper-plane-outline',
                tone: 'blue',
                targetSessionId: sid || undefined,
            };
        }

        case 'bot_memory': {
            const action = typeof args.action === 'string' ? args.action : 'read';
            const target = args.target === 'soul' ? 'SOUL.md' : 'MEMORY.md';
            const content = typeof args.content === 'string'
                ? args.content
                : typeof args.lineToForget === 'string'
                    ? args.lineToForget
                    : '';
            const titleMap: Record<string, string> = {
                read: `读取 ${target}`,
                append: `更新 ${target}`,
                forget: `遗忘 ${target} 条目`,
                undo: `撤销 ${target} 变更`,
            };
            const subtitle = content
                ? truncateText(content, 48)
                : action === 'read'
                    ? (result?.content ? `已读取（${String(result.content).length} 字符）` : '当前为空')
                    : '已加密同步至云端';
            return {
                title: titleMap[action] ?? `操作 ${target}`,
                subtitle,
                iconName: 'sparkles-outline',
                tone: action === 'read' ? 'gray' : 'green',
                openMemoryTab: true,
            };
        }

        case 'bot_item': {
            const action = typeof args.action === 'string' ? args.action : 'list';
            const itemTitle = typeof args.title === 'string'
                ? args.title
                : typeof result?.body?.title === 'string'
                    ? result.body.title
                    : '';
            const statusLabel = formatBotItemStatusLabel(args.status ?? result?.status);
            if (action === 'list') {
                const count = Array.isArray(result?.items) ? result.items.length : null;
                return {
                    title: '查询事项列表',
                    subtitle: count !== null ? `共 ${count} 个事项` : '查看当前跟踪事项',
                    iconName: 'checkbox-outline',
                    tone: 'purple',
                };
            }
            const verb = action === 'create' ? '创建事项' : action === 'done' ? '完成事项' : '更新事项';
            const subtitle = [itemTitle || null, statusLabel || null].filter(Boolean).join(' · ') || '更新事项状态';
            return {
                title: verb,
                subtitle,
                iconName: 'checkbox-outline',
                tone: 'purple',
            };
        }

        case 'bot_ask_user': {
            const summary = typeof args.summary === 'string' && args.summary.trim()
                ? args.summary.trim()
                : (Array.isArray(args.questions) && args.questions[0]?.question)
                    ? String(args.questions[0].question)
                    : '等待你的决定';
            return {
                title: '拍板询问',
                subtitle: truncateText(summary, 56),
                iconName: 'help-circle-outline',
                tone: 'amber',
            };
        }
    }
}
