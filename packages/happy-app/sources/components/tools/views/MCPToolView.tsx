import { useEffect } from 'react';
import { ToolCall } from '@/sync/typesMessage';
import { Ionicons, MaterialCommunityIcons } from '@expo/vector-icons';
import { create } from 'zustand';
import { MMKV } from 'react-native-mmkv';
import { safeMmkvDelete, safeMmkvSet } from '@/sync/safeMmkv';
import { isWebCacheStoreAvailable, readWebCacheWithLegacyMigration, setWebCacheItem } from '@/sync/webCacheStore';
import { parseMcpResult } from '../parseMcpResult';
import { extractOrchestratorSubmitTitle } from '../orchestratorRunId';

const mmkv = new MMKV();
const TITLE_CACHE_KEY = 'orchestrator-title-cache';
const TITLE_CACHE_MAX_ENTRIES = 300;

function snakeToPascalWithSpaces(str: string): string {
    return str
        .split('_')
        .map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
        .join(' ');
}

interface OrchestratorTitleState {
    titles: Record<string, string>;
}

function trimTitleCache(titles: Record<string, string>): Record<string, string> {
    const entries = Object.entries(titles);
    if (entries.length <= TITLE_CACHE_MAX_ENTRIES) {
        return titles;
    }
    return Object.fromEntries(entries.slice(-TITLE_CACHE_MAX_ENTRIES));
}

function parseTitleCacheRaw(raw: string | undefined): Record<string, string> {
    if (!raw) return {};
    try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return trimTitleCache(parsed as Record<string, string>);
        }
    } catch { /* ignore */ }
    return {};
}

function loadTitleCache(): Record<string, string> {
    if (isWebCacheStoreAvailable()) return {};
    return parseTitleCacheRaw(mmkv.getString(TITLE_CACHE_KEY));
}

const useOrchestratorTitleStore = create<OrchestratorTitleState>()(() => ({
    titles: loadTitleCache(),
}));

let hydratingTitleCache = false;
if (isWebCacheStoreAvailable()) {
    void readWebCacheWithLegacyMigration(
        TITLE_CACHE_KEY,
        () => mmkv.getString(TITLE_CACHE_KEY),
        () => safeMmkvDelete(mmkv, TITLE_CACHE_KEY),
    ).then((raw) => {
        const restored = parseTitleCacheRaw(raw);
        if (Object.keys(restored).length === 0) return;
        hydratingTitleCache = true;
        try {
            useOrchestratorTitleStore.setState((state) => ({
                titles: trimTitleCache({ ...restored, ...state.titles }),
            }));
        } finally {
            hydratingTitleCache = false;
        }
    }).catch(() => { /* best effort */ });
}

useOrchestratorTitleStore.subscribe((state) => {
    if (hydratingTitleCache) return;
    const serialized = JSON.stringify(trimTitleCache(state.titles));
    if (isWebCacheStoreAvailable()) {
        if (mmkv.getString(TITLE_CACHE_KEY) !== undefined) safeMmkvDelete(mmkv, TITLE_CACHE_KEY);
        void setWebCacheItem(TITLE_CACHE_KEY, serialized);
        return;
    }
    safeMmkvSet(mmkv, TITLE_CACHE_KEY, serialized, { evictSessionsCache: false });
});

function cacheTitle(id: string, title: string) {
    useOrchestratorTitleStore.setState((state) => {
        if (state.titles[id]) return state;
        return { titles: trimTitleCache({ ...state.titles, [id]: title }) };
    });
}

function stripMCPPrefix(name: string): string {
    return name.replace(/__/g, ':').replace(/^mcp:/, '').replace(/^happy:/, '');
}

/**
 * Formats MCP tool name to display title
 * Example: "mcp__linear__create_issue" -> "MCP: Linear Create Issue"
 */
export function formatMCPTitle(tool: ToolCall): string {
    const withoutPrefix = stripMCPPrefix(tool.name);

    let prefix = "MCP: ";
    if (
        /^orchestrator_/.test(withoutPrefix)
        || /^scheduled_task_/.test(withoutPrefix)
        || /^session_/.test(withoutPrefix)
        || /^subsession_/.test(withoutPrefix)
        || /^run_/.test(withoutPrefix)
        || /^preview_html$/.test(withoutPrefix)
    ) {
        prefix = "";
    }

    const parts = withoutPrefix.split(':');

    if (parts.length >= 2) {
        const serverName = snakeToPascalWithSpaces(parts[0]);
        const toolNamePart = snakeToPascalWithSpaces(parts.slice(1).join('_'));
        return `${prefix}${serverName} ${toolNamePart}`;
    }

    return `${prefix}${snakeToPascalWithSpaces(withoutPrefix)}`;
}

/**
 * Hook that returns the MCP tool subtitle.
 *
 * For orchestrator_submit: caches runId→title and taskId→title from the result.
 * For orchestrator_exec/transfer: shows and caches its run's title, which is the command (or the
 * paths) unless it was given one.
 * For orchestrator_pend/cancel/send_message: reactively resolves title from cache,
 * falls back to displaying the raw ID.
 */
export function useMCPSubtitle(tool: ToolCall): string {
    const isMCP = tool.name.startsWith('mcp__') || tool.name.startsWith('mcp:');
    const toolName = isMCP ? stripMCPPrefix(tool.name) : '';

    // Cache titles when orchestrator_submit result arrives
    const isSubmit = toolName === 'orchestrator_submit';
    useEffect(() => {
        if (!isSubmit) return;
        const runTitle = tool.input?.title;
        if (!runTitle || typeof runTitle !== 'string' || !tool.result) return;
        try {
            const parsed = parseMcpResult(tool.result);
            const data = parsed?.data;
            if (!data) return;

            if (data.runId) cacheTitle(data.runId, runTitle);

            if (Array.isArray(data.tasks)) {
                for (const task of data.tasks) {
                    if (task.taskId) cacheTitle(task.taskId, task.title ?? runTitle);
                }
            }
        } catch {
            // ignore parse errors
        }
    }, [isSubmit, tool.input?.title, tool.result]);

    const isExec = toolName === 'orchestrator_exec' || toolName === 'orchestrator_transfer';
    const execTitle = isExec ? extractOrchestratorSubmitTitle(tool) : null;
    const execRunId = isExec && tool.result ? parseMcpResult(tool.result)?.data?.runId : undefined;
    useEffect(() => {
        if (execTitle && typeof execRunId === 'string') cacheTitle(execRunId, execTitle);
    }, [execTitle, execRunId]);

    // Subscribe to cached title for pend/cancel/send_message and happy run read/cancel
    const lookupId =
        toolName === 'orchestrator_pend' ||
        toolName === 'orchestrator_cancel' ||
        toolName === 'run_read' ||
        toolName === 'run_cancel'
            ? (typeof tool.input?.runId === 'string' ? tool.input.runId : undefined)
            : toolName === 'orchestrator_send_message'
              ? (typeof tool.input?.taskId === 'string' ? tool.input.taskId : undefined)
              : undefined;

    const cachedTitle = useOrchestratorTitleStore((state) => lookupId ? state.titles[lookupId] : undefined);

    if (!isMCP) return '';

    if (toolName === "preview_html" && tool.input?.title) {
        return tool.input.title;
    }
    if (isSubmit) {
        return tool.input?.title ?? '';
    }
    if (isExec) {
        return execTitle ?? '';
    }
    if (toolName === "orchestrator_pend" || toolName === "orchestrator_cancel") {
        return cachedTitle ?? (tool.input?.runId ? `Run ID: ${tool.input.runId}` : '');
    }
    if (toolName === "orchestrator_send_message") {
        return cachedTitle ?? (tool.input?.taskId ? `Task ID: ${tool.input.taskId}` : '');
    }
    if (/^scheduled_task_/.test(toolName) && typeof tool.input?.title === 'string') {
        return tool.input.title;
    }
    if (/^session_/.test(toolName)) {
        if (typeof tool.input?.title === 'string' && tool.input.title) {
            return tool.input.title;
        }
        if (typeof tool.input?.sessionId === 'string' && tool.input.sessionId) {
            return tool.input.sessionId;
        }
    }

    if (/^subsession_/.test(toolName)) {
        if (typeof tool.input?.title === 'string' && tool.input.title) {
            return tool.input.title;
        }
        if (Array.isArray(tool.input?.subsessionIds) && tool.input.subsessionIds.length > 1) {
            return `${tool.input.subsessionIds.length} subsessions`;
        }
        if (typeof tool.input?.subsessionId === 'string' && tool.input.subsessionId) {
            return tool.input.subsessionId;
        }
    }

    if (/^run_/.test(toolName)) {
        if (cachedTitle) {
            return cachedTitle;
        }
        if (typeof tool.input?.runId === 'string' && tool.input.runId) {
            return `Run ID: ${tool.input.runId}`;
        }
    }

    return '';
}

export function formatMCPIcon(tool: ToolCall, size: number = 18, color: string = '#000', secondaryColor: string = '') {
    const withoutPrefix = stripMCPPrefix(tool.name);

    if (withoutPrefix === "orchestrator_exec") {
        return <Ionicons name="terminal-outline" size={size} color={color} />;
    }

    if (withoutPrefix === "orchestrator_transfer") {
        return <Ionicons name="swap-horizontal-outline" size={size} color={color} />;
    }

    if (/^orchestrator_/.test(withoutPrefix)) {
        return <MaterialCommunityIcons name="robot-outline" size={size} color={color} />;
    }

    if (/^scheduled_task_/.test(withoutPrefix)) {
        return <Ionicons name="alarm-outline" size={size} color={color} />;
    }

    if (/^session_/.test(withoutPrefix)) {
        return <Ionicons name="chatbubbles-outline" size={size} color={color} />;
    }

    if (/^subsession_/.test(withoutPrefix)) {
        return <Ionicons name="git-branch-outline" size={size} color={color} />;
    }

    if (/^run_/.test(withoutPrefix)) {
        return <Ionicons name="terminal-outline" size={size} color={color} />;
    }

    if (withoutPrefix === "preview_html") {
        return <Ionicons name="earth-outline" size={size} color={color} />;
    }

    return <Ionicons name="extension-puzzle-outline" size={size} color={secondaryColor || color} />;
}
