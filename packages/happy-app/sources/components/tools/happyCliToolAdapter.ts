import { ToolCall } from '@/sync/typesMessage';
import { parseMcpResult } from './parseMcpResult';

const SHELL_TOOL_NAMES = new Set(['Bash', 'CodexBash', 'execute', 'shell', 'run_shell_command']);
const SHELL_WRAPPERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh']);
const SHELL_WRAPPER_FLAGS = new Set(['-c', '-lc', '-cl']);

const TOP_LEVEL_COMMAND_TO_VIRTUAL_TOOL: Record<string, string> = {
    context: 'mcp__happy__orchestrator_get_context',
    exec: 'mcp__happy__orchestrator_exec',
    transfer: 'mcp__happy__orchestrator_transfer',
};

const ORCH_SUBCOMMAND_TO_VIRTUAL_TOOL: Record<string, string> = {
    context: 'mcp__happy__orchestrator_get_context',
    submit: 'mcp__happy__orchestrator_submit',
    exec: 'mcp__happy__orchestrator_exec',
    transfer: 'mcp__happy__orchestrator_transfer',
    list: 'mcp__happy__orchestrator_list',
    pend: 'mcp__happy__orchestrator_pend',
    status: 'mcp__happy__orchestrator_pend',
    send: 'mcp__happy__orchestrator_send_message',
    cancel: 'mcp__happy__orchestrator_cancel',
};

const SCHEDULE_SUBCOMMAND_TO_VIRTUAL_TOOL: Record<string, string> = {
    list: 'mcp__happy__scheduled_task_list',
    create: 'mcp__happy__scheduled_task_create',
    update: 'mcp__happy__scheduled_task_update',
    delete: 'mcp__happy__scheduled_task_delete',
};

const SESSION_SUBCOMMAND_TO_VIRTUAL_TOOL: Record<string, string> = {
    list: 'mcp__happy__session_list',
    read: 'mcp__happy__session_read',
    show: 'mcp__happy__session_read',
    send: 'mcp__happy__session_send',
    create: 'mcp__happy__session_create',
    privacy: 'mcp__happy__session_privacy',
    mute: 'mcp__happy__session_mute',
    unmute: 'mcp__happy__session_mute',
};

const SUBSESSION_SUBCOMMAND_TO_VIRTUAL_TOOL: Record<string, string> = {
    create: 'mcp__happy__subsession_create',
    spawn: 'mcp__happy__subsession_create',
    list: 'mcp__happy__subsession_list',
    read: 'mcp__happy__subsession_read',
    show: 'mcp__happy__subsession_read',
    send: 'mcp__happy__subsession_send',
    mute: 'mcp__happy__subsession_mute',
    unmute: 'mcp__happy__subsession_mute',
    stop: 'mcp__happy__subsession_stop',
    cancel: 'mcp__happy__subsession_stop',
    archive: 'mcp__happy__subsession_archive',
};

const RUN_SUBCOMMAND_TO_VIRTUAL_TOOL: Record<string, string> = {
    read: 'mcp__happy__run_read',
    show: 'mcp__happy__run_read',
    status: 'mcp__happy__run_read',
    list: 'mcp__happy__run_list',
    cancel: 'mcp__happy__run_cancel',
    stop: 'mcp__happy__run_cancel',
};

function basenameLite(token: string): string {
    const normalized = token.replace(/\\/g, '/');
    const idx = normalized.lastIndexOf('/');
    return (idx >= 0 ? normalized.slice(idx + 1) : normalized).toLowerCase();
}

function tokenizeSimpleShell(raw: string): string[] | null {
    const line = raw.trim();
    if (!line || /[\r\n]/.test(line)) return null;
    const tokens: string[] = [];
    let current = '';
    let hasToken = false;
    let quote: "'" | '"' | null = null;

    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quote === "'") {
            if (ch === "'") quote = null;
            else current += ch;
            continue;
        }
        if (quote === '"') {
            if (ch === '"') quote = null;
            else if (ch === '\\' && i + 1 < line.length) {
                current += line[i + 1];
                i++;
            } else current += ch;
            continue;
        }
        if (ch === ';' || ch === '|' || ch === '&' || ch === '>' || ch === '<') {
            // Stop at shell chaining/redirections — let chained shell lines render as plain Bash,
            // except when piping a heredoc/echo directly into `happy orch submit --input -`?
            // For chained commands, keep rendering as normal Bash so the user sees the full command.
            return null;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            hasToken = true;
            continue;
        }
        if (ch === '\\' && i + 1 < line.length) {
            current += line[i + 1];
            hasToken = true;
            i++;
            continue;
        }
        if (/\s/.test(ch)) {
            if (hasToken) {
                tokens.push(current);
                current = '';
                hasToken = false;
            }
            continue;
        }
        current += ch;
        hasToken = true;
    }
    if (quote !== null) return null;
    if (hasToken) tokens.push(current);
    return tokens.length > 0 ? tokens : null;
}

function extractShellTokens(input: unknown): string[] | null {
    if (!input || typeof input !== 'object') return null;
    const obj = input as { command?: unknown; toolCall?: { title?: unknown } };

    let raw: string | string[] | null = null;
    if (Array.isArray(obj.command)) {
        const parts = obj.command.filter((p): p is string => typeof p === 'string');
        if (parts.length > 0) raw = parts;
    } else if (typeof obj.command === 'string' && obj.command.trim()) {
        raw = obj.command;
    } else if (typeof obj.toolCall?.title === 'string' && obj.toolCall.title.trim()) {
        raw = obj.toolCall.title.split(' [')[0];
    }
    if (!raw) return null;

    if (Array.isArray(raw)) {
        if (raw.length === 1) {
            return extractShellTokens({ command: raw[0] });
        }
        if (raw.length === 3 && SHELL_WRAPPERS.has(basenameLite(raw[0])) && SHELL_WRAPPER_FLAGS.has(raw[1])) {
            return tokenizeSimpleShell(raw[2]);
        }
        return raw;
    }

    const tokens = tokenizeSimpleShell(raw);
    if (!tokens) return null;
    if (tokens.length === 3 && SHELL_WRAPPERS.has(basenameLite(tokens[0])) && SHELL_WRAPPER_FLAGS.has(tokens[1])) {
        return tokenizeSimpleShell(tokens[2]);
    }
    return tokens;
}

function extractFlagValue(args: readonly string[], ...names: string[]): string | undefined {
    for (let i = 0; i < args.length; i++) {
        const token = args[i];
        for (const name of names) {
            if (token === `--${name}` && i + 1 < args.length) {
                return args[i + 1];
            }
            if (token.startsWith(`--${name}=`)) {
                return token.slice(name.length + 3);
            }
        }
    }
    return undefined;
}

function extractFirstPositional(args: readonly string[], valueFlags: ReadonlySet<string>): string | undefined {
    for (let i = 0; i < args.length; i++) {
        const token = args[i];
        if (token === '--') return args[i + 1];
        if (token.startsWith('--')) {
            const body = token.slice(2);
            if (!body.includes('=') && valueFlags.has(body)) {
                i++;
            }
            continue;
        }
        if (token.startsWith('-')) continue;
        return token;
    }
    return undefined;
}

function tryParseInlineJsonInput(args: readonly string[]): Record<string, any> | null {
    const raw = extractFlagValue(args, 'input');
    if (!raw || raw === '-') return null;
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

/**
 * Recognizes a shell tool call invoking Happy platform CLI commands (`happy context`,
 * `happy exec`, `happy transfer`, `happy session <subcommand>`, `happy schedule <subcommand>`,
 * or legacy `happy orch <subcommand>`) and adapts it into a virtual Happy platform `ToolCall`
 * so native cards, detail views, and status indicators render cleanly.
 */
export function asVirtualHappyPlatformTool(tool: ToolCall): ToolCall | null {
    if (!SHELL_TOOL_NAMES.has(tool.name)) {
        return null;
    }
    const tokens = extractShellTokens(tool.input);
    if (!tokens || tokens.length < 2) {
        return null;
    }
    const prog = basenameLite(tokens[0]);
    if (prog !== 'happy' && prog !== 'happy-next' && prog !== 'happy.cmd' && prog !== 'happy.exe') {
        return null;
    }

    const group = tokens[1];
    let virtualName: string | undefined;
    let args: string[];

    if (TOP_LEVEL_COMMAND_TO_VIRTUAL_TOOL[group]) {
        virtualName = TOP_LEVEL_COMMAND_TO_VIRTUAL_TOOL[group];
        args = tokens.slice(2);
    } else {
        if (tokens.length < 3) {
            return null;
        }
        const subcommand = tokens[2];
        if (subcommand === '--help' || subcommand === '-h') {
            return null;
        }
        args = tokens.slice(3);
        if (group === 'orch') {
            virtualName = ORCH_SUBCOMMAND_TO_VIRTUAL_TOOL[subcommand];
        } else if (group === 'schedule') {
            virtualName = SCHEDULE_SUBCOMMAND_TO_VIRTUAL_TOOL[subcommand];
        } else if (group === 'session') {
            virtualName = SESSION_SUBCOMMAND_TO_VIRTUAL_TOOL[subcommand];
        } else if (group === 'subsession') {
            virtualName = SUBSESSION_SUBCOMMAND_TO_VIRTUAL_TOOL[subcommand];
        } else if (group === 'run') {
            virtualName = RUN_SUBCOMMAND_TO_VIRTUAL_TOOL[subcommand];
        }
    }

    if (args.includes('--help') || args.includes('-h')) {
        return null;
    }
    if (!virtualName) {
        return null;
    }

    const inlineJson = tryParseInlineJsonInput(args);
    const parsedResult = parseMcpResult(tool.result);
    const resultData = parsedResult && typeof parsedResult === 'object' ? (parsedResult as Record<string, any>).data : undefined;

    const valueFlags = new Set([
        'title', 'run-id', 'task', 'task-id', 'session-id', 'subsession-id', 'id', 'command', 'cmd', 'from-path', 'to-path',
        'from-machine', 'from-machine-id', 'to-machine', 'to-machine-id',
        'machine', 'machine-id', 'cwd', 'working-directory', 'directory', 'agent', 'provider', 'qoder-build',
        'model', 'model-mode', 'permission-mode', 'prompt',
        'reason', 'message', 'msg', 'input', 'input-file', 'status', 'limit', 'cursor', 'after-seq',
        'wait-ms', 'timeout-ms', 'max-concurrency',
    ]);
    const positional = extractFirstPositional(args, valueFlags);

    const syntheticInput: Record<string, unknown> = {
        ...(inlineJson ?? {}),
    };

    const title = extractFlagValue(args, 'title') ?? inlineJson?.title ?? resultData?.title ?? resultData?.task?.title;
    if (typeof title === 'string' && title.length > 0) {
        syntheticInput.title = title;
    }

    const limitStr = extractFlagValue(args, 'limit');
    if (limitStr && /^\d+$/.test(limitStr) && syntheticInput.limit === undefined) {
        syntheticInput.limit = Number.parseInt(limitStr, 10);
    }
    const machineId = extractFlagValue(args, 'machine', 'machine-id');
    if (machineId && syntheticInput.machineId === undefined) {
        syntheticInput.machineId = machineId;
    }
    const directory = extractFlagValue(args, 'directory', 'cwd');
    if (directory && syntheticInput.directory === undefined) {
        syntheticInput.directory = directory;
    }
    const agent = extractFlagValue(args, 'agent');
    if (agent && syntheticInput.agent === undefined) {
        syntheticInput.agent = agent;
    }
    const message = extractFlagValue(args, 'message', 'msg');
    if (message && syntheticInput.message === undefined) {
        syntheticInput.message = message;
    }
    const prompt = extractFlagValue(args, 'prompt');
    if (prompt && syntheticInput.prompt === undefined) {
        syntheticInput.prompt = prompt;
    }
    const modelMode = extractFlagValue(args, 'model-mode', 'model');
    if (modelMode && syntheticInput.modelMode === undefined) {
        syntheticInput.modelMode = modelMode;
    }
    const permissionMode = extractFlagValue(args, 'permission-mode');
    if (permissionMode && syntheticInput.permissionMode === undefined) {
        syntheticInput.permissionMode = permissionMode;
    }
    const qoderBuild = extractFlagValue(args, 'qoder-build');
    if (qoderBuild && syntheticInput.qoderBuild === undefined) {
        syntheticInput.qoderBuild = qoderBuild;
    }
    if (args.includes('--use-worktree') && syntheticInput.useWorktree === undefined) {
        syntheticInput.useWorktree = true;
    }
    if ((args.includes('--create-dir') || args.includes('--create-directory')) && syntheticInput.createDirectory === undefined) {
        syntheticInput.createDirectory = true;
    }
    if (args.includes('--include-self') && syntheticInput.includeSelf === undefined) {
        syntheticInput.includeSelf = true;
    }
    if (args.includes('--active-only') && syntheticInput.activeOnly === undefined) {
        syntheticInput.activeOnly = true;
    }
    if ((args.includes('--peers-only') || args.includes('--online-only')) && syntheticInput.peersOnly === undefined) {
        syntheticInput.peersOnly = true;
    }
    if (args.includes('--private') && syntheticInput.private === undefined) {
        syntheticInput.private = true;
    }
    if (args.includes('--public') && syntheticInput.private === undefined) {
        syntheticInput.private = false;
    }

    if (virtualName === 'mcp__happy__session_read' || virtualName === 'mcp__happy__session_send') {
        const targetSessionId = extractFlagValue(args, 'session-id', 'id') ?? inlineJson?.sessionId ?? positional ?? resultData?.sessionId;
        if (typeof targetSessionId === 'string' && targetSessionId.length > 0) {
            syntheticInput.sessionId = targetSessionId;
        }
    } else if (virtualName === 'mcp__happy__session_create') {
        const createdId = resultData?.sessionId;
        if (typeof createdId === 'string' && createdId.length > 0) {
            syntheticInput.sessionId = createdId;
        }
    } else if (
        virtualName === 'mcp__happy__subsession_read'
        || virtualName === 'mcp__happy__subsession_send'
        || virtualName === 'mcp__happy__subsession_mute'
        || virtualName === 'mcp__happy__subsession_stop'
        || virtualName === 'mcp__happy__subsession_archive'
    ) {
        const targetSubId = extractFlagValue(args, 'subsession-id', 'session-id', 'id')
            ?? inlineJson?.subsessionId
            ?? positional
            ?? resultData?.sessionId;
        if (typeof targetSubId === 'string' && targetSubId.length > 0) {
            syntheticInput.subsessionId = targetSubId;
        }
    } else if (virtualName === 'mcp__happy__subsession_create') {
        if (Array.isArray(resultData?.subsessions)) {
            const ids = resultData.subsessions
                .map((s: any) => (typeof s?.sessionId === 'string' ? s.sessionId : null))
                .filter((id: string | null): id is string => Boolean(id));
            if (ids.length > 0) {
                syntheticInput.subsessionIds = ids;
                if (ids.length === 1) {
                    syntheticInput.subsessionId = ids[0];
                }
            }
            if (!syntheticInput.title && resultData.subsessions.length === 1 && typeof resultData.subsessions[0]?.title === 'string') {
                syntheticInput.title = resultData.subsessions[0].title;
            }
        }
    }

    if (
        virtualName === 'mcp__happy__orchestrator_pend'
        || virtualName === 'mcp__happy__orchestrator_cancel'
        || virtualName === 'mcp__happy__run_read'
        || virtualName === 'mcp__happy__run_cancel'
    ) {
        const runId = extractFlagValue(args, 'run-id', 'id') ?? inlineJson?.runId ?? positional ?? resultData?.runId;
        if (typeof runId === 'string' && runId.length > 0) syntheticInput.runId = runId;
        const taskId = extractFlagValue(args, 'task', 'task-id') ?? inlineJson?.taskId;
        if (typeof taskId === 'string' && taskId.length > 0) syntheticInput.taskId = taskId;
    } else if (virtualName === 'mcp__happy__orchestrator_send_message') {
        const taskId = extractFlagValue(args, 'task-id') ?? inlineJson?.taskId ?? positional;
        if (typeof taskId === 'string' && taskId.length > 0) syntheticInput.taskId = taskId;
    } else if (virtualName === 'mcp__happy__orchestrator_exec') {
        const cmd = extractFlagValue(args, 'command', 'cmd') ?? inlineJson?.command;
        if (typeof cmd === 'string' && cmd.length > 0) syntheticInput.command = cmd;
    } else if (virtualName === 'mcp__happy__orchestrator_transfer') {
        const fromPath = extractFlagValue(args, 'from-path') ?? inlineJson?.fromPath;
        const toPath = extractFlagValue(args, 'to-path') ?? inlineJson?.toPath;
        if (typeof fromPath === 'string' && fromPath.length > 0) syntheticInput.fromPath = fromPath;
        if (typeof toPath === 'string' && toPath.length > 0) syntheticInput.toPath = toPath;
    }

    return {
        ...tool,
        name: virtualName,
        input: syntheticInput,
    };
}

/**
 * Extracts spawned or targeted subsession IDs from a `happy subsession ...` shell tool call.
 */
export function extractSubsessionToolIds(tool: ToolCall): string[] {
    const virtual = asVirtualHappyPlatformTool(tool);
    if (!virtual || !virtual.name.startsWith('mcp__happy__subsession_')) {
        return [];
    }
    const input = virtual.input as Record<string, any> | undefined;
    if (Array.isArray(input?.subsessionIds)) {
        return input.subsessionIds.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0);
    }
    if (typeof input?.subsessionId === 'string' && input.subsessionId.length > 0) {
        return [input.subsessionId];
    }
    return [];
}

export function extractSubsessionToolTitle(tool: ToolCall): string | null {
    const virtual = asVirtualHappyPlatformTool(tool);
    if (!virtual || !virtual.name.startsWith('mcp__happy__subsession_')) {
        return null;
    }
    const input = virtual.input as Record<string, any> | undefined;
    if (typeof input?.title === 'string' && input.title.trim()) {
        return input.title.trim();
    }
    if (typeof input?.prompt === 'string' && input.prompt.trim()) {
        const firstLine = input.prompt.trim().split('\n')[0];
        return firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine;
    }
    return null;
}
